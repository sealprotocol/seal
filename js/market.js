// Market page: the seals for sale, read from listings.json joined with
// seals.json. Listing happens on the home page (the list dialog); this page is
// for browsing only. No transaction here: no signature, no PSBT, no custody.

import { bitmapSvg } from "./bitmap.js?v=6";
import { glyphSvg } from "./glyph.js?v=11";
import { allWallets, availableWallets, clearConnection, connectWallet, isMobileDevice, loadConnection, saveConnection } from "./wallet.js?v=16";
import { listingKind, loadListings, loadBtcPrice, usdForSats } from "./market-lib.js?v=5";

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
const bitmapPending = new Set();

async function fetchBitmapSvg(height) {
  const hash = (await mempoolGet(`/block-height/${height}`, true)).trim();
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  const rows = await mempoolGet(`/v1/block/${hash}/summary`, false);
  const values = Array.isArray(rows) ? rows.map((tx) => Number(tx.value) || 0) : [];
  if (values.length) bitmapSvgCache.set(height, bitmapSvg(values));
}

function scheduleBitmap(height) {
  if (bitmapSvgCache.has(height) || bitmapPending.has(height)) return;
  bitmapPending.add(height);
  fetchBitmapSvg(height).then(() => {
    bitmapPending.delete(height);
    if (bitmapSvgCache.has(height)) renderSale();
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

function rings(height) {
  return Math.max(1, 5 - Math.floor(Number(height) / 210000));
}

function filteredListings() {
  const rows = activeListings().filter((listing) => listingKind(listing) === marketKind);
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
load();
refreshBtcPrice();
setInterval(refreshBtcPrice, 300000);

async function refreshBtcPrice() {
  btcPrice = await loadBtcPrice();
  renderSale();
}
