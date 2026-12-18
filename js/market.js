// Market page: the seals for sale, read from listings.json joined with
// seals.json. Listing happens on the home page (the list dialog); this page is
// for browsing only. No transaction here: no signature, no PSBT, no custody.

import { bitmapSvg, bitmapLayout, logTxSize } from "./bitmap.js?v=7";
import { glyphSvg } from "./glyph.js?v=11";
import { allWallets, availableWallets, clearConnection, connectWallet, disconnectWallet, getAddresses, isMobileDevice, loadConnection, saveConnection, signMessage, signPsbt } from "./wallet.js?v=27";
import { listingKind, listingKey, loadListings, loadBtcPrice, usdForSats, postJson, listMessage, cancelMessage, loadHistory, addHistory } from "./market-lib.js?v=6";
import { buildSellPsbt, buildBuyPsbt, finalizeBuyPsbt, buildSplitPsbt, finalizePsbt, sellPsbtTapInternalKey, buildBatchBuyPsbt, finalizeBatchBuyPsbt } from "./sale.js?v=8";
import { SPECIAL_FILTERS, SHAPE_FILTERS, SHAPE_BY_KEY, CANONICAL_SHAPES, shapeOf, shapeMatches, shapeIcon, specialLabel, rings } from "./filters.js?v=1";

// The public site keeps the market Connect disabled until the mainnet flow is
// validated; dev and localhost work normally.
const PUBLIC_SITE = location.hostname === "sealprotocol.art";

const marketMade = document.querySelector("#market-made");
const marketStatus = document.querySelector("#market-status");
const marketTrust = document.querySelector("#market-trust");
const marketBuySelected = document.querySelector("#market-buy-selected");

const walletEl = document.querySelector("#wallet");
const walletConnect = document.querySelector("#wallet-connect");
const walletMenu = document.querySelector("#wallet-menu");
const walletAddress = document.querySelector("#wallet-address");
const walletDisconnect = document.querySelector("#wallet-disconnect");
const walletNote = document.querySelector("#wallet-note");
const walletDialog = document.querySelector("#wallet-dialog");
const walletDrawerClose = document.querySelector("#wallet-drawer-close");
const walletDrawerCopy = document.querySelector("#wallet-drawer-copy");
const yourSection = document.querySelector("#your-section");
const yourWallet = document.querySelector("#your-wallet");
const yourStatus = document.querySelector("#your-status");
const yourPages = document.querySelector("#your-pages");
const yourCopy = document.querySelector("#your-copy");
const yourFilters = document.querySelector("#your-filters");

let seals = [];
let listings = [];
let connected = null;
let copyTimer = 0;
let btcPrice = 0; // live USD price of one bitcoin, for the $ readout
const selectedListings = new Set(); // "kind:height" keys selected for a batch buy

// --- Testnet mode: on a testnet the market is client-side (localStorage),
// because market.py and seals.json are mainnet-only. For testing only. ---
function netParam() {
  const host = location.hostname;
  const testable = host === "dev.sealprotocol.art" || host === "localhost" || host === "127.0.0.1";
  if (!testable) return "";
  const net = new URLSearchParams(location.search).get("net");
  if (["testnet3", "testnet4", "signet"].includes(net)) {
    try { sessionStorage.setItem("seal.net", net); } catch {}
    return net;
  }
  try { return sessionStorage.getItem("seal.net") || ""; } catch { return ""; }
}

function isTestnetMode() {
  if (netParam()) return true;
  return /^(tb|bcrt)/i.test(connected?.accounts?.[0] || "");
}

function isSignetMode() {
  return netParam() === "signet";
}

const TESTNET_LISTINGS_KEY = "seal.testnet.listings";

function loadTestnetListings() {
  try {
    const raw = localStorage.getItem(TESTNET_LISTINGS_KEY);
    const list = raw ? JSON.parse(raw) : [];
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

function saveTestnetListings(map) {
  try {
    localStorage.setItem(TESTNET_LISTINGS_KEY, JSON.stringify([...map.values()]));
  } catch {}
}

async function loadListingsForMarket() {
  return isTestnetMode() ? loadTestnetListings() : loadListings();
}

async function postListing(path, payload) {
  if (!isTestnetMode()) return postJson(path, payload);
  const map = loadTestnetListings();
  const key = listingKey(payload.kind, payload.height);
  if (path === "/api/list") {
    map.set(key, { ...payload, seller: payload.address, status: "active", createdAt: payload.timestamp });
  } else if (path === "/api/cancel") {
    map.delete(key);
  }
  saveTestnetListings(map);
  return { ok: true };
}
let yourBitmaps = new Map(); // height -> { id, number, confirmed, address }
let yourBitmapsLoading = false;
let yourBitmapsError = "";
let yourFilter = "all";
let yourPage = 1;
const YOUR_PAGE_SIZE = 10;
const YOUR_FILTER_LABELS = { all: "All", pairs: "Pairs", bitmaps: "Bitmap only", seals: "Seal only", sale: "For sale", history: "History" };
let marketBitmaps = new Map(); // height -> { okx, satflow, unisat, ow, at }
let marketBitmapsLoading = false;
let marketBitmapsPromise = Promise.resolve();
const marketBitmapsQueue = new Set();
const MARKET_BITMAP_TTL = 60000;

function escapeText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

function shortId(id) {
  return id.length <= 18 ? id : `${id.slice(0, 8)}…${id.slice(-8)}`;
}

function shortAddress(address) {
  const text = String(address || "");
  return text.length <= 20 ? text : `${text.slice(0, 8)}…${text.slice(-6)}`;
}

function sats(value) {
  return `${Number(value).toLocaleString("en-US", { useGrouping: false })} sats`;
}

// --- Verified badge: market.py checks every listing on-chain before writing it
// (first valid seal/bitmap, holder confirmed). The shield shows that proof;
// clicking it opens the details. ---

const VERIFY_SHIELD = `<svg class="verify-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5 4.5 5.4v6.1c0 4.6 3.1 8.6 7.5 10 4.4-1.4 7.5-5.4 7.5-10V5.4L12 2.5Z" fill="currentColor"/><path d="m8.4 12.1 2.5 2.5 4.7-5" fill="none" stroke="#1a1206" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function isVerified(listing) {
  // Listings written before the flag existed were still validated on write.
  return Boolean(listing) && listing.verified !== false;
}

function verifyBadge(kind, height, listing) {
  if (!isVerified(listing)) return "";
  const label = `Verified on-chain: first valid ${height}.${kind}`;
  return `<button type="button" class="verify-badge" data-verify="${kind}:${height}" title="${label}" aria-label="${label}">${VERIFY_SHIELD}</button>`;
}

let verifyPop = null;

function closeVerifyPop() {
  if (verifyPop) {
    verifyPop.remove();
    verifyPop = null;
  }
}

function placeVerifyPop(pop, anchor) {
  const rect = anchor.getBoundingClientRect();
  const width = pop.offsetWidth;
  const height = pop.offsetHeight;
  let left = rect.left;
  let top = rect.bottom + 6;
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
  if (left < 8) left = 8;
  if (top + height > window.innerHeight - 8) top = rect.top - height - 6;
  if (top < 8) top = 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function openVerifyPop(anchor, kind, height) {
  closeVerifyPop();
  const listing = listingFor(kind, height);
  if (!listing) return;
  const seal = kind === "seal" ? sealByHeight(height) : null;
  const id = kind === "seal" ? (seal?.id || listing.id || "") : (listing.id || "");
  const holder = kind === "seal" ? (seal?.address || listing.seller || "") : (listing.seller || "");
  const confirmed = kind === "seal" ? Number(seal?.confirmed || 0) : 0;
  const method = kind === "seal"
    ? `First inscription of ${height}.seal`
    : (height < 840000 ? "BitmapOCI on-chain index" : "Earliest copy in the block scan");
  const idLink = id
    ? `<a href="https://ordinals.com/inscription/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`
    : "—";
  const holderLink = holder
    ? `<a href="https://mempool.space/address/${encodeURIComponent(holder)}" target="_blank" rel="noopener noreferrer">${escapeText(shortAddress(holder))}</a>`
    : "—";
  const pop = document.createElement("div");
  pop.className = "verify-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Verification details");
  pop.innerHTML = `
    <div class="verify-pop-head">${VERIFY_SHIELD}<b>Verified on-chain</b></div>
    <dl>
      <dt>Item</dt><dd>${height}.${kind}</dd>
      <dt>Proof</dt><dd>${escapeText(method)}</dd>
      <dt>Inscription</dt><dd>${idLink}</dd>
      <dt>Holder</dt><dd>${holderLink}</dd>
      ${confirmed ? `<dt>Confirmed</dt><dd>block ${confirmed.toLocaleString("en-US", { useGrouping: false })}</dd>` : ""}
    </dl>
    <p class="verify-pop-note">Checked by the market server when listed: the first valid inscription and its holder.</p>
  `;
  document.body.appendChild(pop);
  verifyPop = pop;
  placeVerifyPop(pop, anchor);
}

function openTrustPop(anchor) {
  closeVerifyPop();
  const pop = document.createElement("div");
  pop.className = "verify-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "How listings are verified");
  pop.innerHTML = `
    <div class="verify-pop-head">${VERIFY_SHIELD}<b>Verified on-chain</b></div>
    <p class="verify-pop-note">Every listing is checked by the market server before it is published: it must be the first valid inscription of {height}.seal or {height}.bitmap, and the connected address must be its holder. A later copy of the text cannot be listed.</p>
  `;
  document.body.appendChild(pop);
  verifyPop = pop;
  placeVerifyPop(pop, anchor);
}

document.addEventListener("click", (event) => {
  if (!verifyPop) return;
  if (verifyPop.contains(event.target)) return;
  if (event.target.closest("[data-verify], #market-trust")) return;
  closeVerifyPop();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeVerifyPop();
});
window.addEventListener("resize", closeVerifyPop);
window.addEventListener("scroll", closeVerifyPop, true);

// Same shape app.js builds from a seals.json row, so glyphSvg draws the picture.
function storedBlock(seal) {
  if (typeof seal.hash !== "string" || !/^[0-9a-f]{64}$/i.test(seal.hash)) return null;
  const timestamp = Number(seal.timestamp);
  const txCount = Number(seal.tx_count);
  if (!Number.isFinite(timestamp) || !Number.isFinite(txCount)) return null;
  return { id: seal.hash, height: seal.height, timestamp, tx_count: txCount };
}

function glyphImage(block) {
  const svg = glyphSvg(block).replace(/\s+/g, " ").trim();
  const src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  const file = `${Number(block.height)}.seal.svg`;
  return `<img class="glyph" src="${src}" alt="${file}" width="160" height="160" draggable="false">`;
}

// --- Bitmap pictures: the real bitmap of a block, from mempool (block hash,
// then the tx values per block). Cached, and fetched lazily so the page paints
// at once with a plain square and fills in the picture when it arrives. ---

const MEMPOOLS = [
  "https://mempool.space/api",
  "https://mempool.emzy.de/api",
  "https://mempool.ninja/api",
];

async function mempoolGet(path, asText) {
  for (const base of MEMPOOLS) {
    try {
      const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) continue;
      return asText ? await response.text() : await response.json();
    } catch {
      // Try the next source.
    }
  }
  throw new Error("mempool");
}

const bitmapSvgCache = new Map();
const bitmapValuesCache = new Map();
const bitmapPending = new Set();

async function fetchBitmapSvg(height) {
  const hash = (await mempoolGet(`/block-height/${height}`, true)).trim();
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  const rows = await mempoolGet(`/v1/block/${hash}/summary`, false);
  const values = Array.isArray(rows) ? rows.map((tx) => Number(tx.value) || 0) : [];
  if (values.length) {
    bitmapValuesCache.set(height, values);
    bitmapSvgCache.set(height, bitmapSvg(values));
  }
}

function scheduleBitmap(height) {
  if (bitmapSvgCache.has(height) || bitmapPending.has(height)) return;
  bitmapPending.add(height);
  fetchBitmapSvg(height).then(() => {
    bitmapPending.delete(height);
    if (bitmapSvgCache.has(height)) {
      renderSale();
      if (marketSpecialDialog?.open) renderMarketSpecial();
      if (connected) renderWallet();
    }
  }, () => bitmapPending.delete(height));
}

function dataImage(svg, alt) {
  const compact = svg.replace(/\s+/g, " ").trim();
  const src = `data:image/svg+xml,${encodeURIComponent(compact)}`;
  return `<img class="glyph" src="${src}" alt="${alt}" width="160" height="160" draggable="false">`;
}

function bitmapGlyph(height) {
  return `<span class="bitmap-glyph" aria-hidden="true"><svg viewBox="0 0 100 100" role="img"><rect x="4" y="4" width="92" height="92" fill="#f7931a"/><text x="50" y="60" text-anchor="middle" font-family="monospace" font-size="26" fill="#1a1206">${height}</text></svg></span>`;
}

function sealByHeight(height) {
  return seals.find((seal) => Number(seal.height) === Number(height)) || null;
}

function sealCard(seal, block, extra = "", listing = null) {
  const inscription = `https://ordinals.com/inscription/${encodeURIComponent(seal.id)}`;
  const badge = verifyBadge("seal", block.height, listing);
  return `
    <article class="seal" data-height="${block.height}" data-kind="seal">
      ${glyphImage(block)}
      <div>
        <span class="seal-title">${block.height}.seal${badge}</span>
        <small>${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</small>
        <a href="${inscription}" title="${escapeText(seal.id)}">${escapeText(shortId(seal.id))}</a>
        ${extra}
      </div>
    </article>
  `;
}

