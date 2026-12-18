#!/usr/bin/env python3
"""Market listing API.

The site is static, so the browser cannot write a listing into the repo. This
small service, beside watch.py, verifies the seller's BIP-322 signature and
writes listings.json the same way watch.py writes seals.json.

It never holds a seal and never touches a transaction: a listing is only a
signed price. The seller signs once and can leave.

Routes:
  POST /api/list    { height, price, address, timestamp, signature }
  POST /api/cancel  { height, address, timestamp, signature }
  POST /api/markets/bitmaps  { heights: [...] }
  GET  /api/bitmap?height=N  the valid first N.bitmap inscription
  GET  /api/pairs   the heights whose seal and first bitmap share one address
  GET  /api/health
"""

import base64
import hashlib
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from bip322 import verify_simple_encoded

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import bitmap_index  # noqa: E402  (needs ROOT on the path)

SEALS = Path(os.environ.get("SEAL_FILE", "/srv/sealprotocol/www/seals.json"))
LISTINGS = Path(os.environ.get("SEAL_LISTINGS", "/srv/sealprotocol/www/listings.json"))
BITMAPS_CACHE = Path(os.environ.get("SEAL_BITMAPS_CACHE", "/srv/sealprotocol/bitmaps-cache.json"))
BITMAPS_TTL = int(os.environ.get("SEAL_BITMAPS_TTL", "43200"))
HOST = os.environ.get("SEAL_MARKET_HOST", "127.0.0.1")
PORT = int(os.environ.get("SEAL_MARKET_PORT", "8791"))
MAX_AGE = int(os.environ.get("SEAL_MARKET_MAX_AGE", "600"))
LISTING_CHECK = int(os.environ.get("SEAL_LISTING_CHECK", "60"))
MIN_PRICE = 1000
HEX = re.compile(r"^[0-9a-fA-F]+$")
LOCK = threading.Lock()


def list_message(kind, height, price, timestamp):
    return f"{kind} {height} list {price} sats at {timestamp}"


def cancel_message(kind, height, timestamp):
    return f"{kind} {height} cancel at {timestamp}"


def kind_of(body):
    return "bitmap" if body.get("kind") == "bitmap" else "seal"


def as_base64(signature):
    """The bip322 library wants base64. Accept base64 or hex."""
    text = str(signature or "").strip()
    if not text:
        return None
    if len(text) % 2 == 0 and HEX.fullmatch(text):
        try:
            return base64.b64encode(bytes.fromhex(text)).decode()
        except ValueError:
            return None
    return text


def load_seals():
    try:
        data = json.loads(SEALS.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, list):
        return {}
    return {int(item["height"]): item for item in data if isinstance(item, dict) and "height" in item}


def load_listings():
    try:
        data = json.loads(LISTINGS.read_text())
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict) and "height" in item]


def write_listings(rows):
    rows = sorted(rows, key=lambda item: (item.get("kind") or "seal", int(item["height"])))
    payload = json.dumps(rows, indent=2) + "\n"
    temporary = LISTINGS.with_suffix(".json.tmp")
    temporary.write_text(payload)
    if LISTINGS.exists():
        stat = LISTINGS.stat()
        os.chown(temporary, stat.st_uid, stat.st_gid)
        os.chmod(temporary, stat.st_mode & 0o777)
    os.replace(temporary, LISTINGS)


def verify(address, message, signature):
    # verify_simple_encoded returns None on success and raises on failure.
    encoded = as_base64(signature)
    if not encoded:
        print("verify: empty signature", flush=True)
        return False
    try:
        verify_simple_encoded(address, message, encoded)
        return True
    except Exception as error:
        print(f"verify: failed {error!r} address={address} message={message!r}", flush=True)
        return False


def fresh(timestamp):
    return isinstance(timestamp, int) and abs(time.time() - timestamp) <= MAX_AGE


# --- Bitmaps: verify an address's "N.bitmap" inscriptions are the first of
# their text (the valid bitmap). The scan is slow (it reads the blocks where
# the inscriptions live), so it runs in a background thread and the wallet
# polls /api/bitmaps until the cached result is ready. ---

BITMAP_JOBS = {}
BITMAP_LOCK = threading.Lock()


