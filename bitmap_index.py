#!/usr/bin/env python3
"""Verify which of an address's "N.bitmap" inscriptions are the valid bitmap.

The bitmap protocol: the first inscription of "N.bitmap" is the valid bitmap.

- Blocks 0..839,999: the on-chain BitmapOCI index (github.com/ordengine/BitmapOCI)
  gives the satoshi of the valid bitmap for each block. From the satoshi we get
  the inscription id and compare it with the one the wallet holds. Free, no key.
- Blocks 840,000 and up: BitmapOCI does not cover them, so we scan the block the
  inscription lives in and keep the earliest copy of the text (like watch.py).

This runs on the server (Python passes Cloudflare; curl does not) and caches per
address, so the wallet reads a ready result instead of scraping ordinals.com.

Usage:
  bitmap_index.py <address>          verify and cache one address, print the result
  bitmap_index.py --check <address>  same, but print every candidate and its verdict
"""

import http.client
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HOST = "ordinals.com"
UA = {"user-agent": "sealprotocol-watch/1", "accept": "*/*"}
ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.environ.get("SEAL_BITMAPS_CACHE", os.path.join(ROOT, "bitmaps.json"))
BITMAP_TEXT = re.compile(r"^\s*(0|[1-9][0-9]*)\.bitmap\s*$")
WORKERS = 24
OCI_MAX = 840000

_local = threading.local()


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


class NotFound(Exception):
    pass


def request(path, timeout=25):
    """GET a path, reusing the thread's keep-alive connection. Returns the
    response object with the body already read. A 4xx is a NotFound and is not
    retried (the inscription or page does not exist); 5xx and network errors
    are retried."""
    delay = 1
    last = None
    for _ in range(4):
        try:
            conn = connection()
            conn.request("GET", path, headers=UA)
            response = conn.getresponse()
            body = response.read()
            if 400 <= response.status < 500:
                raise NotFound(f"{response.status} {path}")
            if response.status >= 500:
                raise RuntimeError(f"{response.status} {path}")
            return response, body
        except NotFound:
            raise
        except Exception as error:
            last = error
            drop_connection()
            time.sleep(delay)
            delay *= 2
    raise RuntimeError(path) from last


def fetch(path):
    return request(path)[1]


def ids_in(html):
    return list(dict.fromkeys(re.findall(r"/inscription/([0-9a-f]{64}i\d+)", html)))


def address_ids(address):
    ids = []
    for page in range(40):
        path = f"/address/{address}" + (f"/{page}" if page else "")
        html = fetch(path).decode("utf-8", "replace")
        for inscription in ids_in(html):
            if inscription not in ids:
                ids.append(inscription)
        if f"/address/{address}/{page + 1}" not in html:
            break
    return ids


def block_ids(height):
    ids = []
    for page in range(40):
        path = f"/inscriptions/block/{height}" + (f"/{page}" if page else "")
        html = fetch(path).decode("utf-8", "replace")
        for inscription in ids_in(html):
            if inscription not in ids:
                ids.append(inscription)
        if f"/inscriptions/block/{height}/{page + 1}" not in html:
            break
    return ids


def info(inscription):
    return json.loads(fetch(f"/r/inscription/{inscription}"))


def bitmap_number(inscription):
    """The block number if the inscription is an "N.bitmap" text, else None.

    One request per inscription: /content, checking the headers first so a
    large or non-text body is never read (the connection is dropped then).
    """
    try:
        conn = connection()
        conn.request("GET", f"/content/{inscription}", headers=UA)
        response = conn.getresponse()
        status = response.status
        ctype = str(response.getheader("content-type") or "")
        clen = int(response.getheader("content-length") or 0)
        if status >= 400:
            response.read()
            return None
        if not ctype.startswith("text/plain") or clen > 16:
            drop_connection()
            return None
        match = BITMAP_TEXT.match(response.read().decode("utf-8", "replace"))
        return int(match.group(1)) if match else None
    except Exception:
        drop_connection()
        return None


# --- BitmapOCI: the on-chain index of the valid bitmap's satoshi per block. ---

OCI_CHUNKS = [
    "/content/01bba6c58af39d7f199aa2bceeaaba1ba91b23d2663bc4ef079a4b5e442dbf74i0",
    "/content/bb01dfa977a5cd0ee6e900f1d1f896b5ec4b1e3c7b18f09c952f25af6591809fi0",
    "/content/bb02e94f3062facf6aa2e47eeed348d017fd31c97614170dddb58fc59da304efi0",
    "/content/bb037ec98e6700e8415f95d1f5ca1fe1ba23a3f0c5cb7284d877e9ac418d0d32i0",
    "/content/bb9438f4345f223c6f4f92adf6db12a82c45d1724019ecd7b6af4fcc3f5786cei0",
    "/content/bb0542d4606a9e7eb4f31051e91f7696040db06ca1383dff98505618c34d7df7i0",
    "/content/bb06a4dffba42b6b513ddee452b40a67688562be4a1345127e4d57269e6b2ab6i0",
    "/content/bb076934c1c22007b315dd1dc0f8c4a2f9d52f348320cfbadc7c0bd99eaa5e18i0",
    "/content/bb986a1208380ec7db8df55a01c88c73a581069a51b5a2eb2734b41ba10b65c2i0",
]

