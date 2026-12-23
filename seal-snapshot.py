#!/usr/bin/env python3
"""SEAL snapshot: domain-separated Merkle root, proofs and verification.

Leaf:        SHA256(0x00 || "seal" || height_8be || inscription_id_36bytes)
Internal:    SHA256(0x01 || left || right)
Commitment:  SHA256(0x02 || "seal-snapshot" || cutoff_height_8be || merkle_root)

height_8be and cutoff_height_8be are 8-byte big-endian unsigned integers.
inscription_id_36bytes is the 32-byte txid (hex as displayed) plus a 4-byte
big-endian inscription index.

Leaves are sorted by height. An odd level duplicates its last node.
The cutoff height is d0: the snapshot covers heights strictly below it.
"""

import hashlib
import json
import sys

LEAF_TAG = b"\x00"
NODE_TAG = b"\x01"
SNAP_TAG = b"\x02"
SNAP_LABEL = b"seal-snapshot"


def parse_id(inscription_id):
    txid, sep, index = inscription_id.partition("i")
    if not sep or len(txid) != 64 or not index.isdigit():
        raise ValueError(f"bad inscription id: {inscription_id!r}")
    return bytes.fromhex(txid) + int(index).to_bytes(4, "big")


def leaf(height, inscription_id):
    payload = LEAF_TAG + b"seal" + int(height).to_bytes(8, "big") + parse_id(inscription_id)
    return hashlib.sha256(payload).digest()


def parent(left, right):
    return hashlib.sha256(NODE_TAG + left + right).digest()


def snapshot_digest(cutoff_height, merkle_root):
    if isinstance(merkle_root, str):
        merkle_root = bytes.fromhex(merkle_root)
    if len(merkle_root) != 32:
        raise ValueError("merkle root must be 32 bytes")
    payload = SNAP_TAG + SNAP_LABEL + int(cutoff_height).to_bytes(8, "big") + merkle_root
    return hashlib.sha256(payload).digest()


def load_entries(path):
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    entries = []
    if isinstance(data, dict):
        source = data.get("seals") if isinstance(data.get("seals"), dict) else data
        for height, inscription_id in source.items():
            entries.append((int(height), inscription_id))
    else:
        for item in data:
            entries.append((int(item["height"]), item["id"]))
    entries.sort(key=lambda pair: pair[0])
    return entries


def build_tree(leaves):
    if not leaves:
        return [], b""
    levels = [list(leaves)]
    current = list(leaves)
    while len(current) > 1:
        if len(current) % 2 == 1:
            current = current + [current[-1]]
        nxt = [parent(current[i], current[i + 1]) for i in range(0, len(current), 2)]
        levels.append(nxt)
        current = nxt
    return levels, levels[-1][0]


def proof(levels, index):
    path = []
    for level in levels[:-1]:
        if len(level) % 2 == 1:
            level = level + [level[-1]]
        sibling = index ^ 1
        direction = "left" if sibling < index else "right"
        path.append({"hash": level[sibling].hex(), "direction": direction})
        index //= 2
    return path


def verify(root_hex, height, inscription_id, path):
    node = leaf(height, inscription_id)
    for step in path:
        sibling = bytes.fromhex(step["hash"])
        if step["direction"] == "left":
            node = parent(sibling, node)
        else:
            node = parent(node, sibling)
    return node.hex() == root_hex.lower()


def main(argv):
    if len(argv) < 2:
        print("usage: seal-snapshot.py root <seals.json>", file=sys.stderr)
        print("       seal-snapshot.py digest <seals.json> <cutoff_height>", file=sys.stderr)
        print("       seal-snapshot.py proof <seals.json> <height> [cutoff_height]", file=sys.stderr)
        print("       seal-snapshot.py verify <root> <height> <id> <proof.json>", file=sys.stderr)
        return 2
    command = argv[1]
    if command == "root":
        entries = load_entries(argv[2])
        leaves = [leaf(height, inscription_id) for height, inscription_id in entries]
        _, root = build_tree(leaves)
        print(root.hex())
        return 0
    if command == "digest":
        entries = load_entries(argv[2])
        cutoff = int(argv[3])
        leaves = [leaf(height, inscription_id) for height, inscription_id in entries]
        _, root = build_tree(leaves)
        print(json.dumps({
            "cutoff_height": cutoff,
            "merkle_root": root.hex(),
            "snapshot_digest": snapshot_digest(cutoff, root).hex(),
        }))
        return 0
    if command == "proof":
        entries = load_entries(argv[2])
        target = int(argv[3])
        cutoff = int(argv[4]) if len(argv) > 4 else None
        leaves = [leaf(height, inscription_id) for height, inscription_id in entries]
        levels, root = build_tree(leaves)
        for index, (height, inscription_id) in enumerate(entries):
            if height == target:
                body = {
                    "height": height,
                    "id": inscription_id,
                    "root": root.hex(),
                    "merkle_root": root.hex(),
                    "proof": proof(levels, index),
                }
                if cutoff is not None:
                    body["cutoff_height"] = cutoff
                    body["snapshot_digest"] = snapshot_digest(cutoff, root).hex()
                print(json.dumps(body, indent=2))
                return 0
        print(f"height {target} not found", file=sys.stderr)
        return 1
    if command == "verify":
        root_hex = argv[2]
        height = int(argv[3])
        inscription_id = argv[4]
        with open(argv[5], "r", encoding="utf-8") as handle:
            path = json.load(handle)
        if isinstance(path, dict):
            path = path.get("proof", [])
        ok = verify(root_hex, height, inscription_id, path)
        print("ok" if ok else "bad")
        return 0 if ok else 1
    print(f"unknown command: {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
