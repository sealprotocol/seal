#!/usr/bin/env python3
"""Build the SEAL snapshot.

Reads the seal index (seals.json), re-verifies every entry on-chain through
ordinals.com (text, named <= confirmed, non-coinbase), then writes
seal-snapshot.json (the on-chain index + root commitment), seal-snapshot.db and
snapshot-meta.json.

The snapshot commits only (height, inscription_id); no address is stored.
The "first is first" ordering is taken from the index (watch.py scans blocks in
confirmation order); the builder re-checks the per-inscription rules.

Usage:
  python3 seal-build-snapshot.py \
      --seals seals.json --d0 981001 --out /tmp/seal-snapshot
"""

import argparse
import hashlib
import http.client
import importlib.util
import json
import os
import re
import sqlite3
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HOST = "ordinals.com"
UA = {"user-agent": "sealprotocol-watch/1", "accept": "*/*"}
SEAL_TEXT = re.compile(r"^(0|[1-9][0-9]*)\.seal\n?$")
CHAIN_BASES = [
    "https://mempool.space/api",
    "https://blockstream.info/api",
]
WORKERS = 16

_local = threading.local()
_coinbase_lock = threading.Lock()
_coinbase_cache = {}


def connection():
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = http.client.HTTPSConnection(HOST, timeout=25)
        _local.conn = conn
    return conn


def drop_connection():
    conn = getattr(_local, "conn", None)
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass
    _local.conn = None


def fetch(path, timeout=25):
    delay = 1
    last = None
    for _ in range(4):
        try:
            conn = connection()
            conn.request("GET", path, headers=UA)
            response = conn.getresponse()
            body = response.read()
            if response.status >= 400:
                raise RuntimeError(f"{response.status} {path}")
            return body
        except Exception as error:
            last = error
            drop_connection()
            time.sleep(delay)
            delay *= 2
    raise RuntimeError(path) from last


def chain_text(path, timeout=20):
    last = None
    for base in CHAIN_BASES:
        try:
            request = urllib.request.Request(base + path, headers=UA)
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read().decode("utf-8", "replace").strip()
        except Exception as error:
            last = error
    raise RuntimeError(path) from last


def media_type(content_type):
    return str(content_type or "").split(";", 1)[0].strip().lower()


def coinbase_txid(height):
    with _coinbase_lock:
        if height in _coinbase_cache:
            return _coinbase_cache[height]
    try:
        block_hash = chain_text(f"/block-height/{height}")
        txid = chain_text(f"/block/{block_hash}/txid/0").lower()
    except Exception as error:
        raise RuntimeError(f"coinbase check failed for block {height}") from error
    if not txid:
        raise RuntimeError(f"coinbase check failed for block {height}")
    with _coinbase_lock:
        _coinbase_cache[height] = txid
    return txid


def verify_seal(seal, d0):
    """Return the verified id, or None if the entry fails the on-chain rules."""
    height = int(seal["height"])
    inscription_id = str(seal["id"])
    if height >= d0:
        return None
    try:
        info = json.loads(fetch(f"/r/inscription/{inscription_id}"))
    except Exception:
        return None
    if info.get("delegate"):
        return None
    number = int(info.get("number") or 0)
    if number < 0:
        return None
    confirmed = int(info.get("height") or 0)
    if not confirmed:
        return None
    if str(info.get("content_encoding") or "").strip():
        return None
    content_type = str(info.get("content_type") or "")
    length = int(info.get("content_length") or 0)
    if media_type(content_type) != "text/plain" or not 6 <= length <= 16:
        return None
    if height > confirmed:
        return None
    coinbase = coinbase_txid(confirmed)
    if coinbase and inscription_id.split("i", 1)[0] == coinbase:
        return None
    try:
        body = fetch(f"/content/{inscription_id}").decode("utf-8", "replace")
    except Exception:
        return None
    match = SEAL_TEXT.fullmatch(body)
    if not match or int(match.group(1)) != height:
        return None
    return inscription_id


def load_seals(path):
    data = json.loads(Path(path).read_text())
    if isinstance(data, dict):
        source = data.get("seals") if isinstance(data.get("seals"), dict) else data
        return [(int(h), str(i)) for h, i in source.items()]
    return [(int(item["height"]), str(item["id"])) for item in data]


def write_db(ordered, path):
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE seals (height INTEGER PRIMARY KEY, id TEXT NOT NULL)")
    conn.executemany(
        "INSERT INTO seals (height, id) VALUES (?, ?)",
        ((int(height), inscription_id) for height, inscription_id in ordered.items()),
    )
    conn.commit()
    conn.close()


def load_snapshot_module():
    path = Path(__file__).resolve().parent / "seal-snapshot.py"
    spec = importlib.util.spec_from_file_location("sealsnapshot", str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seals", required=True)
    parser.add_argument("--d0", type=int, required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--prev-root", default="")
    args = parser.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    entries = [(height, inscription_id) for height, inscription_id in load_seals(args.seals) if height < args.d0]
    entries.sort(key=lambda pair: pair[0])
    print(f"candidates {len(entries)} (d0 {args.d0})", flush=True)

    verified = {}
    failed = []
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        results = list(pool.map(
            lambda pair: (pair[0], verify_seal({"height": pair[0], "id": pair[1]}, args.d0)),
            entries,
        ))
    for height, inscription_id in results:
        if inscription_id:
            verified[height] = inscription_id
        else:
            failed.append(height)
    print(f"verified {len(verified)} failed {len(failed)}", flush=True)
    if failed:
        print(f"failed heights: {sorted(failed)}", flush=True)

    ordered = {str(height): verified[height] for height in sorted(verified)}
    module = load_snapshot_module()
    leaves = [module.leaf(height, inscription_id) for height, inscription_id in sorted(verified.items())]
    _, root = module.build_tree(leaves)

    snapshot = {
        "p": "seal",
        "op": "snapshot",
        "d0": args.d0,
        "count": len(ordered),
        "seal_root": root.hex(),
        "snapshot_digest": module.snapshot_digest(args.d0, root).hex(),
        "prev_root": args.prev_root.lower(),
        "seals": ordered,
    }
    snapshot_path = out / "seal-snapshot.json"
    snapshot_path.write_text(json.dumps(snapshot, separators=(",", ":")))
    db_path = out / "seal-snapshot.db"
    write_db(ordered, db_path)
    meta = {
        "d0": args.d0,
        "count": len(ordered),
        "seal_root": root.hex(),
        "snapshot_digest": module.snapshot_digest(args.d0, root).hex(),
        "prev_root": args.prev_root.lower(),
        "snapshot_sha256": hashlib.sha256(snapshot_path.read_bytes()).hexdigest(),
        "updated": int(time.time()),
    }
    (out / "snapshot-meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(f"snapshot {len(ordered)} entries -> {snapshot_path} + {db_path}", flush=True)
    print(json.dumps(meta, indent=2), flush=True)


if __name__ == "__main__":
    main()