def load_bitmap_cache():
    try:
        data = json.loads(BITMAPS_CACHE.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def save_bitmap_cache(cache):
    payload = json.dumps(cache, indent=2) + "\n"
    temporary = BITMAPS_CACHE.with_suffix(".json.tmp")
    temporary.write_text(payload)
    os.replace(temporary, BITMAPS_CACHE)


def valid_bitmaps(checked, ids=None):
    """The valid bitmaps from a checked map, optionally only those in `ids`."""
    items = checked.values() if ids is None else (checked.get(item, {}) for item in ids)
    return [item for item in items if item.get("valid")]


def bitmap_ready(address):
    entry = load_bitmap_cache().get(address)
    if not entry:
        return None
    if time.time() - float(entry.get("at") or 0) > BITMAPS_TTL:
        return None
    return valid_bitmaps(entry.get("checked") or {})


def start_bitmap_job(address):
    with BITMAP_LOCK:
        if BITMAP_JOBS.get(address):
            return
        BITMAP_JOBS[address] = True

    def run():
        try:
            checked = bitmap_index.verify(address)
            cache = load_bitmap_cache()
            cache[address] = {"at": int(time.time()), "checked": checked}
            save_bitmap_cache(cache)
            print(f"bitmaps: {address} {len(valid_bitmaps(checked))} verified", flush=True)
        except Exception as error:
            print(f"bitmaps: {address} failed {error!r}", flush=True)
        finally:
            with BITMAP_LOCK:
                BITMAP_JOBS.pop(address, None)

    threading.Thread(target=run, daemon=True).start()


def handle_bitmaps(address):
    if not address:
        return 400, {"error": "address is required"}
    ready = bitmap_ready(address)
    if ready is not None:
        return 200, {"status": "ready", "bitmaps": ready}
    start_bitmap_job(address)
    return 200, {"status": "pending"}


def handle_bitmaps_verify(body):
    """Fast path: the wallet sends the inscription ids it already knows are
    short text (UniSat gives the content types locally), so the server skips
    reading the whole address and only verifies the ids it has not seen yet.
    A newly inscribed bitmap is therefore verified on the next connection."""
    address = str(body.get("address") or "")
    ids = body.get("ids")
    if not address or not isinstance(ids, list):
        return 400, {"error": "address and ids are required"}
    ids = [str(item) for item in ids]
    cache = load_bitmap_cache()
    entry = cache.get(address) or {}
    checked = entry.get("checked") or {}
    new_ids = [item for item in ids if item not in checked]
    if new_ids:
        try:
            checked.update(bitmap_index.verify_ids(new_ids))
        except Exception as error:
            return 500, {"error": str(error)}
    entry["checked"] = checked
    entry["at"] = int(time.time())
    cache[address] = entry
    save_bitmap_cache(cache)
    return 200, {"status": "ready", "bitmaps": valid_bitmaps(checked, ids)}


# --- One bitmap by block height: the valid first "N.bitmap" inscription, so the
# seal dialog can show the bitmap's owner, inscription and transaction even when
# the wallet does not hold it. Blocks below 900,000 come straight from BitmapOCI;
# newer blocks fall back to the market candidates the block scan can confirm. ---

BITMAP_INFO_CACHE = {}
BITMAP_INFO_LOCK = threading.Lock()
BITMAP_INFO_TTL = 3600


def bitmap_for_height(height):
    with BITMAP_INFO_LOCK:
        entry = BITMAP_INFO_CACHE.get(height)
        if entry and time.time() - entry[0] < BITMAP_INFO_TTL:
            return entry[1]
    inscription = ""
    if height < 900000:
        try:
            inscription = bitmap_index.OCI.inscription_id(height) or ""
        except Exception:
            inscription = ""
    if not inscription:
        candidates = []
        try:
            candidates.append(cached_okx(height))
            candidates.append(cached_satflow(height))
        except Exception:
            pass
        try:
            ow = ow_map().get(height)
            if ow:
                candidates.append(ow)
        except Exception:
            pass
        try:
            inscription = valid_bitmap_for(height, candidates)
        except Exception:
            inscription = ""
    result = {"height": height, "id": "", "number": 0, "confirmed": 0, "address": ""}
    if inscription:
        result["id"] = inscription
        try:
            meta = bitmap_index.info(inscription)
            result["number"] = int(meta.get("number") or 0)
            result["confirmed"] = int(meta.get("height") or 0)
            result["address"] = meta.get("address") or ""
        except Exception:
            pass
    with BITMAP_INFO_LOCK:
        BITMAP_INFO_CACHE[height] = (time.time(), result)
    return result


def handle_bitmap(height):
    if not isinstance(height, int) or height < 0:
        return 400, {"error": "height is required"}
    return 200, bitmap_for_height(height)


PAIRS_CACHE = {"at": 0, "heights": []}
PAIRS_LOCK = threading.Lock()
PAIRS_TTL = 600


def handle_pairs():
    """The heights whose first seal and first bitmap sit on one address (a
    complete pair). Cached; the bitmap owner is the local index for old blocks."""
    with PAIRS_LOCK:
        if time.time() - PAIRS_CACHE["at"] < PAIRS_TTL:
            return 200, {"heights": PAIRS_CACHE["heights"]}
    heights = []
    for height, item in load_seals().items():
        seal_address = (item.get("address") or "").strip()
        if not seal_address:
            continue
        try:
            bitmap = bitmap_for_height(height)
        except Exception:
            continue
        if bitmap and bitmap.get("address") and bitmap.get("address") == seal_address:
            heights.append(height)
    heights.sort()
    with PAIRS_LOCK:
        PAIRS_CACHE["at"] = time.time()
        PAIRS_CACHE["heights"] = heights
    return 200, {"heights": heights}


# --- Other markets: is a bitmap for sale on OKX or Ordinals Wallet? The
# browser cannot call them directly (no CORS on OKX, a 6.6 MB escrow file on
# Ordinals Wallet), so this service answers for the wallet. Both are cached. ---

OKX_PROJECT = 2462760
OKX_MARKET = "https://web3.okx.com/priapi/v1/nft/secondary/market"
OW_ESCROWS = "https://turbo.ordinalswallet.com/collection/bitmap/escrows"
SATFLOW_ITEM = "https://backend.satflow.com/trpc/inscriptions.getInscriptions"
SATFLOW_STATS = "https://backend.satflow.com/trpc/collectionStats.collectionMemflow"
UNISAT_INFO = "https://open-api.unisat.io/v3/market/collection/auction/inscription_info"
UNISAT_KEY = os.environ.get("SEAL_UNISAT_KEY", "")
MARKET_TTL = int(os.environ.get("SEAL_MARKET_TTL", "60"))
MARKET_CACHE = {}
MARKET_LOCK = threading.Lock()
SATFLOW_CACHE = {}
SATFLOW_LOCK = threading.Lock()
UNISAT_CACHE = {}
UNISAT_LOCK = threading.Lock()
BITMAP_ID_CACHE = {}
BITMAP_ID_LOCK = threading.Lock()
VERIFY_CACHE = {}
VERIFY_LOCK = threading.Lock()
VERIFY_TTL = int(os.environ.get("SEAL_VERIFY_TTL", "3600"))
OW_CACHE = {"at": 0.0, "map": {}}
OW_LOCK = threading.Lock()


def http_json(url, data=None, timeout=30, headers=None):
    payload = json.dumps(data).encode() if data is not None else None
    request_headers = {"user-agent": "Mozilla/5.0", "content-type": "application/json"}
    if headers:
        request_headers.update(headers)
    request = urllib.request.Request(
        url,
        data=payload,
        headers=request_headers,
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read())


def valid_bitmap_id(inscription, height):
    """True only when the inscription is the valid first "N.bitmap" of that
    block. Marketplaces also carry later copies, so the id is checked against
    BitmapOCI (blocks < 840,000) or the block scan (840,000 and up)."""
    if not inscription:
        return False
    with VERIFY_LOCK:
        entry = VERIFY_CACHE.get(inscription)
        if entry and time.time() - entry[0] < VERIFY_TTL:
            return entry[1]
    try:
        result = bitmap_index.verify_one(inscription)
        ok = bool(result and result.get("valid") and int(result.get("height") or -1) == height)
    except Exception:
        ok = False
    with VERIFY_LOCK:
        VERIFY_CACHE[inscription] = (time.time(), ok)
    return ok


def okx_bitmap(height):
    body = {
        "projectIn": [OKX_PROJECT],
        "pageNum": 1,
        "pageSize": 3,
        "stateIn": [],
        "sortBy": "totalPriceAsc",
        "nameSearch": f"{height}.bitmap",
    }
    data = http_json(OKX_MARKET, body)
    items = (data.get("data") or {}).get("list") or []
    for item in items:
        if item.get("name") != f"{height}.bitmap":
            continue
        sale = item.get("sale") or {}
        price = sale.get("strPrice")
        sats = int(round(float(price) * 1e8)) if price else None
        inscription = item.get("tokenId") or ""
        if not valid_bitmap_id(inscription, height):
            continue
        return {"listed": bool(sale), "id": inscription, "price": sats, "seller": item.get("ownerAddress") or ""}
    return {"listed": False, "id": "", "price": None}


def ow_map():
    with OW_LOCK:
        if OW_CACHE["map"] and time.time() - OW_CACHE["at"] < MARKET_TTL:
            return OW_CACHE["map"]
    rows = http_json(OW_ESCROWS, timeout=60)
    mapping = {}
    for row in rows if isinstance(rows, list) else []:
        match = re.fullmatch(r"(0|[1-9][0-9]*)\.bitmap", str(row.get("name") or ""))
        price = row.get("satoshi_price")
        if not match or not isinstance(price, int) or price <= 0:
            continue
        mapping[int(match.group(1))] = {
            "id": str(row.get("inscription_id") or ""),
            "price": price,
            "seller": str(row.get("seller_address") or ""),
        }
    with OW_LOCK:
        OW_CACHE["at"] = time.time()
        OW_CACHE["map"] = mapping
    return mapping


def cached_okx(height):
    with MARKET_LOCK:
        entry = MARKET_CACHE.get(height)
        if entry and time.time() - entry[0] < MARKET_TTL:
            return entry[1]
    try:
        result = okx_bitmap(height)
    except Exception as error:
        result = {"listed": False, "id": "", "price": None, "error": str(error)}
    with MARKET_LOCK:
        MARKET_CACHE[height] = (time.time(), result)
    return result


def satflow_bitmap(height):
    payload = {
        "json": {
            "collection_id": "bitmap",
            "limit": 3,
            "inscriptionSort": "asc",
            "searchQuery": f"{height}.bitmap",
            "unlisted": True,
        }
    }
    url = SATFLOW_ITEM + "?input=" + urllib.parse.quote(json.dumps(payload))
    data = http_json(url)
    tokens = (((data.get("result") or {}).get("data") or {}).get("json") or {}).get("tokens") or []
    for token in tokens:
        if token.get("name") != f"{height}.bitmap":
            continue
        listing = token.get("listing") or {}
        price = listing.get("price")
        sats = int(price) if isinstance(price, (int, float)) and price > 0 else None
        inscription = token.get("inscription_id") or ""
        if not valid_bitmap_id(inscription, height):
            continue
        return {"listed": bool(listing), "id": inscription, "price": sats, "seller": token.get("owner") or token.get("address") or ""}
    return {"listed": False, "id": "", "price": None}


def cached_satflow(height):
    with SATFLOW_LOCK:
        entry = SATFLOW_CACHE.get(height)
        if entry and time.time() - entry[0] < MARKET_TTL:
            return entry[1]
    try:
        result = satflow_bitmap(height)
    except Exception as error:
        result = {"listed": False, "id": "", "price": None, "error": str(error)}
    with SATFLOW_LOCK:
        SATFLOW_CACHE[height] = (time.time(), result)
    return result


def satflow_stats():
    payload = {"json": {"type": "ordinals", "slug": "bitmap"}}
    url = SATFLOW_STATS + "?input=" + urllib.parse.quote(json.dumps(payload))
    data = http_json(url)
    stats = (((data.get("result") or {}).get("data") or {}).get("json") or {})
    return {
        "floor": stats.get("floorPrice"),
        "listed": stats.get("totalListed"),
        "sales1d": stats.get("sales1d"),
        "sales7d": stats.get("sales7d"),
    }


def unisat_bitmap(inscription):
    if not inscription:
        return {"listed": False, "id": "", "price": None}
    headers = {"x-api-key": UNISAT_KEY} if UNISAT_KEY else None
    data = http_json(UNISAT_INFO, {"inscriptionId": inscription}, headers=headers)
    item = data.get("data")
    if not isinstance(item, dict):
        return {"listed": False, "id": inscription, "price": None}
    price = item.get("price")
    listed = (
        bool(item.get("auctionId"))
        and isinstance(price, (int, float))
        and price > 0
        and item.get("notOnSale") is not True
    )
    return {"listed": listed, "id": inscription, "price": int(price) if listed else None, "seller": item.get("address") or ""}


def cached_unisat(inscription):
    with UNISAT_LOCK:
        entry = UNISAT_CACHE.get(inscription)
        if entry and time.time() - entry[0] < MARKET_TTL:
            return entry[1]
    try:
        result = unisat_bitmap(inscription)
    except Exception as error:
        result = {"listed": False, "id": inscription, "price": None, "error": str(error)}
    with UNISAT_LOCK:
        UNISAT_CACHE[inscription] = (time.time(), result)
    return result


def valid_bitmap_for(height, candidates):
    """The valid first N.bitmap id: BitmapOCI below 840,000, otherwise the
    first candidate id that the block scan confirms."""
    with BITMAP_ID_LOCK:
        entry = BITMAP_ID_CACHE.get(height)
        if entry and time.time() - entry[0] < entry[2]:
            return entry[1]
    inscription = ""
    if height < 840000:
        try:
            candidate = bitmap_index.OCI.inscription_id(height)
            if candidate and valid_bitmap_id(candidate, height):
                inscription = candidate
        except Exception:
            inscription = ""
    if not inscription:
        for candidate in candidates:
            value = (candidate or {}).get("id") or ""
            if value and valid_bitmap_id(value, height):
                inscription = value
                break
    ttl = VERIFY_TTL if inscription else MARKET_TTL
    with BITMAP_ID_LOCK:
        BITMAP_ID_CACHE[height] = (time.time(), inscription, ttl)
    return inscription


def handle_market_stats():
    try:
        return 200, satflow_stats()
    except Exception as error:
        return 500, {"error": str(error)}


def handle_market_bitmaps(body):
    heights = body.get("heights")
    if not isinstance(heights, list):
        return 400, {"error": "heights is required"}
    wanted = []
    for value in heights:
        try:
            height = int(value)
        except (TypeError, ValueError):
            continue
        if height >= 0 and height not in wanted:
            wanted.append(height)
    wanted = wanted[:20]

    def one(height):
        return height, cached_okx(height), cached_satflow(height)

    okx = {}
    satflow = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for height, okx_result, satflow_result in pool.map(one, wanted):
            okx[str(height)] = okx_result
            satflow[str(height)] = satflow_result
    try:
        ow = ow_map()
    except Exception as error:
        print(f"markets: ordinals wallet failed {error!r}", flush=True)
        ow = {}
    ow_out = {}
    ow_candidates = [(height, ow[height]) for height in wanted if height in ow]
    if ow_candidates:
        def check_ow(item):
            height, candidate = item
            return height, valid_bitmap_id(candidate.get("id"), height)
        with ThreadPoolExecutor(max_workers=6) as pool:
            for height, ok in pool.map(check_ow, ow_candidates):
                if ok:
                    ow_out[str(height)] = ow[height]

    def check_unisat(height):
        candidates = [okx.get(str(height)), satflow.get(str(height)), ow_out.get(str(height))]
        inscription = valid_bitmap_for(height, candidates)
        return height, cached_unisat(inscription) if inscription else {"listed": False, "id": "", "price": None}

    unisat = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for height, result in pool.map(check_unisat, wanted):
            unisat[str(height)] = result
    return 200, {"okx": okx, "satflow": satflow, "unisat": unisat, "ow": ow_out}


def warm_markets():
    try:
        ow_map()
        print("markets: ordinals wallet escrows warmed", flush=True)
    except Exception as error:
        print(f"markets: warm failed {error!r}", flush=True)


# --- Sale PSBT validation -------------------------------------------------
# A listing carries the seller's signed sale PSBT (one input = the inscription
# UTXO, one output = price + postage back to the seller, SIGHASH_SINGLE|
# ANYONECANPAY). Before publishing it we check that the PSBT really commits to
# the satpoint, the seller and the price, and that the UTXO carries only this
# one inscription (otherwise a buyer would move the others too).

UNISAT_PROXY = os.environ.get("SEAL_UNISAT_PROXY", "http://127.0.0.1:8792")
SIGHASH_SINGLE_ANYONECANPAY = 0x83
BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
BECH32_CONST = 1
BECH32M_CONST = 0x2BC830A3
BASE58_CHARSET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def _bech32_polymod(values):
    generator = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)
    chk = 1
    for value in values:
        top = chk >> 25
        chk = ((chk & 0x1FFFFFF) << 5) ^ value
        for i in range(5):
            if (top >> i) & 1:
                chk ^= generator[i]
    return chk