function bitmapCard(listing, extra = "") {
  const height = Number(listing.height);
  if (!bitmapSvgCache.has(height)) scheduleBitmap(height);
  const picture = bitmapSvgCache.has(height)
    ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`)
    : bitmapGlyph(height);
  const id = String(listing.id || "");
  const inscription = `https://ordinals.com/inscription/${encodeURIComponent(id)}`;
  const badge = verifyBadge("bitmap", height, listing);
  return `
    <article class="seal" data-height="${height}" data-kind="bitmap">
      ${picture}
      <div>
        <span class="seal-title">${height}.bitmap${badge}</span>
        <small>bitmap</small>
        <a href="${inscription}" title="${escapeText(id)}">${escapeText(shortId(id))}</a>
        ${extra}
      </div>
    </article>
  `;
}

const locallySold = new Set(); // "kind:height" keys bought in this session

function activeListings() {
  return listings.filter((entry) => entry && entry.status !== "sold" && entry.status !== "cancelled" && !locallySold.has(listingKey(listingKind(entry), entry.height)));
}

function updateBatchButton() {
  for (const key of [...selectedListings]) {
    const [kind, height] = key.split(":");
    const listing = listingFor(kind, Number(height));
    if (!listing || !listing.psbt) selectedListings.delete(key);
  }
  if (!marketBuySelected) return;
  const count = selectedListings.size;
  marketBuySelected.hidden = count === 0;
  marketBuySelected.textContent = count === 1 ? "Buy selected (1)" : `Buy selected (${count})`;
}

function renderSale() {
  marketMade.className = marketView === "list" ? "gallery list" : "gallery";
  const rows = filteredListings()
    .map((listing) => {
      const key = `${listingKind(listing)}:${listing.height}`;
      const buy = listing.psbt
        ? `<label class="buy-select"><input type="checkbox" data-select="${key}"${selectedListings.has(key) ? " checked" : ""}> <span>Select</span></label>
           <button type="button" class="list-link listed" data-buy="${key}" title="Buy on .seal market">Buy · ${btcLabel(listing.price)}</button>`
        : "";
      const extra = `
        <b class="price">${sats(listing.price)}</b>
        <small class="usd">${usdForSats(listing.price, btcPrice)}</small>
        <small class="seller">${escapeText(shortAddress(sellerOf(listing)))}</small>
        ${buy}
      `;
      if (listingKind(listing) === "bitmap") return bitmapCard(listing, extra);
      const seal = sealByHeight(listing.height);
      const block = seal ? storedBlock(seal) : null;
      if (!seal || !block) return "";
      return sealCard(seal, block, extra, listing);
    })
    .filter(Boolean);
  if (!rows.length) {
    marketStatus.className = "result";
    marketStatus.textContent = `No ${marketKind === "bitmap" ? "bitmaps" : "seals"} for sale yet.`;
    marketMade.innerHTML = "";
    renderTrust();
    return;
  }
  marketStatus.className = "result";
  marketStatus.textContent = `${rows.length} ${marketKind === "bitmap" ? "bitmap" : "seal"}${rows.length === 1 ? "" : "s"} for sale.`;
  marketMade.innerHTML = rows.join("");
  renderTrust();
  updateBatchButton();
}

function renderTrust() {
  if (!marketTrust) return;
  const active = activeListings();
  const total = active.length;
  if (!total) {
    marketTrust.hidden = true;
    marketTrust.innerHTML = "";
    return;
  }
  const verified = active.filter(isVerified).length;
  marketTrust.hidden = false;
  marketTrust.innerHTML = `${VERIFY_SHIELD}<span>${verified === total
    ? `All ${total} listing${total === 1 ? "" : "s"} verified on-chain`
    : `${verified} of ${total} listings verified on-chain`}</span>`;
}

// --- Filter: one dropdown, the same pattern as the Inscribed list ---

const marketKindEl = document.querySelector("#market-kind");
const marketKindButtons = [...marketKindEl.querySelectorAll("[data-market-kind]")];
const marketViewEl = document.querySelector("#market-view");
const marketViewButtons = [...marketViewEl.querySelectorAll("[data-market-view]")];
const marketRecent = document.querySelector("#market-recent");
const marketRecentToggle = document.querySelector("#market-recent-toggle");
const marketRecentMenu = document.querySelector("#market-recent-menu");

let marketKind = "seal";
let marketFilter = "all";
let marketView = "grid";

const FILTER_ITEMS = {
  seal: [
    { filter: "all", label: "All" },
    { sep: true },
    { filter: "era:5", label: "5 circles" },
    { filter: "era:4", label: "4 circles" },
    { filter: "era:3", label: "3 circles" },
    { filter: "era:2", label: "2 circles" },
    { filter: "era:1", label: "1 circle" },
    { sep: true },
    { filter: "latest", label: "Latest" },
    { filter: "price:asc", label: "Price: low to high" },
    { filter: "price:desc", label: "Price: high to low" },
    { filter: "height", label: "By height" },
  ],
  bitmap: [
    { filter: "all", label: "All" },
    { sep: true },
    { filter: "latest", label: "Latest" },
    { filter: "price:asc", label: "Price: low to high" },
    { filter: "price:desc", label: "Price: high to low" },
    { filter: "height", label: "By height" },
  ],
};

function filterLabel(filter) {
  const item = FILTER_ITEMS[marketKind].find((entry) => entry.filter === filter);
  return item ? item.label : "All";
}

function paintMarketMenu() {
  marketRecentMenu.innerHTML = FILTER_ITEMS[marketKind].map((item) => {
    if (item.sep) return `<span class="menu-sep" role="separator"></span>`;
    const checked = item.filter === marketFilter;
    return `<button type="button" class="chip${checked ? " on" : ""}" role="menuitemradio" data-filter="${item.filter}" aria-checked="${checked ? "true" : "false"}">${item.label}</button>`;
  }).join("");
  marketRecentToggle.innerHTML = `${filterLabel(marketFilter)} <span class="caret" aria-hidden="true">▾</span>`;
}

function setMarketKind(kind) {
  if (kind === marketKind) return;
  marketKind = kind;
  marketFilter = "all";
  marketSpecial = "all";
  paintMarketSpecialButton();
  for (const button of marketKindButtons) {
    const on = button.dataset.marketKind === kind;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }
  paintMarketMenu();
  setMarketMenu(false);
  renderSale();
}

marketKindEl.addEventListener("click", (event) => {
  const button = event.target.closest("[data-market-kind]");
  if (!button) return;
  setMarketKind(button.dataset.marketKind);
});

marketViewEl.addEventListener("click", (event) => {
  const button = event.target.closest("[data-market-view]");
  if (!button) return;
  marketView = button.dataset.marketView;
  for (const item of marketViewButtons) {
    const on = item === button;
    item.classList.toggle("on", on);
    item.setAttribute("aria-pressed", on ? "true" : "false");
  }
  renderSale();
});

function filteredListings() {
  let rows = activeListings().filter((listing) => listingKind(listing) === marketKind);
  if (marketKind === "seal" && marketSpecial !== "all") {
    rows = rows.filter((listing) => {
      const seal = sealByHeight(listing.height);
      const block = seal ? storedBlock(seal) : null;
      if (!block) return false;
      if (marketSpecial.startsWith("shape:")) {
        const def = SHAPE_BY_KEY.get(marketSpecial.slice(6));
        const shape = shapeOf(block.id);
        return def && shape ? def.test(shape) : false;
      }
      const def = SPECIAL_FILTERS.find((f) => f.key === marketSpecial);
      return def ? def.test(Number(listing.height)) : true;
    });
  }
  if (marketKind === "bitmap" && marketSpecial !== "all") {
    rows = rows.filter((listing) => {
      const values = bitmapValuesCache.get(Number(listing.height));
      if (!values) return false;
      if (marketSpecial.startsWith("tx:")) {
        const def = TX_FILTERS.find((f) => f.key === marketSpecial.slice(3));
        return def ? def.test(values.length) : true;
      }
      if (marketSpecial.startsWith("form:")) {
        const def = FORM_FILTERS.find((f) => f.key === marketSpecial.slice(5));
        const layout = bitmapForm(values);
        return def && layout ? def.test(layout) : false;
      }
      return true;
    });
  }
  if (marketFilter.startsWith("era:")) {
    const era = marketFilter.slice(4);
    return rows.filter((listing) => String(rings(Number(listing.height))) === era);
  }
  const sorted = [...rows];
  if (marketFilter === "latest") {
    sorted.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  } else if (marketFilter === "price:asc") {
    sorted.sort((a, b) => Number(a.price) - Number(b.price));
  } else if (marketFilter === "price:desc") {
    sorted.sort((a, b) => Number(b.price) - Number(a.price));
  } else {
    sorted.sort((a, b) => Number(a.height) - Number(b.height));
  }
  return sorted;
}

// --- Special filters (Numbers / Shapes), applied to the seal listings ---

const marketSpecialOpen = document.querySelector("#market-special-open");
const marketSpecialDialog = document.querySelector("#market-special-dialog");
const marketSpecialBody = document.querySelector("#market-special-body");
let marketSpecial = "all";
let marketSpecialTab = "numbers";
let marketSpecialInfoOpen = false;

function marketSealItems() {
  return activeListings()
    .filter((listing) => listingKind(listing) === "seal")
    .map((listing) => {
      const seal = sealByHeight(listing.height);
      const block = seal ? storedBlock(seal) : null;
      return block ? { height: Number(listing.height), block, seal, listing } : null;
    })
    .filter(Boolean);
}

const TX_FILTERS = [
  { key: "solo", label: "Solo", hint: "1 transaction", test: (n) => n === 1 },
  { key: "duo", label: "Duo", hint: "2 transactions", test: (n) => n === 2 },
  { key: "trio", label: "Trio", hint: "3 transactions", test: (n) => n === 3 },
  { key: "quartet", label: "Quartet", hint: "4 transactions", test: (n) => n === 4 },
  { key: "quintet", label: "Quintet", hint: "5 transactions", test: (n) => n === 5 },
  { key: "swarm", label: "Swarm", hint: "6 or more", test: (n) => n >= 6 },
];

const FORM_FILTERS = [
  { key: "monolith", label: "Monolith", hint: "one huge square", test: (l) => l.count >= 2 && l.frac >= 0.6 },
  { key: "mosaic", label: "Mosaic", hint: "mixed sizes", test: (l) => l.max - l.min >= 3 },
  { key: "spire", label: "Spire", hint: "taller than wide", test: (l) => l.height > l.width * 1.2 },
  { key: "banner", label: "Banner", hint: "wider than tall", test: (l) => l.width > l.height * 1.2 },
  { key: "scatter", label: "Scatter", hint: "few squares", test: (l) => l.slots <= 5 },
  { key: "packed", label: "Packed", hint: "many squares", test: (l) => l.slots >= 20 },
];

// bitmapLayout plus the area fraction of the largest square (max^2 / sum of
// size^2), used by the Monolith filter: one square dominating the picture.
function bitmapForm(values) {
  const layout = bitmapLayout(values);
  if (!layout) return null;
  let sumSq = 0;
  let max = 0;
  for (const value of values) {
    const size = logTxSize(value);
    sumSq += size * size;
    if (size > max) max = size;
  }
  layout.frac = sumSq ? (max * max) / sumSq : 0;
  return layout;
}

const BITMAP_ICONS = {
  solo: [1],
  duo: [1, 1],
  trio: [1, 1, 1],
  quartet: [1, 1, 1, 1],
  quintet: [1, 1, 1, 1, 1],
  swarm: Array(20).fill(1),
  // Form icons: each value maps to a square side via logTxSize, so the chosen
  // sat totals give a layout that reads as the name (fine grid, coarse grid,
  // mixed sizes, tall column, wide strip, few squares).
  monolith: [5000000000, 100000, 100000, 100000],
  mosaic: [100000, 100000, 5000000, 50000000, 500000000, 5000000000],
  spire: [5000000000, 5000000000, 5000000000],
  banner: [625000000, 100000, 100000],
  scatter: [100000, 5000000, 50000000],
  packed: Array(20).fill(5000000),
};

// Real block examples for the filter icons (found on-chain), one distinct block
// per category so no two filters show the same picture. The icon always uses
// this example (not the listed bitmap: a single listing can match several forms
// at once, which made the icons identical). banner has no distinct real block
// yet, so it falls back to the canonical icon above.
const BITMAP_EXAMPLES = {
  solo: 0,
  duo: 170,
  trio: 586,
  quartet: 546,
  quintet: 54872,
  swarm: 979999,
  monolith: 187,
  mosaic: 978000,
  spire: 2813,
  banner: null,
  scatter: 3309,
  packed: 979000,
};

function marketSpecialLabel() {
  if (marketSpecial === "all") return "Special";
  if (marketSpecial.startsWith("tx:")) {
    const def = TX_FILTERS.find((f) => f.key === marketSpecial.slice(3));
    return `Special: ${def ? def.label : "Tx"}`;
  }
  if (marketSpecial.startsWith("form:")) {
    const def = FORM_FILTERS.find((f) => f.key === marketSpecial.slice(5));
    return `Special: ${def ? def.label : "Form"}`;
  }
  return `Special: ${specialLabel(marketSpecial)}`;
}

function paintMarketSpecialButton() {
  if (!marketSpecialOpen) return;
  const on = marketSpecial !== "all";
  marketSpecialOpen.classList.toggle("on", on);
  marketSpecialOpen.textContent = marketSpecialLabel();
}