# Some bitmaps are not the first inscription on their sat (data from @_lefrog).
OCI_SAT_INDEX = {
    92871: 1, 92970: 1, 123132: 1, 365518: 1, 700181: 1, 826151: 1, 827151: 1,
    828151: 1, 828239: 1, 828661: 1, 829151: 1, 830151: 1, 832104: 2, 832249: 2,
    832252: 2, 832385: 4, 833067: 1, 833101: 3, 833105: 4, 833109: 4, 833121: 8,
    834030: 2, 834036: 2, 834051: 17, 834073: 4, 836151: 1, 837115: 2, 837120: 2,
    837151: 1, 837183: 3, 837188: 2, 838058: 5, 838068: 2, 838076: 2, 838096: 1,
    838151: 1, 838821: 1, 839151: 1, 839377: 1, 839378: 2, 839382: 2, 839397: 1,
}


class BitmapOCI:
    def __init__(self):
        self.pages = [None] * len(OCI_CHUNKS)
        self.lock = threading.Lock()

    def _parse(self, page, raw):
        if page in (2, 3):
            flat = json.loads("[" + raw + "]")
            return [flat[0:100000], flat[100000:200000]]
        data = json.loads(raw)
        if isinstance(data, str):
            data = json.loads(data)
        return data

    def _fill(self, page):
        raw = fetch(OCI_CHUNKS[page]).decode("utf-8", "replace")
        deltas, positions = self._parse(page, raw)
        full = []
        for index, delta in enumerate(deltas):
            full.append(int(delta) if index == 0 else full[index - 1] + int(delta))
        filled = [0] * 100000
        for index, position in enumerate(positions):
            if index < len(full):
                filled[position] = full[index]
        self.pages[page] = filled

    def sat(self, number):
        page = number // 100000
        with self.lock:
            if self.pages[page] is None:
                self._fill(page)
            return self.pages[page][number % 100000]

    def inscription_id(self, number):
        sat = self.sat(number)
        index = OCI_SAT_INDEX.get(number, 0)
        return json.loads(fetch(f"/r/sat/{sat}/at/{index}")).get("id")


OCI = BitmapOCI()


def scan_block(height, items):
    """For each number among `items`, the earliest (number, id) of "{n}.bitmap"
    inscribed in this block. Only inscriptions up to the last candidate are
    read: the first copy of a text is never after the copy we hold."""
    wanted = {item["height"] for item in items}
    candidate_ids = {item["id"] for item in items}
    ids = block_ids(height)
    last = len(ids) - 1
    for index, inscription in enumerate(ids):
        if inscription in candidate_ids:
            last = index
    earliest = {}
    lock = threading.Lock()

    def check(inscription):
        number = bitmap_number(inscription)
        if number is None or number not in wanted:
            return
        try:
            meta = info(inscription)
        except Exception:
            return
        n = int(meta.get("number") or 0)
        with lock:
            if number not in earliest or n < earliest[number][0]:
                earliest[number] = (n, inscription)

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        list(pool.map(check, ids[:last + 1]))
    return earliest


def safe_info(inscription):
    try:
        return info(inscription)
    except Exception:
        return None


def bitmap_text(inscription):
    """The block number if the inscription's content is an "N.bitmap" text."""
    try:
        match = BITMAP_TEXT.match(fetch(f"/content/{inscription}").decode("utf-8", "replace"))
        return int(match.group(1)) if match else None
    except Exception:
        return None


def verify_one(inscription):
    """Verify a single inscription id: is it the valid "N.bitmap"? Returns a
    dict {id, height, number, confirmed, valid}, or None if it is not a bitmap."""
    number = bitmap_text(inscription)
    if number is None:
        return None
    meta = safe_info(inscription)
    if not meta:
        return None
    bitmap = {
        "id": inscription,
        "height": number,
        "number": int(meta.get("number") or 0),
        "confirmed": int(meta.get("height") or 0),
    }
    if number < OCI_MAX:
        try:
            valid_id = OCI.inscription_id(number)
        except Exception:
            valid_id = None
        bitmap["valid"] = valid_id == inscription
    else:
        earliest = scan_block(bitmap["confirmed"], [bitmap])
        first = earliest.get(number)
        bitmap["valid"] = bool(first and first[1] == inscription)
    return bitmap


def verify_ids(ids):
    """Verify a list of inscription ids. Returns {id: result}, where result is
    the bitmap dict (with "valid") or {"valid": False} for a non-bitmap."""
    ids = [str(item) for item in ids if re.fullmatch(r"[0-9a-f]{64}i\d+", str(item))]
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        results = list(pool.map(verify_one, ids))
    out = {}
    for inscription, result in zip(ids, results):
        out[inscription] = result if result else {"valid": False}
    return out


def verify(address):
    """Scrape the address and verify every inscription (the slow fallback)."""
    return verify_ids(address_ids(address))


def load_cache():
    try:
        with open(CACHE) as handle:
            return json.load(handle)
    except Exception:
        return {}


def save_cache(cache):
    temporary = CACHE + ".tmp"
    with open(temporary, "w") as handle:
        json.dump(cache, handle, indent=2)
        handle.write("\n")
    os.replace(temporary, CACHE)


def main():
    args = sys.argv[1:]
    if not args:
        print("usage: bitmap_index.py <address>")
        return
    address = args[0]
    checked = verify(address)
    valid = [item for item in checked.values() if item.get("valid")]
    cache = load_cache()
    cache[address] = {"at": int(time.time()), "checked": checked}
    save_cache(cache)
    print(json.dumps(valid, indent=2))


if __name__ == "__main__":
    main()