def _bech32_hrp_expand(hrp):
    return [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]


def _bech32_decode(address):
    if not address or (address.lower() != address and address.upper() != address):
        raise ValueError("invalid address")
    text = address.lower()
    pos = text.rfind("1")
    if pos < 1 or pos + 7 > len(text):
        raise ValueError("invalid address")
    hrp = text[:pos]
    data = []
    for char in text[pos + 1:]:
        index = BECH32_CHARSET.find(char)
        if index < 0:
            raise ValueError("invalid address")
        data.append(index)
    checksum = _bech32_polymod(_bech32_hrp_expand(hrp) + data)
    if checksum == BECH32_CONST:
        encoding = "bech32"
    elif checksum == BECH32M_CONST:
        encoding = "bech32m"
    else:
        raise ValueError("invalid address")
    return hrp, data[:-6], encoding


def _convertbits(data, frombits, tobits, pad=True):
    acc = 0
    bits = 0
    out = []
    maxv = (1 << tobits) - 1
    for value in data:
        if value < 0 or value >> frombits:
            raise ValueError("invalid address")
        acc = (acc << frombits) | value
        bits += frombits
        while bits >= tobits:
            bits -= tobits
            out.append((acc >> bits) & maxv)
    if pad:
        if bits:
            out.append((acc << (tobits - bits)) & maxv)
    elif bits >= frombits or ((acc << (tobits - bits)) & maxv):
        raise ValueError("invalid address")
    return out


