#!/usr/bin/env python3
"""Check watch.py seal validation against test-vectors.json."""

import contextlib
import io
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import watch  # noqa: E402


def main():
    data = json.loads((ROOT / "test-vectors.json").read_text())
    failures = 0
    total = 0
    for vector in data["vectors"]:
        total += 1
        body = bytes.fromhex(vector["body_hex"])
        result = watch.seal_height(
            body,
            vector["content_type"],
            vector["content_encoding"],
            vector["inscription_number"],
            vector["genesis_height"],
            delegate=vector.get("delegate"),
            is_coinbase=vector.get("is_coinbase", False),
        )
        expected = vector["expect_height"] if vector["expect_valid"] else None
        if result != expected:
            failures += 1
            print(f"FAIL {vector['name']}: got {result!r}, expected {expected!r}")
        else:
            print(f"ok   {vector['name']}")
    for case in data.get("first_wins", []):
        total += 1
        found = {}
        with contextlib.redirect_stdout(io.StringIO()):
            for entry in case["entries"]:
                watch.keep(found, {
                    "height": case["height"],
                    "id": entry["id"],
                    "number": entry["number"],
                    "confirmed": entry["confirmed"],
                    "address": entry.get("address") or "",
                })
        winner = found.get(case["height"], {}).get("id")
        if winner != case["expect_id"]:
            failures += 1
            print(f"FAIL first_wins {case['height']}: got {winner!r}, expected {case['expect_id']!r}")
        else:
            print(f"ok   first_wins {case['height']}")
    reorg_failures = test_reorg()
    failures += reorg_failures
    total += 2
    retry_failures = test_retry()
    failures += retry_failures
    total += 2
    print(f"{total - failures}/{total} passed")
    return 1 if failures else 0


def test_retry():
    failures = 0
    original_fetch = watch.fetch
    original_coinbase = watch.coinbase_txid
    try:
        watch.fetch = lambda url, timeout=25: b'{"content_type":"text/plain","height":971633}'
        try:
            watch.inspect({}, "a" * 64 + "i0")
            failures += 1
            print("FAIL missing number: no ScanError")
        except watch.ScanError:
            print("ok   missing number raises ScanError")
        watch.fetch = lambda url, timeout=25: b'{"content_type":"text/plain","height":971633,"number":10}'
        watch.coinbase_txid = lambda height: (_ for _ in ()).throw(RuntimeError("coinbase"))
        try:
            watch.inspect({}, "a" * 64 + "i0")
            failures += 1
            print("FAIL coinbase failure: no ScanError")
        except watch.ScanError:
            print("ok   coinbase failure raises ScanError")
    finally:
        watch.fetch = original_fetch
        watch.coinbase_txid = original_coinbase
    return failures


def test_reorg():
    failures = 0
    found = {
        0: {"height": 0, "id": "a", "number": 10, "confirmed": 100},
        1: {"height": 1, "id": "b", "number": 11, "confirmed": 101},
        2: {"height": 2, "id": "c", "number": 12, "confirmed": 102},
    }
    state = {
        "block": 102,
        "hash": "h102",
        "hashes": [[100, "h100"], [101, "h101"], [102, "h102"]],
    }
    chain = {100: "h100", 101: "h101x", 102: "h102x"}
    new_found, new_state, ancestor = watch.rollback_reorg(found, state, chain.__getitem__)
    if ancestor != 100 or set(new_found) != {0} or new_state["block"] != 100 or new_state["hash"] != "h100" or new_state["hashes"] != [[100, "h100"]]:
        failures += 1
        print(f"FAIL reorg rollback: ancestor={ancestor!r} found={sorted(new_found)} state={new_state!r}")
    else:
        print("ok   reorg rollback")
    same_found, same_state, same_ancestor = watch.rollback_reorg(
        {0: {"height": 0, "id": "a", "number": 10, "confirmed": 100}},
        {"block": 100, "hash": "h100", "hashes": [[100, "h100"]]},
        {100: "h100"}.__getitem__,
    )
    if same_ancestor is not None or set(same_found) != {0} or same_state["block"] != 100:
        failures += 1
        print(f"FAIL reorg no-op: ancestor={same_ancestor!r} found={sorted(same_found)} state={same_state!r}")
    else:
        print("ok   reorg no-op")
    return failures


if __name__ == "__main__":
    raise SystemExit(main())