function marketBitmapItems() {
  return activeListings()
    .filter((listing) => listingKind(listing) === "bitmap")
    .map((listing) => {
      const height = Number(listing.height);
      const values = bitmapValuesCache.get(height);
      return values ? { height, values, listing } : null;
    })
    .filter(Boolean);
}

function marketBitmapGridHtml(items, tab) {
  const filters = tab === "form" ? FORM_FILTERS : TX_FILTERS;
  const prefix = tab === "form" ? "form:" : "tx:";
  const cards = filters.map((f) => {
    const key = `${prefix}${f.key}`;
    const on = marketSpecial === key;
    const matches = items.filter((item) => {
      if (tab === "form") {
        const layout = bitmapForm(item.values);
        return layout && f.test(layout);
      }
      return f.test(item.values.length);
    });
    // Always the example block that reads as the name (or the canonical icon
    // when there is no distinct real block), never the listed bitmap: a single
    // listing can match several forms at once, which made the icons identical.
    const exampleHeight = BITMAP_EXAMPLES[f.key];
    const exampleValues = exampleHeight != null ? bitmapValuesCache.get(exampleHeight) : null;
    const icon = `<span class="bitmap-icon">${bitmapSvg(exampleValues || BITMAP_ICONS[f.key])}</span>`;
    return `<button type="button" class="special-card${on ? " on" : ""}" data-market-special="${key}">
      ${icon}
      <span class="special-name">${f.label}</span>
      <span class="special-count">${matches.length}</span>
      <span class="special-eg">${f.hint}</span>
    </button>`;
  }).join("");
  return `<div class="special-grid">${cards}</div>`;
}

function marketNumericGridHtml(items) {
  const cards = SPECIAL_FILTERS.map((f) => {
    const on = marketSpecial === f.key;
    const count = items.filter((item) => f.test(item.height)).length;
    return `<button type="button" class="special-card${on ? " on" : ""}" data-market-special="${f.key}">
      <span class="special-name">${f.label}</span>
      <span class="special-count">${count}</span>
      <span class="special-eg">${f.example || ""}</span>
    </button>`;
  }).join("");
  return `<div class="special-grid">${cards}</div>`;
}

function marketShapeGridHtml(items) {
  const groups = ["Density", "Topology", "Structure", "Symmetry"];
  return groups.map((group) => {
    const cards = SHAPE_FILTERS.filter((f) => f.group === group).map((f) => {
      const key = `shape:${f.key}`;
      const on = marketSpecial === key;
      const matches = shapeMatches(f, items);
      const sample = matches[0] ? shapeOf(matches[0].block.id) : null;
      const icon = shapeIcon(sample ? sample.grid : CANONICAL_SHAPES[f.key]);
      const example = matches.length === 0 ? `<span class="special-example">example</span>` : "";
      return `<button type="button" class="special-card shape-card${on ? " on" : ""}" data-market-special="${key}">
        <span class="shape-icon">${icon}</span>
        <span class="special-name">${f.label}</span>
        <span class="special-count">${matches.length}</span>
        <span class="special-eg">${f.hint}</span>
        ${example}
      </button>`;
    }).join("");
    return `<div class="special-group"><h4 class="special-group-title">${group}</h4><div class="special-grid">${cards}</div></div>`;
  }).join("");
}

function marketSpecialHtml() {
  if (marketKind === "bitmap") {
    const items = marketBitmapItems();
    const tab = marketSpecialTab === "form" ? "form" : "tx";
    const tabs = `
      <div class="special-tabs" role="tablist" aria-label="Special filters">
        <button type="button" class="chip${tab === "tx" ? " on" : ""}" data-market-special-tab="tx" role="tab" aria-selected="${tab === "tx" ? "true" : "false"}">Tx</button>
        <button type="button" class="chip${tab === "form" ? " on" : ""}" data-market-special-tab="form" role="tab" aria-selected="${tab === "form" ? "true" : "false"}">Form</button>
      </div>`;
    return `
      <h3 id="market-special-title">Special filters</h3>
      <p class="facts">${tab === "form" ? "Show only the listed bitmaps with a given layout." : "Show only the listed bitmaps with a given transaction count."}</p>
      ${tabs}
      ${marketBitmapGridHtml(items, tab)}
      <div class="inscribe-actions">
        <button type="button" class="chip" data-market-special="all">Clear</button>
      </div>
    `;
  }
  const items = marketSealItems();
  const showShapes = marketSpecialTab === "shapes";
  const tabs = `
    <div class="special-tabs" role="tablist" aria-label="Special filters">
      <button type="button" class="chip${marketSpecialTab === "numbers" ? " on" : ""}" data-market-special-tab="numbers" role="tab" aria-selected="${marketSpecialTab === "numbers" ? "true" : "false"}">Numbers</button>
      <button type="button" class="chip${marketSpecialTab === "shapes" ? " on" : ""}" data-market-special-tab="shapes" role="tab" aria-selected="${marketSpecialTab === "shapes" ? "true" : "false"}">Shapes</button>
      ${showShapes ? `<button type="button" class="chip special-info-toggle" id="market-special-info-toggle" aria-expanded="${marketSpecialInfoOpen ? "true" : "false"}" aria-label="About shapes">i</button>` : ""}
    </div>`;
  const info = showShapes ? `
    <div class="special-info" id="market-special-info"${marketSpecialInfoOpen ? "" : " hidden"}>
      <p><strong>Reading shapes</strong></p>
      <p>Each card is a way to read a seal's picture. The number is how many listed seals match.</p>
      <p>When no listed seal matches yet, the icon is an example of that shape.</p>
      <p>Shapes index seals by rarity: rarer shapes have fewer matches.</p>
      <p class="special-info-legend"><span class="special-info-dot real"></span> real seal <span class="special-info-dot example"></span> example</p>
    </div>` : "";
  const grid = showShapes ? marketShapeGridHtml(items) : marketNumericGridHtml(items);
  return `
    <h3 id="market-special-title">Special filters</h3>
    <p class="facts">${showShapes ? "Show only the listed seals whose picture has a given shape." : "Show only the listed seals whose block height matches a pattern."}</p>
    ${tabs}
    ${info}
    ${grid}
    <div class="inscribe-actions">
      <button type="button" class="chip" data-market-special="all">Clear</button>
    </div>
  `;
}

function renderMarketSpecial() {
  if (!marketSpecialBody) return;
  marketSpecialBody.innerHTML = marketSpecialHtml();
}

function openMarketSpecial() {
  marketSpecialInfoOpen = false;
  if (marketKind === "bitmap") {
    marketSpecialTab = marketSpecial.startsWith("form:") ? "form" : "tx";
    for (const listing of activeListings().filter((l) => listingKind(l) === "bitmap")) {
      scheduleBitmap(Number(listing.height));
    }
    for (const height of Object.values(BITMAP_EXAMPLES)) {
      if (height != null) scheduleBitmap(Number(height));
    }
  } else {
    marketSpecialTab = marketSpecial.startsWith("shape:") ? "shapes" : "numbers";
  }
  renderMarketSpecial();
  if (!marketSpecialDialog.open) marketSpecialDialog.showModal();
  document.querySelector("#market-special-close").focus();
}

function applyMarketSpecial(key) {
  marketSpecial = key;
  paintMarketSpecialButton();
  renderSale();
  marketSpecialDialog.close();
}

marketSpecialOpen?.addEventListener("click", openMarketSpecial);
document.querySelector("#market-special-close")?.addEventListener("click", () => marketSpecialDialog.close());
marketSpecialDialog?.addEventListener("click", (event) => { if (event.target === marketSpecialDialog) marketSpecialDialog.close(); });

marketSpecialBody?.addEventListener("click", (event) => {
  if (event.target.closest("#market-special-info-toggle")) {
    marketSpecialInfoOpen = !marketSpecialInfoOpen;
    const info = marketSpecialBody.querySelector("#market-special-info");
    const toggle = marketSpecialBody.querySelector("#market-special-info-toggle");
    if (info) info.hidden = !marketSpecialInfoOpen;
    if (toggle) toggle.setAttribute("aria-expanded", marketSpecialInfoOpen ? "true" : "false");
    return;
  }
  const tab = event.target.closest("[data-market-special-tab]");
  if (tab) {
    marketSpecialTab = tab.dataset.marketSpecialTab;
    renderMarketSpecial();
    return;
  }
  const card = event.target.closest("[data-market-special]");
  if (!card) return;
  applyMarketSpecial(card.dataset.marketSpecial);
});

// The menu is position: fixed and placed here, because html/body overflow-x:
// hidden clips absolute menus in Firefox (same as the Inscribed filter).
function placeMarketMenu() {
  const rect = marketRecentToggle.getBoundingClientRect();
  const margin = 8;
  const width = marketRecentMenu.offsetWidth;
  const maxLeft = window.innerWidth - width - margin;
  const left = Math.max(margin, Math.min(rect.left, maxLeft));
  marketRecentMenu.style.left = `${left}px`;
  marketRecentMenu.style.top = `${rect.bottom + 6}px`;
}

function setMarketMenu(open) {
  marketRecentMenu.hidden = !open;
  marketRecentToggle.setAttribute("aria-expanded", String(open));
  if (open) placeMarketMenu();
}

marketRecentToggle.addEventListener("click", () => {
  setMarketMenu(marketRecentMenu.hidden);
});

document.addEventListener("click", (event) => {
  if (!marketRecent.contains(event.target)) setMarketMenu(false);
});

marketRecentMenu.addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  marketFilter = button.dataset.filter;
  paintMarketMenu();
  setMarketMenu(false);
  renderSale();
});

let marketMenuRaf = 0;
function repositionMarketMenu() {
  if (marketRecentMenu.hidden) return;
  if (marketMenuRaf) return;
  marketMenuRaf = requestAnimationFrame(() => {
    marketMenuRaf = 0;
    placeMarketMenu();
  });
}

window.addEventListener("resize", repositionMarketMenu);
window.addEventListener("scroll", repositionMarketMenu, true);

// --- Wallet: connect an injected Bitcoin wallet (read-only) ---

function showWalletNote(message, bad) {
  walletNote.hidden = false;
  walletNote.className = bad ? "wallet-note bad" : "wallet-note";
  walletNote.textContent = message;
}

function clearWalletNote() {
  walletNote.hidden = true;
  walletNote.className = "wallet-note";
  walletNote.textContent = "";
}

function paintWallet(scroll = true) {
  setTestnetListVisible();
  clearWalletNote();
  if (!connected) {
    walletConnect.hidden = false;
    walletConnect.disabled = PUBLIC_SITE;
    walletConnect.textContent = PUBLIC_SITE ? "Connect (soon)" : "Connect wallet";
    walletConnect.classList.toggle("soon", PUBLIC_SITE);
    walletAddress.hidden = true;
    walletAddress.textContent = "";
    walletDisconnect.hidden = true;
    yourSection.hidden = true;
    if (walletDialog.open) walletDialog.close();
    yourBitmaps = new Map();
    return;
  }
  walletConnect.hidden = true;
  walletAddress.hidden = false;
  walletDisconnect.hidden = false;
  yourSection.hidden = false;
  renderWallet();
  loadYourBitmaps();
  if (scroll) openWalletDrawer();
}

function renderWalletMobile() {
  walletMenu.className = "wallet-menu mobile";
  walletMenu.innerHTML = `
    <button type="button" class="wallet-mobile-close" aria-label="Close">×</button>
    <p class="wallet-mobile-note">On a phone, wallets are apps, not browser extensions. Copy the link and open it in your wallet's built-in dapp browser to connect. TAP is desktop-only; on mobile use UniSat, Xverse, or OKX.</p>
    <button type="button" class="chip" id="wallet-copy-link">Copy link</button>
    <div class="wallet-mobile-list">
      ${allWallets().filter((w) => w.id !== "tap").map((w) => `
        <div class="wallet-mobile-item">
          <span class="wallet-logo" style="background:${w.color}">${w.mark || ""}<img src="${w.logo}" alt="" loading="lazy" onerror="this.remove()"></span>
          <span class="wallet-mobile-name">${w.name}</span>
        </div>
      `).join("")}
    </div>
  `;
  setWalletMenu(true);
}

function placeWalletMenu() {
  const rect = walletConnect.getBoundingClientRect();
  const margin = 8;
  const width = walletMenu.offsetWidth;
  const maxLeft = window.innerWidth - width - margin;
  const left = Math.max(margin, Math.min(rect.left, maxLeft));
  walletMenu.style.left = `${left}px`;
  walletMenu.style.top = `${rect.bottom + 6}px`;
}

function setWalletMenu(open) {
  walletMenu.hidden = !open;
  if (open) placeWalletMenu();
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Connection timed out")), ms)),
  ]);
}

async function doConnect(id) {
  walletConnect.disabled = true;
  walletConnect.textContent = "Connecting…";
  try {
    connected = await withTimeout(connectWallet(id), 60000);
    saveConnection(connected);
    paintWallet();
  } catch (error) {
    walletConnect.disabled = false;
    walletConnect.textContent = "Connect wallet";
    showWalletNote(`Could not connect: ${error.message}`, true);
  }
}