def script_for_address(address):
    """The scriptPubKey for a bech32/bech32m or base58check address."""
    text = str(address or "").strip()
    if not text:
        raise ValueError("address is required")
    if text.lower().startswith(("bc1", "tb1", "bcrt1")):
        _, data, encoding = _bech32_decode(text)
        if not data:
            raise ValueError("invalid address")
        version = data[0]
        if version > 16:
            raise ValueError("invalid address")
        program = bytes(_convertbits(data[1:], 5, 8, False))
        if version == 0:
            if encoding != "bech32" or len(program) not in (20, 32):
                raise ValueError("invalid address")
            opcode = 0x00
        else:
            if encoding != "bech32m" or not (2 <= len(program) <= 40):
                raise ValueError("invalid address")
            opcode = 0x50 + version
        return bytes([opcode, len(program)]) + program
    num = 0
    for char in text:
        index = BASE58_CHARSET.find(char)
        if index < 0:
            raise ValueError("invalid address")
        num = num * 58 + index
    raw = num.to_bytes((num.bit_length() + 7) // 8, "big") if num else b""
    raw = b"\x00" * (len(text) - len(text.lstrip("1"))) + raw
    if len(raw) < 25:
        raise ValueError("invalid address")
    payload, checksum = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4] != checksum:
        raise ValueError("invalid address")
    version, hash160 = payload[0], payload[1:]
    if len(hash160) != 20:
        raise ValueError("invalid address")
    if version in (0x00, 0x6F):
        return b"\x76\xa9\x14" + hash160 + b"\x88\xac"
    if version in (0x05, 0xC4):
        return b"\xa9\x14" + hash160 + b"\x87"
    raise ValueError("invalid address")


