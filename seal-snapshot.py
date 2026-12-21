#!/usr/bin/env python3
"""SEAL snapshot: Merkle root, proofs and verification.

Leaf: SHA256("seal" || height_8be || inscription_id_36bytes)
  height_8be = height as 8-byte big-endian unsigned integer
  inscription_id_36bytes = 32-byte txid (hex decoded as displayed)
                           + 4-byte big-endian inscription index

Leaves are sorted by height. If a level has an odd number of nodes, the last node is
duplicated. Parent = SHA256(left || right). The root is the single remaining hash.

Input JSON: a list of {"height": int, "id": "<txid>i<index>"} or an object
{"<height>": "<txid>i<index>"}.
"""

import hashlib
import json
import sys


def parse_id(inscription_id):
    txid, sep, index = inscription_id.partition("i")
    if not sep or len(txid) != 64 or not index.isdigit():
        raise ValueError(f"bad inscription id: {inscription_id!r}")
    txid_bytes = bytes.fromhex(txid)
    index_bytes = int(index).to_bytes(4, "big")
    return txid_bytes + index_bytes


def leaf(height, inscription_id):
    return hashlib.sha256(
        b"seal" + int(height).to_bytes(8, "big") + parse_id(inscription_id)
    ).digest()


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
        return [], []
    levels = [list(leaves)]
    current = list(leaves)
    while len(current) > 1:
        if len(current) % 2 == 1:
            current = current + [current[-1]]
        parent = [
            hashlib.sha256(current[i] + current[i + 1]).digest()
            for i in range(0, len(current), 2)
        ]
        levels.append(parent)
        current = parent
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
            node = hashlib.sha256(sibling + node).digest()
        else:
            node = hashlib.sha256(node + sibling).digest()
    return node.hex() == root_hex.lower()


def main(argv):
    if len(argv) < 2:
        print("usage: seal-snapshot.py root <seals.json>", file=sys.stderr)
        print("       seal-snapshot.py proof <seals.json> <height>", file=sys.stderr)
        print("       seal-snapshot.py verify <root> <height> <id> <proof.json>", file=sys.stderr)
        return 2
    command = argv[1]
    if command == "root":
        entries = load_entries(argv[2])
        leaves = [leaf(height, inscription_id) for height, inscription_id in entries]
        _, root = build_tree(leaves)
        print(root.hex())
        return 0
    if command == "proof":
        entries = load_entries(argv[2])
        target = int(argv[3])
        leaves = [leaf(height, inscription_id) for height, inscription_id in entries]
        levels, root = build_tree(leaves)
        for index, (height, inscription_id) in enumerate(entries):
            if height == target:
                print(json.dumps({
                    "height": height,
                    "id": inscription_id,
                    "root": root.hex(),
                    "proof": proof(levels, index),
                }, indent=2))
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
