// Market helpers shared by the home page (app.js) and the market page
// (market.js).
//
// This module is pure: no DOM and no side effects. It is safe to import from
// anywhere.

export function marketHref(height) {
  return `/market.html?height=${Number(height)}`;
}

// A listing is for a seal or a bitmap of a block. The kind is part of the signed
// text, so a seal listing and a bitmap listing of the same height never collide.
export function listingKind(entry) {
  return entry?.kind === "bitmap" ? "bitmap" : "seal";
}

// The key of a listing: one seal listing and one bitmap listing can share a
// height, so the height alone is not enough.
export function listingKey(kind, height) {
  return `${kind === "bitmap" ? "bitmap" : "seal"}:${Number(height)}`;
}

// The exact text the seller signs. The VPS rebuilds it from the same fields, so
// the two must stay in step.
export function listMessage(kind, height, price, timestamp) {
  const k = kind === "bitmap" ? "bitmap" : "seal";
  return `${k} ${height} list ${price} sats at ${timestamp}`;
}

export function cancelMessage(kind, height, timestamp) {
  const k = kind === "bitmap" ? "bitmap" : "seal";
  return `${k} ${height} cancel at ${timestamp}`;
}

// The live BTC price in USD, from the same mempool sources the site already
// uses. Returns 0 when no source answers.
export async function loadBtcPrice() {
  const bases = [
    "https://mempool.space/api",
    "https://mempool.emzy.de/api",
    "https://mempool.ninja/api",
  ];
  for (const base of bases) {
    try {
      const response = await fetch(`${base}/v1/prices`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) continue;
      const data = await response.json();
      const usd = Number(data?.USD);
      if (Number.isFinite(usd) && usd > 0) return usd;
    } catch {
      // Try the next source.
    }
  }
  return 0;
}

// The dollar value of a satoshi amount, at the given BTC price.
export function usdForSats(sats, price) {
  const amount = Number(sats);
  if (!Number.isFinite(amount) || amount <= 0 || !price) return "";
  const usd = (amount / 100000000) * price;
  return `≈ $${usd.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 2 })}`;
}

// The inverse: whole sats for a dollar amount, at the given BTC price.
export function satsFromUsd(usd, price) {
  const amount = Number(usd);
  if (!Number.isFinite(amount) || amount <= 0 || !price) return 0;
  return Math.round((amount / price) * 100000000);
}

// POST a signed listing (or cancel) to the VPS. Throws with the server's message
// on failure.
export async function postJson(path, payload) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json())?.error || "";
    } catch {
      // The body was not JSON.
    }
    throw new Error(detail || `The server replied ${response.status}`);
  }
  return response.json().catch(() => ({}));
}

export function listingLabel(listing) {
  return listing ? `Listed · ${Number(listing.price).toLocaleString("en-US", { useGrouping: false })} sats` : "List";
}

// Per-wallet purchase history, kept in localStorage. Entries carry the buyer's
// ordinals and payment addresses so the wallet drawer can filter by the
// connected wallet. Local to this browser; the chain remains the source of
// truth.
const HISTORY_KEY = "seal.history";

export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function addHistory(entries) {
  if (!Array.isArray(entries) || !entries.length) return;
  try {
    const list = loadHistory();
    const next = [...entries, ...list].slice(0, 200);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Storage may be unavailable (private mode); the history just won't persist.
  }
}

// Read listings.json and return a Map<height, listing> of the active listings.
// A listing is dropped when it is sold or cancelled. A missing file is not an
// error: nothing is for sale until the file says so.
export async function loadListings() {
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const url = local ? "https://dev.sealprotocol.art/listings.json" : "/listings.json";
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return new Map();
    const list = await response.json();
    const map = new Map();
    if (Array.isArray(list)) {
      for (const entry of list) {
        const height = Number(entry?.height);
        if (Number.isInteger(height) && entry.status !== "sold" && entry.status !== "cancelled") {
          map.set(listingKey(listingKind(entry), height), entry);
        }
      }
    }
    return map;
  } catch {
    return new Map();
  }
}