walletConnect.addEventListener("click", () => {
  if (PUBLIC_SITE) return;
  clearWalletNote();
  const wallets = availableWallets();
  if (!wallets.length) {
    if (isMobileDevice()) {
      if (!walletMenu.hidden) {
        setWalletMenu(false);
        return;
      }
      renderWalletMobile();
      return;
    }
    showWalletNote("No wallet detected. Install UniSat, Xverse, or OKX and reload.", true);
    return;
  }
  if (wallets.length === 1) {
    setWalletMenu(false);
    doConnect(wallets[0].id);
    return;
  }
  walletMenu.className = "wallet-menu";
  walletMenu.innerHTML = wallets.map((w) => `<button type="button" class="chip" data-wallet="${w.id}"><span class="wallet-logo" style="background:${w.color}">${w.mark || ""}<img src="${w.logo}" alt="" loading="lazy" onerror="this.remove()"></span>${w.name}</button>`).join("");
  setWalletMenu(true);
});

walletMenu.addEventListener("click", async (event) => {
  if (event.target.closest(".wallet-mobile-close")) {
    setWalletMenu(false);
    return;
  }
  const copy = event.target.closest("#wallet-copy-link");
  if (copy) {
    try {
      await navigator.clipboard.writeText(window.location.href);
    } catch {
      return;
    }
    const before = copy.textContent;
    copy.textContent = "Copied ✓";
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copy.textContent = before;
    }, 1500);
    return;
  }
  const button = event.target.closest("[data-wallet]");
  if (!button) return;
  setWalletMenu(false);
  doConnect(button.dataset.wallet);
});

document.addEventListener("click", (event) => {
  if (!walletEl.contains(event.target)) setWalletMenu(false);
});

walletDisconnect.addEventListener("click", async () => {
  const id = connected?.id;
  connected = null;
  clearConnection();
  if (id) await disconnectWallet(id);
  setWalletMenu(false);
  if (walletDialog.open) walletDialog.close();
  paintWallet();
});

walletAddress.addEventListener("click", () => {
  openWalletDrawer();
});

let walletMenuRaf = 0;
function repositionWalletMenu() {
  if (walletMenu.hidden) return;
  if (walletMenuRaf) return;
  walletMenuRaf = requestAnimationFrame(() => {
    walletMenuRaf = 0;
    placeWalletMenu();
  });
}

window.addEventListener("resize", repositionWalletMenu);
window.addEventListener("scroll", repositionWalletMenu, true);

// --- Wallet drawer: the connected wallet's seals and bitmaps, with List ---

function btcLabel(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  const text = (n / 1e8).toFixed(5).replace(/\.?0+$/, "");
  return `${text} BTC`;
}

// --- Sale helpers: satpoint, network, PSBT normalization ---

function networkOf(address) {
  return netParam() || (/^(tb|bcrt)/i.test(String(address || "")) ? "testnet3" : "mainnet");
}

// Parse "txid:vout:offset" (the satpoint stored in a listing) into the shape
// buildBuyPsbt expects. Signet has no public indexer, so the value is stored
// in the listing when the seller lists it manually.
function parseSatpoint(value, sats) {
  const m = /^([0-9a-f]{64}):(\d+):(\d+)$/i.exec(String(value || ""));
  if (!m) throw new Error("The listing has no valid satpoint.");
  return { txid: m[1], vout: Number(m[2]), offset: Number(m[3]), value: Number(sats) || 546 };
}

function fromHex(hex) {
  const clean = String(hex).replace(/^0x/, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function b64encode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// Wallets return the signed PSBT as base64 (Xverse) or hex (UniSat/OKX/TAP).
// Normalize to base64 so the buyer can parse it.
function toBase64Psbt(signed) {
  if (typeof signed !== "string") return signed;
  if (/^[0-9a-fA-F]+$/.test(signed) && signed.length % 2 === 0) return b64encode(fromHex(signed));
  return signed;
}

// The inscription's current outpoint (txid:vout:offset) and value. Mainnet goes
// through the server-side UniSat proxy (token hidden, same origin); testnets use
// the public UniSat testnet indexer, which allows cross-origin reads.
async function fetchSatpoint(id) {
  const url = isTestnetMode()
    ? `https://open-api-testnet.unisat.io/v1/indexer/inscription/info/${encodeURIComponent(id)}`
    : `/api/unisat/v1/indexer/inscription/info/${encodeURIComponent(id)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`satpoint ${response.status}`);
  const data = await response.json();
  if (data?.code !== 0 || !data?.data) throw new Error("The indexer is busy; wait a few seconds and retry.");
  const utxo = data.data.utxo;
  if (!utxo || utxo.isSpent) throw new Error("The inscription is spent or not found.");
  const offset = Number(utxo.inscriptions?.[0]?.offset || 0);
  return { txid: utxo.txid, vout: Number(utxo.vout), offset, value: Number(utxo.satoshi), address: utxo.address };
}

// The inscription's text, used by the testnet list form to learn the height and
// the kind from the text itself. Testnet only: the mainnet proxy does not expose
// the content path.
async function fetchInscriptionText(id) {
  const response = await fetch(`https://open-api-testnet.unisat.io/v1/indexer/inscription/content/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`content ${response.status}`);
  const text = (await response.text()).trim();
  if (!text) throw new Error("The inscription content was not found.");
  if (text.startsWith("{")) {
    let message = "The inscription content was not found.";
    try { message = JSON.parse(text)?.msg || message; } catch {}
    throw new Error(message);
  }
  return text;
}

// Outpoints that carry inscriptions: spending them would move the inscriptions,
// so they are never used as dummies or payment inputs.
async function inscribedOutpoints(address) {
  const url = isTestnetMode()
    ? `https://open-api-testnet.unisat.io/v1/indexer/address/${encodeURIComponent(address)}/inscription-utxo-data?cursor=0&size=100`
    : `/api/unisat/v1/indexer/address/${encodeURIComponent(address)}/inscription-utxo-data?cursor=0&size=100`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`inscribed utxos ${response.status}`);
  const data = await response.json();
  if (data?.code !== 0 || !data?.data) throw new Error("The indexer is busy; wait a few seconds and retry.");
  const set = new Set();
  for (const utxo of data.data.utxo || []) {
    if (utxo?.txid && utxo?.vout !== undefined) set.add(`${utxo.txid}:${utxo.vout}`);
  }
  return set;
}

function listingFor(kind, height) {
  return activeListings().find((entry) => listingKind(entry) === kind && Number(entry.height) === Number(height)) || null;
}

// Mainnet listings store the seller as `seller` (market.py); testnet listings
// (localStorage) store it as `address`. Accept both.
function sellerOf(listing) {
  return listing?.seller || listing?.address || "";
}

function openWalletDrawer() {
  if (!connected) return;
  if (!walletDialog.open) walletDialog.showModal();
}

function scrollWalletDrawerTop() {
  const body = walletDialog.querySelector(".wallet-drawer-body");
  if (body) body.scrollTop = 0;
}

function myActiveListings(addresses) {
  return activeListings().filter((listing) => addresses.has(sellerOf(listing)));
}

function assetPicture(kind, height) {
  if (kind === "seal") {
    const seal = sealByHeight(height);
    const block = seal ? storedBlock(seal) : null;
    return block ? glyphImage(block) : `<span class="wb-empty">no seal</span>`;
  }
  if (!bitmapSvgCache.has(height)) scheduleBitmap(height);
  return bitmapSvgCache.has(height)
    ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`)
    : bitmapGlyph(height);
}

function mempoolTxUrl(entry) {
  const base = entry.network === "testnet3" ? "https://mempool.space/testnet" : entry.network === "signet" ? "https://mempool.space/signet" : "https://mempool.space";
  return `${base}/tx/${encodeURIComponent(entry.txid || "")}`;
}

function saleEntry(listing) {
  const kind = listingKind(listing);
  const height = Number(listing.height);
  const picture = assetPicture(kind, height);
  const badge = listing.psbt ? "" : `<span class="pair-badge">Needs relist</span>`;
  const editAttr = kind === "seal" ? `data-list-seal="${height}"` : `data-list-bitmap="${height}"`;
  const editLabel = listing.psbt ? "Edit price" : "Relist";
  return `<article class="wallet-block" data-height="${height}">
    <div class="wb-head"><span class="wb-height">${height}.${kind}</span>${badge}</div>
    <div class="wb-pair">
      <div class="wb-col">
        <div class="wb-slot ${kind === "seal" ? "wb-seal" : "wb-bitmap"} held">${picture}<span class="wb-label">${height}.${kind}</span></div>
      </div>
      <div class="wb-col">
        <div class="wb-actions">
          <b>${btcLabel(listing.price)}</b>
          <button type="button" class="list-link" ${editAttr}>${editLabel}</button>
          <button type="button" class="list-link" data-cancel-listing="${kind}:${height}">Cancel</button>
        </div>
      </div>
    </div>
  </article>`;
}

function historyEntry(entry) {
  const kind = entry.kind === "bitmap" ? "bitmap" : "seal";
  const height = Number(entry.height);
  const picture = assetPicture(kind, height);
  const txUrl = mempoolTxUrl(entry);
  const date = entry.at ? new Date(Number(entry.at) * 1000).toLocaleString() : "";
  const inscription = entry.id
    ? `<a class="list-link" href="https://ordinals.com/inscription/${encodeURIComponent(entry.id)}" target="_blank" rel="noopener noreferrer">Inscription</a>`
    : "";
  return `<article class="wallet-block" data-height="${height}">
    <div class="wb-head"><span class="wb-height">${height}.${kind}</span><span class="pair-badge">Bought</span></div>
    <div class="wb-pair">
      <div class="wb-col">
        <div class="wb-slot ${kind === "seal" ? "wb-seal" : "wb-bitmap"} held">${picture}<span class="wb-label">${height}.${kind}</span></div>
      </div>
      <div class="wb-col">
        <div class="wb-actions">
          <b>${btcLabel(entry.price)}</b>
          <a class="list-link" href="${txUrl}" target="_blank" rel="noopener noreferrer">Tx</a>
          ${inscription}
        </div>
        <span class="wb-label">${escapeText(date)}</span>
      </div>
    </div>
  </article>`;
}

function markSold(listing, txid) {
  const kind = listingKind(listing);
  const height = Number(listing.height);
  const key = listingKey(kind, height);
  locallySold.add(key);
  const card = marketMade.querySelector(`[data-kind="${kind}"][data-height="${height}"]`);
  if (card) {
    card.classList.add("sold");
    const buyButton = card.querySelector("[data-buy]");
    if (buyButton) {
      buyButton.disabled = true;
      buyButton.textContent = "Sold";
    }
  }
  listing.status = "sold";
  listing.soldAt = Math.floor(Date.now() / 1000);
  listing.soldTxid = txid;
  selectedListings.delete(key);
  updateBatchButton();
}

async function cancelListing(kind, height, button) {
  if (!connected) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Signing…";
  yourStatus.className = "result";
  yourStatus.textContent = "Waiting for the wallet…";
  try {
    const addrs = await getAddresses(connected.id);
    const address = addrs?.ordinals?.address || connected.accounts[0] || "";
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signMessage(connected.id, address, cancelMessage(kind, height, timestamp));
    button.textContent = "Saving…";
    await postJson("/api/cancel", { kind, height, address, timestamp, signature });
    await reloadListings();
    renderWallet();
    yourStatus.className = "result";
    yourStatus.textContent = `Cancelled ${height}.${kind}.`;
  } catch (error) {
    yourStatus.className = "result bad";
    yourStatus.textContent = `Could not cancel: ${error.message}`;
    button.disabled = false;
    button.textContent = label;
  }
}

function updateYourFilters(allCount, pairs, bitmapOnly, sealOnly, saleCount, historyCount) {
  if (!yourFilters) return;
  const counts = { all: allCount, pairs, bitmaps: bitmapOnly, seals: sealOnly, sale: saleCount, history: historyCount };
  for (const button of yourFilters.querySelectorAll("[data-your-filter]")) {
    const kind = button.dataset.yourFilter;
    button.textContent = `${YOUR_FILTER_LABELS[kind] || kind} (${counts[kind] || 0})`;
    const on = kind === yourFilter;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

function yourPagerHtml(pages) {
  const prev = `<button type="button" class="chip" data-your-page="prev"${yourPage <= 1 ? " disabled" : ""}>Prev</button>`;
  const next = `<button type="button" class="chip" data-your-page="next"${yourPage >= pages ? " disabled" : ""}>Next</button>`;
  const count = `<span class="your-count">${yourPage} / ${pages}</span>`;
  return `${prev}${count}${next}`;
}

function marketBitmapFresh(height) {
  const entry = marketBitmaps.get(height);
  return Boolean(entry && Date.now() - entry.at < MARKET_BITMAP_TTL);
}

async function refreshMarketBitmaps(heights) {
  for (const height of heights) {
    if (Number.isInteger(height) && !marketBitmapFresh(height)) marketBitmapsQueue.add(height);
  }
  if (!marketBitmapsQueue.size) return marketBitmapsPromise;
  if (marketBitmapsLoading) return marketBitmapsPromise;
  marketBitmapsLoading = true;
  marketBitmapsPromise = (async () => {
    try {
      while (marketBitmapsQueue.size) {
        const wanted = [...marketBitmapsQueue].slice(0, 20);
        for (const height of wanted) marketBitmapsQueue.delete(height);
        const response = await fetch("/api/markets/bitmaps", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ heights: wanted }),
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) throw new Error(`markets ${response.status}`);
        const data = await response.json();
        for (const height of wanted) {
          marketBitmaps.set(height, {
            okx: data.okx?.[String(height)] || { listed: false },
            satflow: data.satflow?.[String(height)] || { listed: false },
            unisat: data.unisat?.[String(height)] || { listed: false },
            ow: data.ow?.[String(height)] || null,
            at: Date.now(),
          });
        }
        renderWallet();
      }
    } catch {
      for (const height of marketBitmapsQueue) {
        marketBitmaps.set(height, { okx: { listed: false }, satflow: { listed: false }, unisat: { listed: false }, ow: null, at: Date.now() });
      }
      marketBitmapsQueue.clear();
    } finally {
      marketBitmapsLoading = false;
    }
  })();
  return marketBitmapsPromise;
}

function bitmapActionHtml(height, addresses) {
  const bitmapListing = listingFor("bitmap", height);
  const markets = marketBitmaps.get(height);
  const isMine = (seller) => Boolean(seller && addresses.has(seller));
  if (yourBitmaps.has(height)) {
    const external = [];
    if (markets?.okx?.listed && markets.okx.price) external.push({ market: "OKX", price: markets.okx.price, href: `https://web3.okx.com/nft/asset/btc/${encodeURIComponent(markets.okx.id)}` });
    if (markets?.satflow?.listed && markets.satflow.price) external.push({ market: "Satflow", price: markets.satflow.price, href: `https://www.satflow.com/ordinal/${encodeURIComponent(markets.satflow.id)}` });
    if (markets?.unisat?.listed && markets.unisat.price) external.push({ market: "UniSat", price: markets.unisat.price, href: `https://unisat.io/inscription/${encodeURIComponent(markets.unisat.id)}` });
    if (markets?.ow?.price) external.push({ market: "Ordinals Wallet", price: markets.ow.price, href: `https://ordinalswallet.com/inscription/${encodeURIComponent(markets.ow.id)}` });
    external.sort((a, b) => a.price - b.price);
    const bestExternal = external[0];
    if (bitmapListing) {
      const listed = `<span class="listed-actions"><span class="list-link listed" title="Listed by you">${btcLabel(bitmapListing.price)}</span><button type="button" class="list-link" data-list-bitmap="${height}" title="Edit price">Edit</button></span>`;
      return bestExternal
        ? `<a class="list-link" href="${bestExternal.href}" target="_blank" rel="noopener" title="Your listing on ${bestExternal.market}">Listed by you · ${bestExternal.market}</a>${listed}`
        : listed;
    }
    const listButton = `<button type="button" class="list-link" data-list-bitmap="${height}">List</button>`;
    return bestExternal
      ? `<a class="list-link" href="${bestExternal.href}" target="_blank" rel="noopener" title="Your listing on ${bestExternal.market}">Listed by you · ${bestExternal.market}</a>${listButton}`
      : listButton;
  }
  const candidates = [];
  if (bitmapListing) candidates.push({ market: ".seal market", price: Number(bitmapListing.price), href: "/market.html", mine: isMine(sellerOf(bitmapListing)) });
  if (markets?.okx?.listed && markets.okx.price) candidates.push({ market: "OKX", price: markets.okx.price, href: `https://web3.okx.com/nft/asset/btc/${encodeURIComponent(markets.okx.id)}`, mine: isMine(markets.okx.seller) });
  if (markets?.satflow?.listed && markets.satflow.price) candidates.push({ market: "Satflow", price: markets.satflow.price, href: `https://www.satflow.com/ordinal/${encodeURIComponent(markets.satflow.id)}`, mine: false });
  if (markets?.unisat?.listed && markets.unisat.price) candidates.push({ market: "UniSat", price: markets.unisat.price, href: `https://unisat.io/inscription/${encodeURIComponent(markets.unisat.id)}`, mine: isMine(markets.unisat.seller) });
  if (markets?.ow?.price) candidates.push({ market: "Ordinals Wallet", price: markets.ow.price, href: `https://ordinalswallet.com/inscription/${encodeURIComponent(markets.ow.id)}`, mine: isMine(markets.ow.seller) });
  candidates.sort((a, b) => a.price - b.price);
  const best = candidates[0];
  const mine = candidates.some((item) => item.mine);
  if (best && !mine) {
    if (best.market === ".seal market" && bitmapListing?.psbt) {
      return `<button type="button" class="list-link listed" data-buy="bitmap:${height}" title="Buy on .seal market">Buy · ${btcLabel(best.price)}</button>`;
    }
    const external = best.market !== ".seal market";
    return `<a class="list-link listed" href="${best.href}"${external ? ' target="_blank" rel="noopener"' : ""} title="Buy on ${best.market}">Buy · ${btcLabel(best.price)}</a>`;
  }
  if (best && mine) {
    const external = best.market !== ".seal market";
    return `<a class="list-link" href="${best.href}"${external ? ' target="_blank" rel="noopener"' : ""} title="Your listing on ${best.market}">Listed by you · ${best.market}</a>`;
  }
  if (!markets) return `<span class="wb-label">Checking markets…</span>`;
  return `<span class="wb-label">Not for sale</span>`;
}

