#!/usr/bin/env python3
"""Read new {height}.seal inscriptions and record the current holder."""

import json
import os
import re
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SEALS = Path(os.environ.get("SEAL_FILE", ROOT / "seals.json"))
STATE = Path(os.environ.get("SEAL_STATE", ROOT / ".watch-state.json"))
ORD = "https://ordinals.com"
CHAIN = "https://blockstream.info/api"
TEXT = re.compile(r"^(0|[1-9][0-9]*)\.seal\n?$")
UA = {"user-agent": "sealprotocol-watch/1", "accept": "*/*"}
COINBASE = {}
REORG_HISTORY = 100


class ScanError(RuntimeError):
    """A required check failed. Leave state and seals.json as they were."""


def fetch(url, timeout=25):
    request = urllib.request.Request(url, headers=UA)
    delay = 1
    last = None
    for _ in range(4):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()
        except Exception as error:
            last = error
            time.sleep(delay)
            delay *= 2
    raise RuntimeError(url) from last


def fetch_text(url):
    return fetch(url).decode("utf-8", "replace")


def inscription_ids(html):
    return list(dict.fromkeys(re.findall(r"/inscription/([0-9a-f]{64}i\d+)", html)))


def block_pages(height):
    page = 0
    while True:
        path = f"{ORD}/inscriptions/block/{height}" + (f"/{page}" if page else "")
        try:
            html = fetch_text(path)
        except RuntimeError:
            return
        ids = inscription_ids(html)
        if not ids:
            return
        yield ids
        if f"/inscriptions/block/{height}/{page + 1}" not in html:
            return
        page += 1


def read_json(path, fallback):
    if not path.exists():
        return fallback
    return json.loads(path.read_text())


def block_fields(height):
    block_hash = fetch_text(f"{CHAIN}/block-height/{height}").strip()
    block = json.loads(fetch(f"{CHAIN}/block/{block_hash}"))
    return {
        "hash": block["id"],
        "timestamp": block["timestamp"],
        "tx_count": block["tx_count"],
    }


LOCK = threading.Lock()


def media_type(value):
    return str(value or "").split(";", 1)[0].strip().lower()


def seal_height(body, content_type, content_encoding, inscription_number, genesis_height, delegate=None, is_coinbase=False):
    """Return the named height, or None when the inscription is not a seal."""
    if delegate:
        return None
    if is_coinbase:
        return None
    if inscription_number is None or int(inscription_number) < 0:
        return None
    if content_encoding:
        return None
    if genesis_height is None:
        return None
    try:
        genesis = int(genesis_height)
    except (TypeError, ValueError):
        return None
    if genesis < 0:
        return None
    if media_type(content_type) != "text/plain":
        return None
    if isinstance(body, bytes):
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError:
            return None
    else:
        text = body
    match = TEXT.fullmatch(text)
    if not match:
        return None
    height = int(match.group(1))
    if height > genesis:
        return None
    return height


def coinbase_txid(height):
    with LOCK:
        if height in COINBASE:
            return COINBASE[height]
    block_hash = fetch_text(f"{CHAIN}/block-height/{height}").strip()
    txids = json.loads(fetch(f"{CHAIN}/block/{block_hash}/txids"))
    txid = txids[0] if txids else ""
    with LOCK:
        COINBASE[height] = txid
    return txid


def block_hash_at(height):
    return fetch_text(f"{CHAIN}/block-height/{height}").strip()


def find_ancestor(state, hash_at):
    history = state.get("hashes") or []
    for height, stored in reversed(history):
        try:
            current = hash_at(int(height))
        except Exception:
            continue
        if current == stored:
            return int(height)
    if history:
        return max(0, int(history[0][0]) - 1)
    return 0


def rollback_reorg(found, state, hash_at):
    """Drop seals confirmed after the common ancestor and return the new state."""
    last = int(state.get("block", -1))
    stored = state.get("hash")
    if last < 0 or not stored:
        return found, state, None
    try:
        current = hash_at(last)
    except Exception:
        return found, state, None
    if current == stored:
        return found, state, None
    ancestor = find_ancestor(state, hash_at)
    for height in list(found):
        try:
            confirmed = int(found[height].get("confirmed") or 0)
        except (TypeError, ValueError):
            continue
        if confirmed > ancestor:
            del found[height]
    new_state = dict(state)
    new_state["block"] = ancestor
    try:
        new_state["hash"] = hash_at(ancestor)
    except Exception:
        new_state["hash"] = ""
    new_state["hashes"] = [[int(h), x] for h, x in (state.get("hashes") or []) if int(h) <= ancestor]
    return found, new_state, ancestor


