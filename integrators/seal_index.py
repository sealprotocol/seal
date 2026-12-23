#!/usr/bin/env python3
"""Index the first valid .seal inscription of each height.

Pure checks plus a SQLite table. SCHEMA_POSTGRES is the same table for Postgres.
inscription_number >= 0 (cursed, pre-Jubilee, are excluded). Content type is
text/plain with an empty content encoding (gzip and br are rejected). The body
is raw UTF-8 matching ^(0|[1-9][0-9]*).seal\\n?$. genesis_height >= height.
The lowest inscription_number wins. UNIQUE(height).
"""

import re
import sqlite3

SEAL_TEXT = re.compile(r"^(0|[1-9][0-9]*)\.seal\n?$")

SCHEMA_SQLITE = """
CREATE TABLE IF NOT EXISTS seals (
    height INTEGER PRIMARY KEY,
    inscription_id TEXT NOT NULL,
    inscription_number INTEGER NOT NULL UNIQUE,
    genesis_height INTEGER NOT NULL
);
"""

SCHEMA_POSTGRES = """
CREATE TABLE IF NOT EXISTS seals (
    height BIGINT PRIMARY KEY,
    inscription_id TEXT NOT NULL,
    inscription_number BIGINT NOT NULL UNIQUE,
    genesis_height BIGINT NOT NULL
);
"""


def body_text(body):
    if isinstance(body, str):
        return body
    return body.decode("utf-8")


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
    if genesis <= 0:
        return None
    media = (content_type or "").split(";", 1)[0].strip().lower()
    if media != "text/plain":
        return None
    try:
        text = body_text(body)
    except UnicodeError:
        return None
    match = SEAL_TEXT.fullmatch(text)
    if not match:
        return None
    height = int(match.group(1))
    if genesis < height:
        return None
    return height


class SealIndex:
    def __init__(self, conn):
        self.conn = conn
        self.conn.executescript(SCHEMA_SQLITE)

    def index(self, body, content_type, content_encoding, inscription_number, genesis_height, inscription_id, delegate=None, is_coinbase=False):
        height = seal_height(
            body, content_type, content_encoding, inscription_number, genesis_height,
            delegate=delegate, is_coinbase=is_coinbase,
        )
        if height is None:
            return None
        number = int(inscription_number)
        row = self.conn.execute(
            "SELECT inscription_number FROM seals WHERE height = ?", (height,)
        ).fetchone()
        if row is not None and row[0] <= number:
            return None
        self.conn.execute("DELETE FROM seals WHERE height = ?", (height,))
        self.conn.execute(
            "INSERT INTO seals (height, inscription_id, inscription_number, genesis_height) VALUES (?, ?, ?, ?)",
            (height, inscription_id, number, int(genesis_height)),
        )
        self.conn.commit()
        return height

    def get(self, height):
        row = self.conn.execute(
            "SELECT height, inscription_id, inscription_number, genesis_height FROM seals WHERE height = ?",
            (int(height),),
        ).fetchone()
        if row is None:
            return None
        return {
            "height": row[0],
            "inscription_id": row[1],
            "inscription_number": row[2],
            "genesis_height": row[3],
        }

    def rollback_reorg(self, from_block_height):
        """Drop seals confirmed at or after from_block_height."""
        cur = self.conn.execute(
            "DELETE FROM seals WHERE genesis_height >= ?", (int(from_block_height),)
        )
        self.conn.commit()
        return cur.rowcount


def open_memory():
    return SealIndex(sqlite3.connect(":memory:"))