function sealActionHtml(height, addresses) {
  const seal = sealByHeight(height);
  const sealListing = listingFor("seal", height);
  const holdsSeal = Boolean(seal && addresses.has(seal.address));
  if (holdsSeal) {
    if (sealListing) {
      return `<span class="listed-actions"><span class="list-link listed" title="Listed by you">${btcLabel(sealListing.price)}</span><button type="button" class="list-link" data-list-seal="${height}" title="Edit price">Edit</button></span>`;
    }
    return `<button type="button" class="list-link" data-list-seal="${height}">List</button>`;
  }
  if (sealListing) {
    if (addresses.has(sellerOf(sealListing))) return `<a class="list-link" href="/market.html" title="Your listing">Listed by you</a>`;
    if (sealListing.psbt) return `<button type="button" class="list-link listed" data-buy="seal:${height}" title="Buy on .seal market">Buy · ${btcLabel(sealListing.price)}</button>`;
    return `<span class="wb-label">Not for sale</span>`;
  }
  return `<span class="wb-label">Not for sale</span>`;
}

function walletEntry(height, addresses) {
  const seal = sealByHeight(height);
  const holdsSeal = Boolean(seal && addresses.has(seal.address));
  const holdsBitmap = yourBitmaps.has(height);
  const bitmapAddress = yourBitmaps.get(height)?.address || "";
  const sameOwner = Boolean(holdsSeal && holdsBitmap && seal?.address && seal.address === bitmapAddress);

  let sealSlot;
  if (seal) {
    const block = storedBlock(seal);
    const glyph = block ? glyphImage(block) : "";
    const state = holdsSeal ? "held" : "elsewhere";
    const label = holdsSeal ? `${height}.seal` : "held elsewhere";
    sealSlot = `<div class="wb-slot wb-seal ${state}" data-seal-height="${height}" tabindex="0" role="button">${glyph}<span class="wb-label">${label}</span></div>`;
  } else {
    sealSlot = `<div class="wb-slot wb-seal none"><span class="wb-empty">no seal</span><span class="wb-label">not inscribed</span></div>`;
  }

  let bitmapSlot;
  if (!bitmapSvgCache.has(height)) scheduleBitmap(height);
  const bitmapPicture = bitmapSvgCache.has(height) ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`) : bitmapGlyph(height);
  if (holdsBitmap) {
    bitmapSlot = `<div class="wb-slot wb-bitmap held" data-bitmap-height="${height}" tabindex="0" role="button">${bitmapPicture}<span class="wb-label">${height}.bitmap</span></div>`;
  } else {
    bitmapSlot = `<div class="wb-slot wb-bitmap elsewhere">${bitmapPicture}<span class="wb-label">${height}.bitmap</span></div>`;
  }

  const pair = sameOwner
    ? `<button type="button" class="pair-badge pair-badge-btn" data-pair-info="${height}"><span class="pair-complete-icon" aria-hidden="true">i</span> Pair complete</button>`
    : "";

  const sealAction = sealActionHtml(height, addresses);
  const bitmapAction = bitmapActionHtml(height, addresses);

  return `<article class="wallet-block${sameOwner ? " pair" : ""}" data-height="${height}">
    <div class="wb-head"><span class="wb-height">Block ${Number(height).toLocaleString("en-US", { useGrouping: false })}</span>${pair}</div>
    <div class="wb-pair">
      <div class="wb-col">${sealSlot}${sealAction ? `<div class="wb-actions">${sealAction}</div>` : ""}</div>
      <div class="wb-col">${bitmapSlot}${bitmapAction ? `<div class="wb-actions">${bitmapAction}</div>` : ""}</div>
    </div>
  </article>`;
}

function renderWallet() {
  if (!connected) return;
  const addresses = new Set(connected.accounts);
  const myListings = myActiveListings(addresses);
  const myHistory = loadHistory().filter((entry) => addresses.has(entry.address) || addresses.has(entry.paymentAddress));
  const heights = new Set();
  for (const seal of seals) {
    if (addresses.has(seal.address)) heights.add(Number(seal.height));
  }
  for (const height of yourBitmaps.keys()) heights.add(height);
  const all = [...heights].sort((a, b) => a - b);
  const states = all.map((height) => {
    const seal = sealByHeight(height);
    const holdsSeal = Boolean(seal && addresses.has(seal.address));
    const holdsBitmap = yourBitmaps.has(height);
    const bitmapAddress = yourBitmaps.get(height)?.address || "";
    const pair = Boolean(holdsSeal && holdsBitmap && seal?.address && seal.address === bitmapAddress);
    return { height, holdsSeal, holdsBitmap, pair };
  });
  const pairs = states.filter((s) => s.pair).length;
  const bitmapOnly = states.filter((s) => s.holdsBitmap && !s.holdsSeal).length;
  const sealOnly = states.filter((s) => s.holdsSeal && !s.holdsBitmap).length;
  updateYourFilters(all.length, pairs, bitmapOnly, sealOnly, myListings.length, myHistory.length);
  const list = states.filter((s) => {
    if (yourFilter === "pairs") return s.pair;
    if (yourFilter === "bitmaps") return s.holdsBitmap && !s.holdsSeal;
    if (yourFilter === "seals") return s.holdsSeal && !s.holdsBitmap;
    return true;
  }).map((s) => s.height);
  const sealCount = states.filter((s) => s.holdsSeal).length;
  const bitmapCount = yourBitmaps.size;
  const who = `${connected.name} · ${shortAddress(connected.accounts[0] || "")}`;
  const parts = [];
  if (sealCount) parts.push(`${sealCount} ${sealCount === 1 ? "seal" : "seals"}`);
  if (bitmapCount) parts.push(`${bitmapCount} ${bitmapCount === 1 ? "bitmap" : "bitmaps"}`);
  const held = parts.length ? parts.join(" · ") : "nothing yet";
  walletAddress.textContent = `${who} · ${held}`;
  yourCopy.innerHTML = `<span class="connected">Connected</span> ${escapeText(who)} — ${held}.`;
  if (yourFilter === "sale") {
    if (!myListings.length) {
      yourStatus.className = "result";
      yourStatus.textContent = "No listings for this wallet.";
      yourWallet.innerHTML = "";
      yourPages.hidden = true;
      yourPages.innerHTML = "";
      return;
    }
    myListings.sort((a, b) => {
      const ka = listingKind(a) === "bitmap" ? 1 : 0;
      const kb = listingKind(b) === "bitmap" ? 1 : 0;
      return ka - kb || Number(a.height) - Number(b.height);
    });
    yourStatus.className = "result";
    yourStatus.textContent = `${myListings.length} listing${myListings.length === 1 ? "" : "s"} for sale.`;
    yourWallet.innerHTML = myListings.map(saleEntry).join("");
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  if (yourFilter === "history") {
    if (!myHistory.length) {
      yourStatus.className = "result";
      yourStatus.textContent = "No purchases for this wallet.";
      yourWallet.innerHTML = "";
      yourPages.hidden = true;
      yourPages.innerHTML = "";
      return;
    }
    yourStatus.className = "result";
    yourStatus.textContent = `${myHistory.length} purchase${myHistory.length === 1 ? "" : "s"}.`;
    yourWallet.innerHTML = myHistory.map(historyEntry).join("");
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  if (!all.length) {
    yourStatus.className = "result";
    yourStatus.textContent = yourBitmapsError ? `Could not read your bitmaps: ${yourBitmapsError}` : yourBitmapsLoading ? "Reading your bitmaps…" : "No seals or bitmaps in this wallet yet.";
    yourWallet.innerHTML = "";
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  if (!list.length) {
    yourStatus.className = "result";
    yourStatus.textContent = yourFilter === "pairs" ? "No complete pairs in this wallet." : yourFilter === "bitmaps" ? "No bitmaps without a seal." : yourFilter === "seals" ? "No seals without a bitmap." : "Nothing here.";
    yourWallet.innerHTML = "";
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  yourStatus.className = "result";
  yourStatus.textContent = yourBitmapsError ? `Could not read your bitmaps: ${yourBitmapsError}` : yourBitmapsLoading ? "Reading the rest of your bitmaps…" : "";
  const pages = Math.max(1, Math.ceil(list.length / YOUR_PAGE_SIZE));
  yourPage = Math.min(Math.max(yourPage, 1), pages);
  const start = (yourPage - 1) * YOUR_PAGE_SIZE;
  const shown = list.slice(start, start + YOUR_PAGE_SIZE);
  const stale = shown.filter((height) => !marketBitmapFresh(height));
  if (stale.length) refreshMarketBitmaps(stale);
  yourWallet.innerHTML = shown.map((height) => walletEntry(height, addresses)).join("");
  if (pages > 1) {
    yourPages.hidden = false;
    yourPages.innerHTML = yourPagerHtml(pages);
  } else {
    yourPages.hidden = true;
    yourPages.innerHTML = "";
  }
}

// Bitmap loading (same as the home page): the wallet's first N.bitmap inscriptions.
async function bitmapCandidates(address) {
  const u = window.unisat;
  if (connected?.id !== "unisat" || typeof u?.getInscriptions !== "function") return null;
  const ids = [];
  const seen = new Set();
  let covered = false;
  const PAGE = 100;
  for (let cursor = 0; cursor < 10000; cursor += PAGE) {
    let res;
    try { res = await u.getInscriptions(cursor, PAGE); } catch { break; }
    const list = res?.list || [];
    const fresh = list.filter((item) => item?.inscriptionId && !seen.has(item.inscriptionId));
    for (const item of fresh) seen.add(item.inscriptionId);
    for (const item of fresh) {
      if (item?.address && String(item.address).toLowerCase() === address.toLowerCase()) covered = true;
      const type = String(item?.contentType || "");
      const length = Number(item?.contentLength || 0);
      if ((!type || type.startsWith("text/plain")) && length <= 16 && /^[0-9a-f]{64}i\d+$/.test(String(item?.inscriptionId || ""))) {
        ids.push(String(item.inscriptionId));
      }
    }
    if (list.length < PAGE || !fresh.length) break;
  }
  return covered ? ids : null;
}

async function ownedBitmaps(address) {
  const ids = await bitmapCandidates(address);
  if (ids) {
    try {
      const response = await fetch("/api/bitmaps/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, ids }),
        signal: AbortSignal.timeout(60000),
      });
      if (response.ok) {
        const data = await response.json();
        if (data.status === "ready") return Array.isArray(data.bitmaps) ? data.bitmaps : [];
      }
    } catch {
      // Fall through to the server-side scan.
    }
  }
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const response = await fetch(`/api/bitmaps?address=${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`bitmaps ${response.status}`);
    const data = await response.json();
    if (data.status === "ready") return Array.isArray(data.bitmaps) ? data.bitmaps : [];
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
  throw new Error("bitmaps timeout");
}