def keep(found, item):
    with LOCK:
        current = found.get(item["height"])
        if current is not None and int(current.get("number") or 0) <= item["number"]:
            return
        if current:
            for key in ("hash", "timestamp", "tx_count"):
                if current.get(key) is not None:
                    item[key] = current[key]
        found[item["height"]] = item
    print(f"seal {item['height']} {item['id']}", flush=True)


def inspect(found, inscription_id):
    info = json.loads(fetch(f"{ORD}/r/inscription/{inscription_id}"))
    content_type = str(info.get("content_type") or "")
    if media_type(content_type) != "text/plain":
        return
    if "number" not in info or info.get("number") is None:
        raise ScanError(f"incomplete inscription {inscription_id}")
    try:
        number = int(info["number"])
    except (TypeError, ValueError):
        raise ScanError(f"incomplete inscription {inscription_id}")
    if info.get("height") is None:
        raise ScanError(f"incomplete inscription {inscription_id}")
    try:
        confirmed = int(info["height"])
    except (TypeError, ValueError):
        raise ScanError(f"incomplete inscription {inscription_id}")
    delegate = info.get("delegate") or ""
    encoding = info.get("content_encoding") or ""
    if delegate or encoding or number < 0:
        return
    txid = inscription_id.split("i", 1)[0]
    try:
        coinbase = coinbase_txid(confirmed)
    except RuntimeError as error:
        raise ScanError(f"coinbase {confirmed}") from error
    if not coinbase:
        raise ScanError(f"coinbase {confirmed}")
    if txid == coinbase:
        return
    body = fetch(f"{ORD}/content/{inscription_id}")
    named = seal_height(body, content_type, encoding, number, confirmed, delegate=delegate, is_coinbase=False)
    if named is None:
        return
    keep(found, {
        "height": named,
        "id": info["id"],
        "address": info.get("address") or "",
        "number": number,
        "confirmed": confirmed,
    })


def write_seals(found):
    ordered = []
    for height in sorted(found):
        seal = dict(found[height])
        if not seal.get("hash"):
            seal.update(block_fields(height))
        ordered.append(seal)
    payload = json.dumps(ordered, indent=2) + "\n"
    temporary = SEALS.with_suffix(".json.tmp")
    temporary.write_text(payload)
    if SEALS.exists():
        stat = SEALS.stat()
        os.chown(temporary, stat.st_uid, stat.st_gid)
        os.chmod(temporary, stat.st_mode & 0o777)
    os.replace(temporary, SEALS)
    print(f"wrote {len(ordered)}", flush=True)


def main():
    found = {seal["height"]: seal for seal in read_json(SEALS, [])}
    state = read_json(STATE, {})
    found, state, reorg_from = rollback_reorg(found, state, block_hash_at)
    if reorg_from is not None:
        print(f"reorg rollback to {reorg_from}", flush=True)
        write_seals(found)
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state) + "\n")
    start = int(state.get("block", 971632)) + 1
    tip = int(fetch_text(f"{CHAIN}/blocks/tip/height").strip())
    print(f"scan {start}..{tip}", flush=True)
    for height in range(start, tip + 1):
        try:
            checked = 0
            for ids in block_pages(height):
                with LOCK:
                    known = {seal.get("id") for seal in found.values()}
                fresh = [inscription_id for inscription_id in ids if inscription_id not in known]
                checked += len(ids)
                with ThreadPoolExecutor(max_workers=8) as pool:
                    list(pool.map(lambda inscription_id: inspect(found, inscription_id), fresh))
            block_hash = block_hash_at(height)
        except (ScanError, RuntimeError) as error:
            print(f"scan stopped: {error}", flush=True)
            return
        state["block"] = height
        state["hash"] = block_hash
        history = [[int(h), x] for h, x in (state.get("hashes") or []) if int(h) != height]
        history.append([height, block_hash])
        state["hashes"] = history[-REORG_HISTORY:]
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state) + "\n")
        print(f"block {height} checked {checked}", flush=True)
    for seal in found.values():
        info = json.loads(fetch(f"{ORD}/r/inscription/{seal['id']}"))
        seal["address"] = info.get("address") or seal.get("address") or ""
        seal["number"] = int(info.get("number") or seal.get("number") or 0)
        seal["confirmed"] = int(info.get("height") or seal.get("confirmed") or 0)
    write_seals(found)


if __name__ == "__main__":
    main()