def _read_varint(data, pos):
    if pos >= len(data):
        raise ValueError("truncated PSBT")
    first = data[pos]
    pos += 1
    if first < 0xFD:
        return first, pos
    size = 2 if first == 0xFD else 4 if first == 0xFE else 8
    if pos + size > len(data):
        raise ValueError("truncated PSBT")
    return int.from_bytes(data[pos:pos + size], "little"), pos + size


def _read_map(data, pos):
    entries = {}
    while True:
        key_len, pos = _read_varint(data, pos)
        if key_len == 0:
            return entries, pos
        if pos + key_len > len(data):
            raise ValueError("truncated PSBT")
        key = data[pos:pos + key_len]
        pos += key_len
        value_len, pos = _read_varint(data, pos)
        if pos + value_len > len(data):
            raise ValueError("truncated PSBT")
        entries[key] = data[pos:pos + value_len]
        pos += value_len


def _parse_unsigned_tx(data):
    pos = 0
    if len(data) < 4:
        raise ValueError("truncated transaction")
    version = int.from_bytes(data[pos:pos + 4], "little")
    pos += 4
    count, pos = _read_varint(data, pos)
    inputs = []
    for _ in range(count):
        if pos + 36 > len(data):
            raise ValueError("truncated transaction")
        txid = data[pos:pos + 32][::-1].hex()
        pos += 32
        vout = int.from_bytes(data[pos:pos + 4], "little")
        pos += 4
        script_len, pos = _read_varint(data, pos)
        if pos + script_len > len(data):
            raise ValueError("truncated transaction")
        pos += script_len
        if pos + 4 > len(data):
            raise ValueError("truncated transaction")
        pos += 4
        inputs.append({"txid": txid, "vout": vout})
    out_count, pos = _read_varint(data, pos)
    outputs = []
    for _ in range(out_count):
        if pos + 8 > len(data):
            raise ValueError("truncated transaction")
        value = int.from_bytes(data[pos:pos + 8], "little")
        pos += 8
        script_len, pos = _read_varint(data, pos)
        if pos + script_len > len(data):
            raise ValueError("truncated transaction")
        outputs.append({"value": value, "script": data[pos:pos + script_len]})
        pos += script_len
    if pos + 4 > len(data):
        raise ValueError("truncated transaction")
    pos += 4
    if pos != len(data):
        raise ValueError("invalid transaction")
    return {"version": version, "inputs": inputs, "outputs": outputs, "input_count": count, "output_count": out_count}