async function loadYourBitmaps() {
  if (!connected) return;
  const addresses = (connected.accounts || []).filter(Boolean);
  if (!addresses.length || yourBitmapsLoading) return;
  yourBitmapsLoading = true;
  yourBitmapsError = "";
  renderWallet();
  const found = new Map();
  try {
    for (const address of addresses) {
      for (const bitmap of await ownedBitmaps(address)) {
        found.set(bitmap.height, { id: bitmap.id, number: bitmap.number, confirmed: bitmap.confirmed, address });
      }
      yourBitmaps = found;
      renderWallet();
    }
  } catch (error) {
    yourBitmapsError = String(error?.message || error);
  }
  yourBitmaps = found;
  yourBitmapsLoading = false;
  for (const height of found.keys()) scheduleBitmap(height);
  renderWallet();
}

async function reloadListings() {
  const map = await loadListingsForMarket();
  listings = [...map.values()];
  renderSale();
  if (connected) renderWallet();
}

// --- Info dialog: the seal or bitmap of a block, with owner and action ---

const infoDialog = document.querySelector("#info-dialog");
const infoDialogBody = document.querySelector("#info-dialog-body");

function openInfoDialog(kind, height) {
  height = Number(height);
  const addresses = new Set(connected?.accounts || []);
  let html;
  if (kind === "seal") {
    const seal = sealByHeight(height);
    if (!seal) return;
    const block = storedBlock(seal);
    const picture = block ? glyphImage(block) : "";
    const inscription = seal.id ? `<p class="mono"><a href="https://ordinals.com/inscription/${encodeURIComponent(seal.id)}" target="_blank" rel="noopener noreferrer">${escapeText(seal.id)}</a></p>` : "";
    const owner = seal.address ? `<p class="mono"><a href="https://mempool.space/address/${encodeURIComponent(seal.address)}" target="_blank" rel="noopener noreferrer">${escapeText(seal.address)}</a></p>` : "";
    html = `
      <div class="seal-dialog-top">
        ${picture}
        <div>
          <h3 id="info-dialog-title">${height}.seal</h3>
          <p class="facts">${rings(height)} circles${block ? ` · ${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx` : ""}</p>
          <div class="wb-actions">${sealActionHtml(height, addresses)}</div>
        </div>
      </div>
      <h4>Owner</h4>${owner || `<p class="mono muted">The holder is not in the list.</p>`}
      <h4>Inscription</h4>${inscription || `<p class="mono muted">The inscription id could not be read.</p>`}
    `;
  } else {
    const bitmap = yourBitmaps.get(height);
    const picture = bitmapSvgCache.has(height) ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`) : bitmapGlyph(height);
    const inscription = bitmap?.id ? `<p class="mono"><a href="https://ordinals.com/inscription/${encodeURIComponent(bitmap.id)}" target="_blank" rel="noopener noreferrer">${escapeText(bitmap.id)}</a></p>` : "";
    const owner = bitmap?.address ? `<p class="mono"><a href="https://mempool.space/address/${encodeURIComponent(bitmap.address)}" target="_blank" rel="noopener noreferrer">${escapeText(bitmap.address)}</a></p>` : "";
    html = `
      <div class="seal-dialog-top">
        ${picture}
        <div>
          <h3 id="info-dialog-title">${height}.bitmap</h3>
          <p class="facts">block ${Number(height).toLocaleString("en-US", { useGrouping: false })}</p>
          <div class="wb-actions">${bitmapActionHtml(height, addresses)}</div>
        </div>
      </div>
      ${owner ? `<h4>Owner</h4>${owner}` : ""}
      ${inscription ? `<h4>Inscription</h4>${inscription}` : ""}
    `;
  }
  infoDialogBody.innerHTML = html;
  if (!infoDialog.open) infoDialog.showModal();
  document.querySelector("#info-dialog-close").focus();
}

infoDialog.addEventListener("click", (event) => {
  if (event.target === infoDialog) infoDialog.close();
});
document.querySelector("#info-dialog-close").addEventListener("click", () => infoDialog.close());
infoDialogBody.addEventListener("click", (event) => {
  const buyButton = event.target.closest("[data-buy]");
  if (!buyButton) return;
  const [kind, h] = buyButton.dataset.buy.split(":");
  infoDialog.close();
  openBuyDialog(kind, Number(h));
});

// --- Buy dialog: complete the seller's PSBT and broadcast one transaction ---

const buyDialog = document.querySelector("#buy-dialog");
const buyDialogBody = document.querySelector("#buy-dialog-body");
let buyDialogKind = "seal";
let buyDialogHeight = null;
let buyDialogBatch = null;

async function marketFeeRate() {
  try {
    const data = await mempoolGet("/v1/fees/recommended", false);
    return Math.max(1, Number(data.halfHourFee) || Number(data.fastestFee) || 10);
  } catch {
    return 10;
  }
}

function openBuyDialog(kind, height) {
  const listing = listingFor(kind, height);
  if (!listing || !listing.psbt) return;
  buyDialogBatch = null;
  buyDialogKind = kind;
  buyDialogHeight = Number(height);
  const seal = kind === "seal" ? sealByHeight(height) : null;
  const picture = kind === "seal" && seal
    ? (storedBlock(seal) ? glyphImage(storedBlock(seal)) : "")
    : (bitmapSvgCache.has(height) ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`) : bitmapGlyph(height));
  buyDialogBody.innerHTML = `
    <div class="seal-dialog-top">
      ${picture}
      <div>
        <h3 id="buy-dialog-title">${height}.${kind}</h3>
        <p class="facts">Price ${btcLabel(listing.price)}</p>
        <p class="mono muted">Seller ${escapeText(shortAddress(sellerOf(listing)))}</p>
      </div>
    </div>
    <p class="facts">The buyer pays the price and receives the same inscription, in one transaction. The seller's signature is already in the listing; your wallet signs the rest.</p>
    <p class="result" id="buy-status" role="status"></p>
    <div class="inscribe-actions">
      <button type="button" class="inscribe inscribe-primary" id="buy-confirm">Buy for ${btcLabel(listing.price)}</button>
      <button type="button" class="chip" id="buy-cancel">Cancel</button>
    </div>
  `;
  if (!buyDialog.open) buyDialog.showModal();
  document.querySelector("#buy-dialog-close").focus();
}

async function prepareBuyerCoins({ buyerAddress, buyerPubkey, network, feeRate, setStatus }) {
  const mod = await import("./inscribe.js?v=14");
  const signet = network === "signet";
  // Signet has no public indexer for inscribed outpoints: the wallet must be
  // clean. On testnet3/mainnet, exclude the UTXOs that carry inscriptions.
  const dirty = signet ? new Set() : await inscribedOutpoints(buyerAddress);
  const readClean = async () => {
    const list = await mod.fetchUtxos(buyerAddress, network, { includeUnconfirmed: true });
    return list.filter((utxo) => !dirty.has(`${utxo.txid}:${utxo.vout}`));
  };
  let clean = await readClean();
  if (clean.length < 3) {
    const funding = [...clean].sort((a, b) => b.value - a.value)[0];
    if (!funding) throw new Error("No coins in the payment address.");
    setStatus("result", "Preparing coins (split)…");
    const splitPsbt = await buildSplitPsbt({ utxo: funding, address: buyerAddress, pubkey: buyerPubkey, count: 2, feeRate, network });
    const splitSigned = await signPsbt(connected.id, splitPsbt, { address: buyerAddress, indices: [0], network });
    const split = await finalizePsbt({ signedPsbt: toBase64Psbt(splitSigned), network });
    setStatus("result", "Broadcasting the split…");
    await mod.broadcast(split.hex, network);
    setStatus("result", "Waiting for the split…");
    for (let attempt = 0; attempt < 20 && clean.length < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      clean = await readClean();
    }
    if (clean.length < 3) throw new Error("The split transaction is not visible yet; wait a moment and retry the buy.");
  }
  const sorted = [...clean].sort((a, b) => a.value - b.value);
  return { mod, dummyUtxos: sorted.slice(0, 2), paymentUtxos: sorted.slice(2) };
}

async function doBuy(kind, height, button) {
  const listing = listingFor(kind, height);
  if (!listing || !listing.psbt) return;
  const status = buyDialogBody.querySelector("#buy-status");
  const setStatus = (cls, text) => { if (status) { status.className = cls; status.textContent = text; } };
  if (!connected) { setStatus("result bad", "Connect a wallet first."); return; }
  button.disabled = true;
  const label = button.textContent;
  button.textContent = "Preparing…";
  try {
    const addrs = await getAddresses(connected.id);
    const buyerAddress = addrs.payment.address;
    const buyerPubkey = addrs.payment.pubkey || "";
    const buyerTokenReceiveAddress = addrs.ordinals.address;
    const network = networkOf(buyerAddress);
    const signet = network === "signet";
    const satpoint = signet ? parseSatpoint(listing.satpoint, listing.value) : await fetchSatpoint(listing.id);
    if (!signet && `${satpoint.txid}:${satpoint.vout}:${satpoint.offset}` !== listing.satpoint) {
      throw new Error("The listing is stale: the inscription moved. Ask the seller to relist.");
    }
    const feeRate = await marketFeeRate();
    const { mod, dummyUtxos, paymentUtxos } = await prepareBuyerCoins({ buyerAddress, buyerPubkey, network, feeRate, setStatus });
    setStatus("result", "Building the purchase…");
    const sellerTapInternalKey = await sellPsbtTapInternalKey(listing.psbt);
    const buyPsbt = await buildBuyPsbt({
      inscription: satpoint,
      sellerAddress: sellerOf(listing),
      sellerTapInternalKey,
      price: Number(listing.price),
      buyerAddress,
      buyerPubkey,
      buyerTokenReceiveAddress,
      dummyUtxos,
      paymentUtxos,
      feeRate,
      network,
    });
    setStatus("result", "Sign in your wallet…");
    const indices = Array.from({ length: 3 + paymentUtxos.length }, (_, i) => i).filter((i) => i !== 2);
    const signed = await signPsbt(connected.id, buyPsbt, { address: buyerAddress, indices, network });
    setStatus("result", "Finalizing…");
    const { hex, txid } = await finalizeBuyPsbt({ signedBuyPsbt: toBase64Psbt(signed), sellPsbt: listing.psbt, network });
    setStatus("result", "Broadcasting…");
    await mod.broadcast(hex, network);
    if (isTestnetMode()) await postListing("/api/cancel", { kind, height });
    else { try { await postJson("/api/refresh", {}); } catch {} }
    addHistory([{
      kind,
      height: Number(height),
      id: listing.id || "",
      price: Number(listing.price),
      seller: sellerOf(listing),
      address: buyerTokenReceiveAddress,
      paymentAddress: buyerAddress,
      txid,
      network,
      at: Math.floor(Date.now() / 1000),
    }]);
    markSold(listing, txid);
    setStatus("result", `Bought ${height}.${kind}. Tx ${txid}`);
    button.textContent = "Bought";
    setTimeout(() => { reloadListings(); }, 1800);
  } catch (error) {
    setStatus("result bad", `Could not buy: ${error.message}`);
    button.disabled = false;
    button.textContent = label;
  }
}

