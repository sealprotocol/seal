// Market page: the seals for sale, read from listings.json joined with
// seals.json. Listing happens on the home page (the list dialog); this page is
// for browsing only. No transaction here: no signature, no PSBT, no custody.

import { bitmapSvg, bitmapLayout, logTxSize } from "./bitmap.js?v=7";
import { glyphSvg } from "./glyph.js?v=11";
import { allWallets, availableWallets, clearConnection, connectWallet, isMobileDevice, loadConnection, saveConnection } from "./wallet.js?v=18";
import { listingKind, loadListings, loadBtcPrice, usdForSats } from "./market-lib.js?v=5";
import { SPECIAL_FILTERS, SHAPE_FILTERS, SHAPE_BY_KEY, CANONICAL_SHAPES, shapeOf, shapeMatches, shapeIcon, specialLabel, rings } from "./filters.js?v=1";

const marketMade = document.querySelector("#market-made");
const marketStatus = document.querySelector("#market-status");

const walletEl = document.querySelector("#wallet");
const walletConnect = document.querySelector("#wallet-connect");
const walletMenu = document.querySelector("#wallet-menu");
const walletAddress = document.querySelector("#wallet-address");
const walletDisconnect = document.querySelector("#wallet-disconnect");
const walletNote = document.querySelector("#wallet-note");

let seals = [];
let listings = [];
let connected = null;
let copyTimer = 0;
let btcPrice = 0; // live USD price of one bitcoin, for the $ readout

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

function sealCard(seal, block, extra = "") {
  const inscription = `https://ordinals.com/inscription/${encodeURIComponent(seal.id)}`;
  return `
    <article class="seal" data-height="${block.height}">
      ${glyphImage(block)}
      <div>
        <span>${block.height}.seal</span>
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
  return `
    <article class="seal" data-height="${height}">
      ${picture}
      <div>
        <span>${height}.bitmap</span>
        <small>bitmap</small>
        <a href="${inscription}" title="${escapeText(id)}">${escapeText(shortId(id))}</a>
        ${extra}
      </div>
    </article>
  `;
}

function activeListings() {
  return listings.filter((entry) => entry && entry.status !== "sold" && entry.status !== "cancelled");
}

function renderSale() {
  marketMade.className = marketView === "list" ? "gallery list" : "gallery";
  const rows = filteredListings()
    .map((listing) => {
      const extra = `
        <b class="price">${sats(listing.price)}</b>
        <small class="usd">${usdForSats(listing.price, btcPrice)}</small>
        <small class="seller">${escapeText(shortAddress(listing.seller))}</small>
      `;
      if (listingKind(listing) === "bitmap") return bitmapCard(listing, extra);
      const seal = sealByHeight(listing.height);
      const block = seal ? storedBlock(seal) : null;
      if (!seal || !block) return "";
      return sealCard(seal, block, extra);
    })
    .filter(Boolean);
  if (!rows.length) {
    marketStatus.className = "result";
    marketStatus.textContent = `No ${marketKind === "bitmap" ? "bitmaps" : "seals"} for sale yet.`;
    marketMade.innerHTML = "";
    return;
  }
  marketStatus.className = "result";
  marketStatus.textContent = `${rows.length} ${marketKind === "bitmap" ? "bitmap" : "seal"}${rows.length === 1 ? "" : "s"} for sale.`;
  marketMade.innerHTML = rows.join("");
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

function paintWallet() {
  clearWalletNote();
  if (!connected) {
    walletConnect.hidden = false;
    walletConnect.disabled = false;
    walletConnect.textContent = "Connect wallet";
    walletAddress.hidden = true;
    walletAddress.textContent = "";
    walletDisconnect.hidden = true;
    return;
  }
  walletConnect.hidden = true;
  walletAddress.hidden = false;
  walletDisconnect.hidden = false;
  walletAddress.textContent = `${connected.name} · ${shortAddress(connected.accounts[0] || "")}`;
}

function renderWalletMobile() {
  walletMenu.className = "wallet-menu mobile";
  walletMenu.innerHTML = `
    <button type="button" class="wallet-mobile-close" aria-label="Close">×</button>
    <p class="wallet-mobile-note">On a phone, wallets are apps, not browser extensions. Copy the link and open it in your wallet's built-in dapp browser to connect.</p>
    <button type="button" class="chip" id="wallet-copy-link">Copy link</button>
    <div class="wallet-mobile-list">
      ${allWallets().map((w) => `
        <div class="wallet-mobile-item">
          <span class="wallet-logo" style="background:${w.color}"><img src="${w.logo}" alt="" loading="lazy" onerror="this.remove()"></span>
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
    showWalletNote("No wallet detected. Install UniSat, Xverse, Leather, or OKX and reload.", true);
    return;
  }
  if (wallets.length === 1) {
    setWalletMenu(false);
    doConnect(wallets[0].id);
    return;
  }
  walletMenu.className = "wallet-menu";
  walletMenu.innerHTML = wallets.map((w) => `<button type="button" class="chip" data-wallet="${w.id}"><span class="wallet-logo" style="background:${w.color}"><img src="${w.logo}" alt="" loading="lazy" onerror="this.remove()"></span>${w.name}</button>`).join("");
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

walletDisconnect.addEventListener("click", () => {
  connected = null;
  clearConnection();
  setWalletMenu(false);
  paintWallet();
});

walletAddress.addEventListener("click", async () => {
  if (!connected) return;
  const full = connected.accounts[0] || "";
  if (!full) return;
  try {
    await navigator.clipboard.writeText(full);
  } catch {
    return;
  }
  const before = walletAddress.textContent;
  walletAddress.textContent = "Copied ✓";
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    walletAddress.textContent = before;
  }, 1500);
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

// --- Load ---

async function load() {
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const sealsUrl = local ? "https://dev.sealprotocol.art/seals.json" : "/seals.json";
  const [sealsRes, listingsMap] = await Promise.all([
    fetch(sealsUrl, { cache: "no-store" }).catch(() => null),
    loadListings(),
  ]);
  seals = sealsRes && sealsRes.ok ? await sealsRes.json() : [];
  listings = [...listingsMap.values()];
  if (!Array.isArray(seals)) seals = [];
  renderSale();
}

connected = loadConnection();
paintWallet();
paintMarketMenu();
paintMarketSpecialButton();
load();
refreshBtcPrice();
setInterval(refreshBtcPrice, 300000);

async function refreshBtcPrice() {
  btcPrice = await loadBtcPrice();
  renderSale();
}