def _parse_psbt(raw):
    if not raw.startswith(b"psbt\xff"):
        raise ValueError("invalid PSBT")
    pos = 5
    global_map, pos = _read_map(raw, pos)
    unsigned = global_map.get(b"\x00")
    if unsigned is None:
        raise ValueError("invalid PSBT")
    tx = _parse_unsigned_tx(unsigned)
    input_maps = []
    for _ in range(tx["input_count"]):
        entry, pos = _read_map(raw, pos)
        input_maps.append(entry)
    output_maps = []
    for _ in range(tx["output_count"]):
        entry, pos = _read_map(raw, pos)
        output_maps.append(entry)
    if pos != len(raw):
        raise ValueError("invalid PSBT")
    tx["input_maps"] = input_maps
    tx["output_maps"] = output_maps
    return tx


def _parse_witness_utxo(value):
    if len(value) < 8:
        raise ValueError("invalid PSBT")
    amount = int.from_bytes(value[:8], "little")
    script_len, pos = _read_varint(value, 8)
    if pos + script_len != len(value):
        raise ValueError("invalid PSBT")
    return amount, value[pos:pos + script_len]


def _decode_psbt(value):
    text = str(value or "").strip()
    if not text:
        raise ValueError("a signed sale PSBT is required")
    if len(text) % 2 == 0 and HEX.fullmatch(text):
        return bytes.fromhex(text)
    try:
        return base64.b64decode(text, validate=True)
    except Exception as error:
        raise ValueError("invalid PSBT encoding") from error


def validate_sell_psbt(psbt, address, price, satpoint, inscription_id):
    """Check the seller's sale PSBT commits to the satpoint, the seller and the
    price. Returns the input amount and the parsed satpoint."""
    match = re.fullmatch(r"([0-9a-fA-F]{64}):([0-9]+):([0-9]+)", satpoint)
    if not match:
        raise ValueError("a signed PSBT needs a satpoint (txid:vout:offset)")
    sat_txid = match.group(1).lower()
    sat_vout = int(match.group(2))
    sat_offset = int(match.group(3))
    tx = _parse_psbt(_decode_psbt(psbt))
    if tx["input_count"] != 1 or tx["output_count"] != 1:
        raise ValueError("the sale PSBT must have exactly one input and one output")
    txin = tx["inputs"][0]
    if txin["txid"].lower() != sat_txid or txin["vout"] != sat_vout:
        raise ValueError("the PSBT input does not match the satpoint")
    input_map = tx["input_maps"][0]
    witness = input_map.get(b"\x01")
    if witness is None:
        raise ValueError("the PSBT input has no witness UTXO")
    amount, script = _parse_witness_utxo(witness)
    expected = script_for_address(address)
    if script != expected:
        raise ValueError("the PSBT input is not held by the seller address")
    if amount <= 0:
        raise ValueError("the PSBT input has no value")
    if sat_offset >= amount:
        raise ValueError("the satpoint offset is outside the input")
    output = tx["outputs"][0]
    if output["script"] != expected:
        raise ValueError("the PSBT output does not pay the seller address")
    if output["value"] != amount + price:
        raise ValueError("the PSBT output must pay the price plus the postage")
    sighash = input_map.get(b"\x03")
    if sighash is None or len(sighash) != 4 or int.from_bytes(sighash, "little") != SIGHASH_SINGLE_ANYONECANPAY:
        raise ValueError("the PSBT input must use SIGHASH_SINGLE|ANYONECANPAY")
    if not any(key[0] in (0x02, 0x07, 0x08, 0x13) for key in input_map):
        raise ValueError("the PSBT input is not signed")
    return amount, (sat_txid, sat_vout, sat_offset)