function openBatchBuyDialog(listings) {
  buyDialogBatch = listings;
  buyDialogKind = "batch";
  buyDialogHeight = null;
  const total = listings.reduce((sum, listing) => sum + Number(listing.price), 0);
  const rows = listings.map((listing) => `
    <li>${listing.height}.${listingKind(listing)} · ${btcLabel(listing.price)} · seller ${escapeText(shortAddress(sellerOf(listing)))}</li>
  `).join("");
  buyDialogBody.innerHTML = `
    <div class="seal-dialog-top">
      <div>
        <h3 id="buy-dialog-title">Buy ${listings.length} inscription${listings.length === 1 ? "" : "s"}</h3>
        <p class="facts">Total ${btcLabel(total)}</p>
      </div>
    </div>
    <ul class="facts">${rows}</ul>
    <p class="facts">One transaction pays every seller and sends all inscriptions to your ordinals address. Each seller's signature is already in the listing; your wallet signs the rest.</p>
    <p class="result" id="buy-status" role="status"></p>
    <div class="inscribe-actions">
      <button type="button" class="inscribe inscribe-primary" id="buy-confirm">Buy ${listings.length} for ${btcLabel(total)}</button>
      <button type="button" class="chip" id="buy-cancel">Cancel</button>
    </div>
  `;
  if (!buyDialog.open) buyDialog.showModal();
  document.querySelector("#buy-dialog-close").focus();
}

async function doBatchBuy(button) {
  const listings = buyDialogBatch;
  if (!listings || !listings.length) return;
  const status = buyDialogBody.querySelector("#buy-status");
  const setStatus = (cls, text) => { if (status) { status.className = cls; status.textContent = text; } };
  if (!connected) { setStatus("result bad", "Connect a wallet first."); return; }
  button.disabled = true;
  const label = button.textContent;
  button.textContent = "Preparing…";
  try {
    const addrs = await getAddresses(connected.id);
    const buyerAddress = addrs.payment.address;
    const buyerPubkey = addrs.payment.pubkey || "";
    const buyerTokenReceiveAddress = addrs.ordinals.address;
    const network = networkOf(buyerAddress);
    const signet = network === "signet";
    const items = [];
    for (const listing of listings) {
      const satpoint = signet ? parseSatpoint(listing.satpoint, listing.value) : await fetchSatpoint(listing.id);
      if (!signet && `${satpoint.txid}:${satpoint.vout}:${satpoint.offset}` !== listing.satpoint) {
        throw new Error(`The listing ${listing.height}.${listingKind(listing)} is stale: the inscription moved. Ask the seller to relist.`);
      }
      items.push({
        sellPsbt: listing.psbt,
        satpoint: `${satpoint.txid}:${satpoint.vout}:${satpoint.offset}`,
        price: Number(listing.price),
      });
    }
    const feeRate = await marketFeeRate();
    const { mod, dummyUtxos, paymentUtxos } = await prepareBuyerCoins({ buyerAddress, buyerPubkey, network, feeRate, setStatus });
    setStatus("result", "Building the purchase…");
    const batchPsbt = await buildBatchBuyPsbt({
      listings: items,
      buyerAddress,
      buyerPubkey,
      buyerTokenReceiveAddress,
      dummyUtxos,
      paymentUtxos,
      feeRate,
      network,
    });
    setStatus("result", "Sign in your wallet…");
    const n = items.length;
    const indices = [0, 1, ...Array.from({ length: paymentUtxos.length }, (_, i) => n + 2 + i)];
    const signed = await signPsbt(connected.id, batchPsbt, { address: buyerAddress, indices, network });
    setStatus("result", "Finalizing…");
    const { hex, txid } = await finalizeBatchBuyPsbt({
      signedBuyPsbt: toBase64Psbt(signed),
      sellPsbts: items.map((item) => item.sellPsbt),
      network,
    });
    setStatus("result", "Broadcasting…");
    await mod.broadcast(hex, network);
    if (isTestnetMode()) {
      for (const listing of listings) await postListing("/api/cancel", { kind: listingKind(listing), height: listing.height });
    } else {
      try { await postJson("/api/refresh", {}); } catch {}
    }
    addHistory(listings.map((listing) => ({
      kind: listingKind(listing),
      height: Number(listing.height),
      id: listing.id || "",
      price: Number(listing.price),
      seller: sellerOf(listing),
      address: buyerTokenReceiveAddress,
      paymentAddress: buyerAddress,
      txid,
      network,
      at: Math.floor(Date.now() / 1000),
    })));
    for (const listing of listings) markSold(listing, txid);
    setStatus("result", `Bought ${n} inscription${n === 1 ? "" : "s"}. Tx ${txid}`);
    button.textContent = "Bought";
    selectedListings.clear();
    updateBatchButton();
    setTimeout(() => { reloadListings(); }, 1800);
  } catch (error) {
    setStatus("result bad", `Could not buy: ${error.message}`);
    button.disabled = false;
    button.textContent = label;
  }
}

buyDialog.addEventListener("click", (event) => {
  if (event.target === buyDialog) buyDialog.close();
});
buyDialog.addEventListener("close", () => { buyDialogBatch = null; });
document.querySelector("#buy-dialog-close").addEventListener("click", () => buyDialog.close());
buyDialogBody.addEventListener("click", (event) => {
  if (event.target.closest("#buy-cancel")) { buyDialog.close(); return; }
  const confirm = event.target.closest("#buy-confirm");
  if (!confirm) return;
  if (buyDialogBatch) doBatchBuy(confirm);
  else doBuy(buyDialogKind, buyDialogHeight, confirm);
});

// --- List dialog: list a seal or a bitmap for sale (same as the home page) ---

const listDialog = document.querySelector("#list-dialog");
const listDialogBody = document.querySelector("#list-dialog-body");
let listDialogHeight = null;
let listDialogKind = "seal";

function btcInputValue(price) {
  const n = Number(price);
  if (!Number.isFinite(n) || n <= 0) return "";
  return (n / 1e8).toFixed(5).replace(/\.?0+$/, "");
}

function listDialogHtml(kind, height, listing) {
  const btc = "";
  const needsRelist = Boolean(listing && !listing.psbt);
  const action = listing ? (needsRelist ? "Relist" : "Update price") : "List for sale";
  const cancel = listing ? `<button type="button" class="chip" id="list-cancel">Cancel listing</button>` : "";
  let top;
  if (kind === "bitmap") {
    const bitmap = yourBitmaps.get(height);
    const picture = bitmapSvgCache.has(height) ? dataImage(bitmapSvgCache.get(height), `${height}.bitmap.svg`) : bitmapGlyph(height);
    top = `
      <div class="seal-dialog-top">
        ${picture}
        <div>
          <h3 id="list-dialog-title">${height}.bitmap</h3>
          <p class="facts">${bitmap?.number ? `Inscription ${Number(bitmap.number).toLocaleString("en-US", { useGrouping: false })} · ` : ""}block ${Number(height).toLocaleString("en-US", { useGrouping: false })}</p>
        </div>
      </div>`;
  } else {
    const seal = sealByHeight(height);
    const block = seal ? storedBlock(seal) : null;
    top = `
      <div class="seal-dialog-top">
        ${block ? glyphImage(block) : ""}
        <div>
          <h3 id="list-dialog-title">${Number(height).toLocaleString("en-US", { useGrouping: false })}.seal</h3>
          <p class="facts">${rings(Number(height))} circles</p>
        </div>
      </div>`;
  }
  return `
    ${top}
    <form id="list-form" class="list-form">
      <label class="sr" for="list-price">Price in BTC</label>
      <div class="price-row">
        <input id="list-price" name="price" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="price in BTC" value="${btc}">
        <span class="usd" id="list-usd"></span>
      </div>
      <p class="result" id="list-note" role="status"></p>
      <button type="submit" class="inscribe">${action}</button>
      ${cancel}
    </form>
  `;
}

function openListDialog(kind, height) {
  height = Number(height);
  if (kind === "bitmap") {
    if (!yourBitmaps.has(height)) return;
  } else {
    kind = "seal";
    if (!sealByHeight(height)) return;
  }
  listDialogKind = kind;
  listDialogHeight = height;
  listDialogBody.innerHTML = listDialogHtml(kind, height, listingFor(kind, height));
  if (!listDialog.open) listDialog.showModal();
  document.querySelector("#list-dialog-close").focus();
  updateListUsd();
}

function updateListUsd() {
  const slot = listDialogBody.querySelector("#list-usd");
  if (!slot) return;
  const btc = Number(listDialogBody.querySelector("#list-price")?.value);
  slot.textContent = btc > 0 && btcPrice ? `≈ $${(btc * btcPrice).toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 2 })}` : "";
  validateListPrice();
}

function validateListPrice() {
  const submit = listDialogBody.querySelector('#list-form button[type="submit"]');
  if (!submit) return;
  const listing = listingFor(listDialogKind, listDialogHeight);
  const btc = Number(listDialogBody.querySelector("#list-price")?.value);
  const price = Math.round(btc * 1e8);
  const needsRelist = Boolean(listing && !listing.psbt);
  const valid = Number.isFinite(btc) && btc > 0 && price >= 1000 && price % 1000 === 0 && (!listing || needsRelist || price !== Number(listing.price));
  submit.disabled = !valid;
  const note = listDialogBody.querySelector("#list-note");
  const hint = "Same price as the current listing. Change the price to update.";
  if (note && !note.textContent.startsWith("Could not")) {
    if (Number.isInteger(price) && listing && listing.psbt && price === Number(listing.price)) {
      note.className = "result";
      note.textContent = hint;
    } else if (note.textContent === hint) {
      note.textContent = "";
    }
  }
}

function repaintListDialog(message, bad) {
  const kind = listDialogKind;
  const height = listDialogHeight;
  const exists = kind === "bitmap" ? yourBitmaps.has(height) : Boolean(sealByHeight(height));
  if (exists) {
    listDialogBody.innerHTML = listDialogHtml(kind, height, listingFor(kind, height));
    const priceInput = listDialogBody.querySelector("#list-price");
    if (priceInput && listingFor(kind, height)) priceInput.value = "";
    updateListUsd();
  }
  const note = listDialogBody.querySelector("#list-note");
  if (note && message) {
    note.className = bad ? "result bad" : "result";
    note.textContent = message;
  }
}

function setListBusy(active, label) {
  for (const button of listDialogBody.querySelectorAll("#list-form button")) {
    button.disabled = true;
    if (!button.dataset.label) button.dataset.label = button.textContent;
  }
  if (active) active.textContent = label;
}

function setListIdle() {
  for (const button of listDialogBody.querySelectorAll("#list-form button")) {
    button.disabled = false;
    if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
  }
  updateListUsd();
}

// Build, sign and store a sale for one inscription. Shared by the list dialog
// and the testnet "list by inscription id" form.
async function listInscription({ kind, height, inscriptionId, price, address: fallbackAddress, onBusy, satpoint: givenSatpoint = null }) {
  const timestamp = Math.floor(Date.now() / 1000);
  const addrs = await getAddresses(connected.id);
  // The inscription lives on the ordinals (Taproot) address, which on Xverse is
  // not the first account. Use it for the signed message and the sale.
  const address = addrs?.ordinals?.address || fallbackAddress || connected.accounts[0] || "";
  if (!address) throw new Error("The wallet returned no ordinals address.");
  onBusy?.("Signing…");
  // On a testnet the listing is client-side (localStorage) and the message
  // signature is not verified; skip one wallet approval and go straight to
  // the sale PSBT.
  const signature = isTestnetMode() ? "" : await signMessage(connected.id, address, listMessage(kind, height, price, timestamp));
  onBusy?.("Building the sale…");
  const satpoint = givenSatpoint || await fetchSatpoint(inscriptionId);
  if (!givenSatpoint && satpoint.address && satpoint.address !== address) throw new Error("The inscription is not held at this address.");
  const sellerPubkey = addrs?.ordinals?.pubkey || "";
  const network = networkOf(address);
  const sellPsbt = await buildSellPsbt({ inscription: satpoint, sellerAddress: address, sellerPubkey, price, network });
  onBusy?.("Signing the sale…");
  const signed = await signPsbt(connected.id, sellPsbt, { address, indices: [0], sighashTypes: [0x83], network });
  onBusy?.("Saving…");
  const payload = { kind, height, price, address, seller: address, timestamp, signature, psbt: toBase64Psbt(signed), satpoint: `${satpoint.txid}:${satpoint.vout}:${satpoint.offset}`, id: inscriptionId };
  if (satpoint.value) payload.value = Number(satpoint.value);
  await postListing("/api/list", payload);
  await reloadListings();
  return payload;
}

listDialogBody.addEventListener("input", (event) => {
  if (event.target.id !== "list-price") return;
  updateListUsd();
});

listDialog.addEventListener("close", () => {
  listDialogHeight = null;
  listDialogKind = "seal";
});
listDialog.addEventListener("click", (event) => {
  if (event.target === listDialog) listDialog.close();
});
document.querySelector("#list-dialog-close").addEventListener("click", () => listDialog.close());

listDialogBody.addEventListener("submit", async (event) => {
  if (!event.target.matches("#list-form")) return;
  event.preventDefault();
  const note = listDialogBody.querySelector("#list-note");
  const btc = Number(listDialogBody.querySelector("#list-price").value);
  const price = Math.round(btc * 1e8);
  if (!Number.isFinite(btc) || btc <= 0 || price < 1000 || price % 1000 !== 0) {
    note.className = "result bad";
    note.textContent = "Price must be in BTC, at least 0.00001, with at most 5 decimals.";
    return;
  }
  if (!connected) {
    note.className = "result bad";
    note.textContent = "Connect a wallet first.";
    return;
  }
  const height = listDialogHeight;
  const kind = listDialogKind;
  const address = connected.accounts[0] || "";
  const button = event.target.querySelector('button[type="submit"]');
  note.className = "result";
  note.textContent = "Waiting for the wallet…";
  setListBusy(button, "Signing…");
  try {
    const inscriptionId = kind === "bitmap" ? yourBitmaps.get(height)?.id : sealByHeight(height)?.id;
    if (!inscriptionId) throw new Error("The inscription id is missing.");
    await listInscription({ kind, height, inscriptionId, price, address, onBusy: (label) => setListBusy(button, label) });
    repaintListDialog(`Listed ${height}.${kind} for ${btcLabel(price)}.`);
  } catch (error) {
    setListIdle();
    note.className = "result bad";
    note.textContent = `Could not list: ${error.message}`;
  }
});

listDialogBody.addEventListener("click", async (event) => {
  const cancelButton = event.target.closest("#list-cancel");
  if (!cancelButton) return;
  if (!connected) return;
  const note = listDialogBody.querySelector("#list-note");
  const height = listDialogHeight;
  const kind = listDialogKind;
  const addrs = await getAddresses(connected.id);
  const address = addrs?.ordinals?.address || connected.accounts[0] || "";
  const timestamp = Math.floor(Date.now() / 1000);
  note.className = "result";
  note.textContent = "Waiting for the wallet…";
  setListBusy(cancelButton, "Signing…");
  try {
    const signature = await signMessage(connected.id, address, cancelMessage(kind, height, timestamp));
    setListBusy(cancelButton, "Saving…");
    await postListing("/api/cancel", { kind, height, address, timestamp, signature });
    await reloadListings();
    repaintListDialog(`Cancelled the listing for ${height}.${kind}.`);
  } catch (error) {
    setListIdle();
    note.className = "result bad";
    note.textContent = `Could not cancel: ${error.message}`;
  }
});

// --- Testnet only: list and buy by inscription id / height ---
// On a testnet the drawer still reads seals.json and /api/bitmaps (mainnet), so
// a testnet seal never appears there. These forms take the id or the height and
// run the same sale flow, storing the listing in localStorage.

function setTestnetListVisible() {
  const section = document.querySelector("#testnet-list");
  if (!section) return;
  const show = Boolean(connected && isTestnetMode());
  section.hidden = !show;
  if (!show) return;
  const signet = isSignetMode();
  const normal = document.querySelector("#testnet-list-form");
  const manual = document.querySelector("#signet-list-form");
  if (normal) normal.hidden = signet;
  if (manual) manual.hidden = !signet;
  const copy = document.querySelector("#testnet-list-copy");
  if (copy) copy.textContent = signet
    ? "Signet: no public indexer, so enter the satpoint and the inscription value manually."
    : "Dev only. Paste the inscription id; the text is read from the testnet indexer.";
}

let testnetBuyKind = "seal";

document.querySelector("#testnet-buy-kind")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-testnet-buy-kind]");
  if (!button) return;
  testnetBuyKind = button.dataset.testnetBuyKind;
  for (const item of document.querySelectorAll("[data-testnet-buy-kind]")) {
    const on = item === button;
    item.classList.toggle("on", on);
    item.setAttribute("aria-pressed", on ? "true" : "false");
  }
});

document.querySelector("#testnet-list-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const note = document.querySelector("#testnet-list-note");
  const idInput = document.querySelector("#testnet-list-id");
  const priceInput = document.querySelector("#testnet-list-price");
  const button = event.target.querySelector('button[type="submit"]');
  const id = idInput.value.trim();
  const btc = Number(priceInput.value);
  const price = Math.round(btc * 1e8);
  if (!/^[0-9a-f]{64}i\d+$/i.test(id)) {
    note.className = "result bad";
    note.textContent = "Paste a full inscription id (64 hex characters, then i and a number).";
    return;
  }
  if (!Number.isFinite(btc) || btc <= 0 || price < 1000 || price % 1000 !== 0) {
    note.className = "result bad";
    note.textContent = "Price must be in BTC, at least 0.00001, with at most 5 decimals.";
    return;
  }
  if (!connected) {
    note.className = "result bad";
    note.textContent = "Connect a wallet first.";
    return;
  }
  const address = connected.accounts[0] || "";
  note.className = "result";
  note.textContent = "Reading the inscription…";
  button.disabled = true;
  const label = button.textContent;
  try {
    const text = await fetchInscriptionText(id);
    const match = /^(\d+)\.(seal|bitmap)$/.exec(text);
    if (!match) throw new Error(`Not a seal or bitmap text: ${text.slice(0, 40)}`);
    const height = Number(match[1]);
    const kind = match[2];
    note.textContent = `Found ${height}.${kind}. Waiting for the wallet…`;
    await listInscription({ kind, height, inscriptionId: id, price, address, onBusy: (next) => { button.textContent = next; } });
    note.className = "result";
    note.textContent = `Listed ${height}.${kind} for ${btcLabel(price)}.`;
    idInput.value = "";
    priceInput.value = "";
  } catch (error) {
    note.className = "result bad";
    note.textContent = `Could not list: ${error.message}`;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

let signetListKind = "seal";

document.querySelector("#signet-list-kind")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-signet-list-kind]");
  if (!button) return;
  signetListKind = button.dataset.signetListKind;
  for (const item of document.querySelectorAll("[data-signet-list-kind]")) {
    const on = item === button;
    item.classList.toggle("on", on);
    item.setAttribute("aria-pressed", on ? "true" : "false");
  }
});

document.querySelector("#signet-list-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const note = document.querySelector("#signet-list-note");
  const id = document.querySelector("#signet-list-id").value.trim();
  const height = Number(document.querySelector("#signet-list-height").value);
  const satpointRaw = document.querySelector("#signet-list-satpoint").value.trim();
  const valueSats = Number(document.querySelector("#signet-list-value").value);
  const btc = Number(document.querySelector("#signet-list-price").value);
  const price = Math.round(btc * 1e8);
  const m = /^([0-9a-f]{64}):(\d+):(\d+)$/i.exec(satpointRaw);
  if (!/^[0-9a-f]{64}i\d+$/i.test(id)) {
    note.className = "result bad";
    note.textContent = "Paste a full inscription id (64 hex characters, then i and a number).";
    return;
  }
  if (!Number.isInteger(height) || height < 0) {
    note.className = "result bad";
    note.textContent = "Enter the block height of the seal or bitmap.";
    return;
  }
  if (!m) {
    note.className = "result bad";
    note.textContent = "Satpoint must be txid:vout:offset (offset is a sat number).";
    return;
  }
  if (!Number.isInteger(valueSats) || valueSats <= 0) {
    note.className = "result bad";
    note.textContent = "Enter the inscription UTXO value in sats (usually 546).";
    return;
  }
  if (!Number.isFinite(btc) || btc <= 0 || price < 1000 || price % 1000 !== 0) {
    note.className = "result bad";
    note.textContent = "Price must be in BTC, at least 0.00001, with at most 5 decimals.";
    return;
  }
  if (!connected) {
    note.className = "result bad";
    note.textContent = "Connect a wallet first.";
    return;
  }
  const button = event.target.querySelector('button[type="submit"]');
  const label = button.textContent;
  button.disabled = true;
  note.className = "result";
  note.textContent = "Waiting for the wallet…";
  try {
    const satpoint = { txid: m[1], vout: Number(m[2]), offset: Number(m[3]), value: valueSats };
    await listInscription({ kind: signetListKind, height, inscriptionId: id, price, onBusy: (next) => { button.textContent = next; }, satpoint });
    note.className = "result";
    note.textContent = `Listed ${height}.${signetListKind} for ${btcLabel(price)}.`;
    document.querySelector("#signet-list-id").value = "";
    document.querySelector("#signet-list-satpoint").value = "";
    document.querySelector("#signet-list-value").value = "";
    document.querySelector("#signet-list-price").value = "";
  } catch (error) {
    note.className = "result bad";
    note.textContent = `Could not list: ${error.message}`;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

document.querySelector("#testnet-buy-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const note = document.querySelector("#testnet-buy-note");
  const height = Number(document.querySelector("#testnet-buy-height").value);
  if (!Number.isInteger(height) || height < 0) {
    note.className = "result bad";
    note.textContent = "Enter the block height of the listing.";
    return;
  }
  const listing = listingFor(testnetBuyKind, height);
  if (!listing || !listing.psbt) {
    note.className = "result bad";
    note.textContent = `No ${testnetBuyKind} listing with a PSBT at ${height}.`;
    return;
  }
  note.className = "result";
  note.textContent = `Opening ${height}.${testnetBuyKind}…`;
  openBuyDialog(testnetBuyKind, height);
});

// Drawer open/close and the wallet card actions.
walletDrawerClose?.addEventListener("click", () => walletDialog.close());
walletDialog?.addEventListener("click", (event) => {
  if (event.target === walletDialog) walletDialog.close();
});
walletDrawerCopy?.addEventListener("click", async () => {
  if (!connected) return;
  const full = connected.accounts[0] || "";
  if (!full) return;
  try {
    await navigator.clipboard.writeText(full);
  } catch {
    return;
  }
  const before = walletDrawerCopy.textContent;
  walletDrawerCopy.textContent = "Copied ✓";
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    walletDrawerCopy.textContent = before;
  }, 1500);
});

marketMade.addEventListener("click", (event) => {
  const verifyButton = event.target.closest("[data-verify]");
  if (verifyButton) {
    const [kind, h] = verifyButton.dataset.verify.split(":");
    openVerifyPop(verifyButton, kind, Number(h));
    return;
  }
  const buyButton = event.target.closest("[data-buy]");
  if (!buyButton) return;
  const [kind, h] = buyButton.dataset.buy.split(":");
  openBuyDialog(kind, Number(h));
});

marketTrust?.addEventListener("click", (event) => {
  event.stopPropagation();
  openTrustPop(marketTrust);
});

marketMade.addEventListener("change", (event) => {
  const box = event.target.closest("[data-select]");
  if (!box) return;
  if (box.checked) selectedListings.add(box.dataset.select);
  else selectedListings.delete(box.dataset.select);
  updateBatchButton();
});

marketBuySelected?.addEventListener("click", () => {
  const items = [...selectedListings]
    .map((key) => {
      const [kind, height] = key.split(":");
      return listingFor(kind, Number(height));
    })
    .filter((listing) => listing && listing.psbt);
  if (!items.length) return;
  openBatchBuyDialog(items);
});

yourWallet.addEventListener("click", (event) => {
  const cancelButton = event.target.closest("[data-cancel-listing]");
  if (cancelButton) {
    const [kind, height] = cancelButton.dataset.cancelListing.split(":");
    cancelListing(kind, Number(height), cancelButton);
    return;
  }
  const listSeal = event.target.closest("[data-list-seal]");
  if (listSeal) {
    openListDialog("seal", Number(listSeal.dataset.listSeal));
    return;
  }
  const listBitmap = event.target.closest("[data-list-bitmap]");
  if (listBitmap) {
    openListDialog("bitmap", Number(listBitmap.dataset.listBitmap));
    return;
  }
  const buyButton = event.target.closest("[data-buy]");
  if (buyButton) {
    const [kind, h] = buyButton.dataset.buy.split(":");
    openBuyDialog(kind, Number(h));
    return;
  }
  if (event.target.closest("a")) return;
  const sealSlot = event.target.closest("[data-seal-height]");
  if (sealSlot) {
    openInfoDialog("seal", Number(sealSlot.dataset.sealHeight));
    return;
  }
  const bitmapSlot = event.target.closest("[data-bitmap-height]");
  if (bitmapSlot) {
    openInfoDialog("bitmap", Number(bitmapSlot.dataset.bitmapHeight));
    return;
  }
});

yourWallet.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const slot = event.target.closest("[data-seal-height], [data-bitmap-height]");
  if (!slot || event.target !== slot) return;
  event.preventDefault();
  if (slot.dataset.sealHeight) openInfoDialog("seal", Number(slot.dataset.sealHeight));
  else if (slot.dataset.bitmapHeight) openInfoDialog("bitmap", Number(slot.dataset.bitmapHeight));
});

yourPages.addEventListener("click", (event) => {
  const button = event.target.closest("[data-your-page]");
  if (!button || button.disabled) return;
  if (button.dataset.yourPage === "prev") yourPage -= 1;
  else if (button.dataset.yourPage === "next") yourPage += 1;
  renderWallet();
  scrollWalletDrawerTop();
});

yourFilters?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-your-filter]");
  if (!button || button.dataset.yourFilter === yourFilter) return;
  yourFilter = button.dataset.yourFilter;
  yourPage = 1;
  renderWallet();
  scrollWalletDrawerTop();
});

// --- Load ---

async function load() {
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const sealsUrl = local ? "https://dev.sealprotocol.art/seals.json" : "/seals.json";
  const [sealsRes, listingsMap] = await Promise.all([
    fetch(sealsUrl, { cache: "no-store" }).catch(() => null),
    loadListingsForMarket(),
  ]);
  seals = sealsRes && sealsRes.ok ? await sealsRes.json() : [];
  listings = [...listingsMap.values()];
  if (!Array.isArray(seals)) seals = [];
  renderSale();
  if (connected) renderWallet();
}

connected = PUBLIC_SITE ? null : loadConnection();
paintWallet(false);
paintMarketMenu();
paintMarketSpecialButton();
load();
refreshBtcPrice();
setInterval(refreshBtcPrice, 300000);

async function refreshBtcPrice() {
  btcPrice = await loadBtcPrice();
  renderSale();
}