def check_inscription_utxo(inscription_id, address, satpoint, amount):
    """Confirm through the UniSat proxy that the inscription is still at the
    satpoint, held by the seller, and alone in its UTXO."""
    sat_txid, sat_vout, sat_offset = satpoint
    url = f"{UNISAT_PROXY}/api/unisat/v1/indexer/inscription/info/{urllib.parse.quote(inscription_id)}"
    try:
        data = http_json(url, timeout=20)
    except Exception as error:
        raise RuntimeError(f"could not verify the inscription: {error}") from error
    if data.get("code") != 0 or not isinstance(data.get("data"), dict):
        raise RuntimeError("could not verify the inscription")
    utxo = data["data"].get("utxo") or {}
    if utxo.get("isSpent"):
        raise ValueError("the inscription is spent")
    vout = utxo.get("vout")
    if str(utxo.get("txid") or "").lower() != sat_txid or vout is None or int(vout) != sat_vout:
        raise ValueError("the satpoint does not match the inscription's current output")
    if str(utxo.get("address") or "") != address:
        raise ValueError("the inscription is not held by the seller address")
    if int(utxo.get("satoshi") or 0) != amount:
        raise ValueError("the PSBT input value does not match the inscription's output")
    inscriptions = utxo.get("inscriptions") or []
    count = int(utxo.get("inscriptionsCount") or len(inscriptions))
    if count > 1 or len(inscriptions) > 1:
        raise ValueError("the UTXO carries more than one inscription")
    if count != 1 or len(inscriptions) != 1:
        raise ValueError("the inscription was not found in the UTXO")
    item = inscriptions[0]
    if str(item.get("inscriptionId") or "") != inscription_id:
        raise ValueError("the UTXO does not carry this inscription")
    if int(item.get("offset") or 0) != sat_offset:
        raise ValueError("the satpoint offset does not match the inscription")
    return True


def listing_satpoint(listing):
    match = re.fullmatch(r"([0-9a-fA-F]{64}):([0-9]+):([0-9]+)", str(listing.get("satpoint") or ""))
    if not match:
        return None
    return match.group(1).lower(), int(match.group(2))


def listing_moved(listing):
    """True when the inscription is no longer at the listing's satpoint or
    seller. Network errors are treated as "not moved" so a transient indexer
    failure never cancels a live listing."""
    inscription_id = str(listing.get("id") or "")
    seller = str(listing.get("seller") or listing.get("address") or "")
    if not inscription_id or not seller:
        return False
    url = f"{UNISAT_PROXY}/api/unisat/v1/indexer/inscription/info/{urllib.parse.quote(inscription_id)}"
    try:
        data = http_json(url, timeout=20)
    except Exception:
        return False
    if data.get("code") != 0 or not isinstance(data.get("data"), dict):
        return False
    utxo = data["data"].get("utxo") or {}
    if utxo.get("isSpent"):
        return True
    if str(utxo.get("address") or "") != seller:
        return True
    satpoint = listing_satpoint(listing)
    if satpoint is not None:
        vout = utxo.get("vout")
        if str(utxo.get("txid") or "").lower() != satpoint[0] or vout is None or int(vout) != satpoint[1]:
            return True
    return False


def check_listings():
    """Mark active listings as sold once the inscription has moved."""
    with LOCK:
        rows = load_listings()
    now = int(time.time())
    sold = set()
    for row in rows:
        if (row.get("status") or "active") != "active":
            continue
        if listing_moved(row):
            sold.add((row.get("kind") or "seal", int(row["height"]), row.get("createdAt")))
    if not sold:
        return
    with LOCK:
        current = load_listings()
        changed = False
        for item in current:
            if (item.get("status") or "active") != "active":
                continue
            key = (item.get("kind") or "seal", int(item["height"]), item.get("createdAt"))
            if key in sold:
                item["status"] = "sold"
                item["soldAt"] = now
                changed = True
        if changed:
            write_listings(current)


def watch_listings():
    while True:
        try:
            check_listings()
        except Exception as error:
            print(f"listings: check failed {error!r}", flush=True)
        time.sleep(max(10, LISTING_CHECK))


def handle_list(body):
    kind = kind_of(body)
    height = body.get("height")
    price = body.get("price")
    address = str(body.get("address") or "")
    timestamp = body.get("timestamp")
    signature = body.get("signature")
    psbt = str(body.get("psbt") or "")
    satpoint = str(body.get("satpoint") or "")
    if not isinstance(height, int) or height < 0:
        return 400, "height must be a whole number"
    if not isinstance(price, int) or price < MIN_PRICE:
        return 400, f"price must be a whole number of sats, at least {MIN_PRICE}"
    if not address:
        return 400, "address is required"
    if not fresh(timestamp):
        return 400, "the signature is missing or too old"
    if not psbt:
        return 400, "a signed sale PSBT is required"
    if not re.fullmatch(r"[0-9a-fA-F]{64}:[0-9]+:[0-9]+", satpoint):
        return 400, "a signed PSBT needs a satpoint (txid:vout:offset)"
    if kind == "bitmap":
        inscription = str(body.get("id") or "")
        if not inscription:
            return 400, "the bitmap id is required"
        try:
            result = bitmap_index.verify_one(inscription)
        except Exception as error:
            return 500, f"could not verify the bitmap: {error}"
        if not result or not result.get("valid") or int(result.get("height") or -1) != height:
            return 400, "this is not the valid bitmap of that block"
        try:
            holder = str((bitmap_index.info(inscription) or {}).get("address") or "")
        except Exception:
            holder = ""
        if holder != address:
            return 400, "the connected address is not the holder of this bitmap"
        listing_id = inscription
    else:
        seal = load_seals().get(height)
        if not seal:
            return 400, f"{height}.seal is not in the list"
        if str(seal.get("address") or "") != address:
            return 400, "the connected address is not the holder of this seal"
        listing_id = seal.get("id") or ""
        if not listing_id:
            return 400, "the seal has no inscription id"
    if not verify(address, list_message(kind, height, price, timestamp), signature):
        return 400, "the signature did not verify"
    try:
        amount, parsed_satpoint = validate_sell_psbt(psbt, address, price, satpoint, listing_id)
    except ValueError as error:
        return 400, str(error)
    try:
        check_inscription_utxo(listing_id, address, parsed_satpoint, amount)
    except ValueError as error:
        return 400, str(error)
    except RuntimeError as error:
        return 503, str(error)
    with LOCK:
        rows = [
            item for item in load_listings()
            if not (int(item["height"]) == height and (item.get("kind") or "seal") == kind)
        ]
        rows.append({
            "kind": kind,
            "height": height,
            "id": listing_id,
            "price": price,
            "seller": address,
            "createdAt": int(timestamp),
            "status": "active",
            "verified": True,
            "satpoint": satpoint,
            "psbt": psbt,
        })
        write_listings(rows)
    return 200, {"ok": True, "kind": kind, "height": height, "price": price}


def handle_refresh():
    """Re-check active listings now (called by the buyer right after a
    purchase) so the listing is marked sold without waiting for the timer."""
    try:
        check_listings()
        return 200, {"ok": True}
    except Exception as error:
        return 500, str(error)


def handle_cancel(body):
    kind = kind_of(body)
    height = body.get("height")
    address = str(body.get("address") or "")
    timestamp = body.get("timestamp")
    signature = body.get("signature")
    if not isinstance(height, int) or height < 0:
        return 400, "height must be a whole number"
    if not address:
        return 400, "address is required"
    if not fresh(timestamp):
        return 400, "the signature is missing or too old"
    if not verify(address, cancel_message(kind, height, timestamp), signature):
        return 400, "the signature did not verify"
    with LOCK:
        rows = load_listings()
        target = next(
            (item for item in rows if int(item["height"]) == height and (item.get("kind") or "seal") == kind),
            None,
        )
        if target is None:
            return 404, "no such listing"
        seller = str(target.get("seller") or target.get("address") or "")
        if seller != address:
            return 400, "the connected address is not the seller of this listing"
        rows = [
            item for item in rows
            if not (int(item["height"]) == height and (item.get("kind") or "seal") == kind)
        ]
        write_listings(rows)
    return 200, {"ok": True, "kind": kind, "height": height}


class Handler(BaseHTTPRequestHandler):
    server_version = "seal-market/1"

    def _send(self, status, payload):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.send_header("access-control-allow-origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-methods", "POST, GET, OPTIONS")
        self.send_header("access-control-allow-headers", "content-type")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/health":
            self._send(200, {"ok": True})
            return
        if parsed.path == "/api/bitmaps":
            query = urllib.parse.parse_qs(parsed.query)
            address = (query.get("address") or [""])[0]
            status, result = handle_bitmaps(address)
            self._send(status, result)
            return
        if parsed.path == "/api/bitmap":
            query = urllib.parse.parse_qs(parsed.query)
            try:
                height = int((query.get("height") or [""])[0])
            except (TypeError, ValueError):
                self._send(400, {"error": "height is required"})
                return
            status, result = handle_bitmap(height)
            self._send(status, result)
            return
        if parsed.path == "/api/pairs":
            status, result = handle_pairs()
            self._send(status, result)
            return
        if parsed.path == "/api/markets/stats":
            status, result = handle_market_stats()
            self._send(status, result)
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            length = 0
        if length > 65536:
            self._send(413, {"error": "body too large"})
            return
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self._send(400, {"error": "invalid JSON"})
            return
        if not isinstance(body, dict):
            self._send(400, {"error": "invalid body"})
            return
        if self.path == "/api/list":
            status, result = handle_list(body)
        elif self.path == "/api/cancel":
            status, result = handle_cancel(body)
        elif self.path == "/api/refresh":
            status, result = handle_refresh()
        elif self.path == "/api/bitmaps/verify":
            status, result = handle_bitmaps_verify(body)
        elif self.path == "/api/markets/bitmaps":
            status, result = handle_market_bitmaps(body)
        else:
            self._send(404, {"error": "not found"})
            return
        if status == 200:
            self._send(200, result)
        else:
            self._send(status, {"error": result})

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} {fmt % args}", flush=True)


def warm_bitmaps():
    """Fetch the BitmapOCI chunks once at startup so the first /api/bitmaps
    query does not pay for them (they never change)."""
    try:
        for page in range(len(bitmap_index.OCI_CHUNKS)):
            bitmap_index.OCI.sat(page * 100000)
        print("bitmaps: OCI chunks warmed", flush=True)
    except Exception as error:
        print(f"bitmaps: warm failed {error!r}", flush=True)


def main():
    if not LISTINGS.exists():
        LISTINGS.write_text("[]\n")
    threading.Thread(target=warm_bitmaps, daemon=True).start()
    threading.Thread(target=warm_markets, daemon=True).start()
    threading.Thread(target=watch_listings, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"market api on {HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
