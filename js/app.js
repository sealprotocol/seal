import { bitmapSvg, logTxSize } from "./bitmap.js?v=7";
import { figureBits, glyphSvg } from "./glyph.js?v=11";
import { allWallets, availableWallets, clearConnection, connectWallet, disconnectWallet, getAddresses, getDirtyOutpoints, isMobileDevice, loadConnection, saveConnection, signMessage, signPsbt, watchWallet } from "./wallet.js?v=36";
import { cancelMessage, listingKey, listMessage, loadBtcPrice, loadListings, postJson, loadHistory } from "./market-lib.js?v=7";
import { buildSellPsbt } from "./sale.js?v=8";
import { rings, isSquare, isFibonacci, PERFECT_NUMBERS, CONSTANT_HEIGHTS, CURIOSITY_HEIGHTS, SPECIAL_FILTERS, SPECIAL_BY_KEY, specialTest, specialLabel, SHAPE_FILTERS, SHAPE_BY_KEY, CANONICAL_SHAPES, shapeOf, shapeTest, shapeMatches, shapeIcon, shapeReading } from "./filters.js?v=1";

const MEMPOOLS = [
  "https://mempool.space/api",
  "https://mempool.emzy.de/api",
  "https://mempool.ninja/api",
];

// Network for the inscribe flow. Default mainnet; override with ?net=signet
// (or testnet4 / testnet3) to test against a Bitcoin testnet.
const INSCRIBE_NET = (() => {
  // Mainnet only on the public site: the ?net= override works on dev/localhost,
  // so nobody can end up inscribing on a testnet from sealprotocol.art.
  const host = location.hostname;
  const testable = host === "localhost" || host === "127.0.0.1";
  if (!testable) return "mainnet";
  try {
    const n = new URLSearchParams(location.search).get("net");
    return ["mainnet", "signet", "testnet4", "testnet3"].includes(n) ? n : "mainnet";
  } catch {
    return "mainnet";
  }
})();
// Protocol fee, mainnet only: paid in the commit (visible to the wallet).
// Off for now (0) — the mechanism is ready; see AGENTS.md "Protocol fee".
const SEAL_FEE_PER_SEAL = 0;
const SEAL_FEE_ADDRESS = "bc1pd7tqhjsuja3xqqaz49ldx9345smj209dzm9sc8wkweje7wty2vjqmuzqs0";
const BLOCKSTREAM = "https://blockstream.info/api";

async function getJson(url, ms) {
  const response = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(url);
  return response.json();
}

async function getText(url, ms) {
  const response = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(url);
  return response.text();
}

let mempoolBase = "";

function firstFulfilled(promises) {
  return new Promise((resolve, reject) => {
    let remaining = promises.length;
    if (!remaining) {
      reject(new Error("no sources"));
      return;
    }
    let firstError = null;
    for (const promise of promises) {
      Promise.resolve(promise).then(resolve, (error) => {
        if (!firstError) firstError = error;
        remaining -= 1;
        if (remaining === 0) reject(firstError);
      });
    }
  });
}

async function mempoolJson(path, ms) {
  if (mempoolBase) {
    try {
      return await getJson(`${mempoolBase}${path}`, ms);
    } catch {
      mempoolBase = "";
    }
  }
  const winner = await firstFulfilled(MEMPOOLS.map(async (base) => {
    const value = await getJson(`${base}${path}`, ms);
    return { base, value };
  }));
  mempoolBase = winner.base;
  return winner.value;
}

async function mempoolText(path, ms) {
  if (mempoolBase) {
    try {
      return await getText(`${mempoolBase}${path}`, ms);
    } catch {
      mempoolBase = "";
    }
  }
  const winner = await firstFulfilled(MEMPOOLS.map(async (base) => {
    const value = await getText(`${base}${path}`, ms);
    return { base, value };
  }));
  mempoolBase = winner.base;
  return winner.value;
}

const madeEl = document.querySelector("#made");
const findForm = document.querySelector("#find-form");
const findInput = document.querySelector("#find");
const findResult = document.querySelector("#find-result");
const chainEl = document.querySelector("#chain");
const liveEl = document.querySelector("#live");
const feesEl = document.querySelector("#fees");
const form = document.querySelector("#look-form");
const heightInput = document.querySelector("#height");
const resultEl = document.querySelector("#look-result");
const stageEl = document.querySelector("#stage");


function ringLabel(height) {
  const count = rings(height);
  return count === 1 ? "1 circle" : `${count} circles`;
}

function halvingText(height) {
  const era = Math.floor(Number(height) / 210000);
  const start = era * 210000;
  const circles = ringLabel(height);
  if (era === 0) return `Era 0. No halving yet, before block 210000. ${circles}.`;
  const at = start.toLocaleString("en-US", { useGrouping: false });
  if (era >= 4) return `Era ${era.toLocaleString("en-US", { useGrouping: false })}. Halving at block ${at}. 1 circle from here on.`;
  return `Era ${era}. Halving at block ${at}. ${circles}.`;
}

async function blockByHeight(height) {
  try {
    const hash = (await mempoolText(`/block-height/${height}`, 20000)).trim();
    return await mempoolJson(`/block/${hash}`, 20000);
  } catch {
    const hash = (await getText(`${BLOCKSTREAM}/block-height/${height}`, 20000)).trim();
    return await getJson(`${BLOCKSTREAM}/block/${hash}`, 20000);
  }
}

function shortId(id) {
  return id.length <= 18 ? id : `${id.slice(0, 8)}…${id.slice(-8)}`;
}

function escapeText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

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

function sealCard(seal, block, pair = false) {
  const inscription = `https://ordinals.com/inscription/${encodeURIComponent(seal.id)}`;
  // A complete pair gets the inline SVG (so its rings can animate) and a badge.
  const picture = pair ? glyphSvg(block) : glyphImage(block);
  const badge = pair ? `<span class="pair-badge" title="Pair complete">Pair complete</span>` : "";
  return `
    <article class="seal${pair ? " pair" : ""}" data-height="${block.height}" tabindex="0">
      ${badge}
      ${picture}
      <div>
        <span>${block.height}.seal</span>
        <small>${ringLabel(block.height)} · ${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</small>
        <a href="${inscription}" title="${escapeText(seal.id)}">${escapeText(shortId(seal.id))}</a>
      </div>
    </article>
  `;
}

function countWays(lit) {
  let ways = 1n;
  const k = Math.min(lit, 45 - lit);
  for (let i = 1; i <= k; i += 1) ways = ways * BigInt(45 - k + i) / BigInt(i);
  return ways;
}

function oneIn(ways, total) {
  if (ways <= 0n || ways > total) return "";
  if (total % ways === 0n) {
    const exact = total / ways;
    const text = exact >= 1000n ? Number(exact).toLocaleString("en-US", { useGrouping: false }) : exact.toString();
    return `1 in ${text}`;
  }
  const tenths = (total * 10n + ways / 2n) / ways;
  if (tenths < 100n) {
    const whole = tenths / 10n;
    const frac = tenths % 10n;
    return frac === 0n ? `1 in ${whole}` : `1 in ${whole}.${frac}`;
  }
  const rounded = (total + ways / 2n) / ways;
  return `1 in ${Number(rounded).toLocaleString("en-US", { useGrouping: false })}`;
}

function rowList(rows) {
  const labels = rows.map((row) => String(row));
  if (labels.length === 1) return `Row ${labels[0]}`;
  if (labels.length === 2) return `Rows ${labels[0]} and ${labels[1]}`;
  return `Rows ${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

const confirmedTimes = new Map();

async function confirmedClock(height) {
  if (confirmedTimes.has(height)) return confirmedTimes.get(height);
  const body = await blockByHeight(height);
  const clock = blockClock(body.timestamp);
  confirmedTimes.set(height, clock);
  return clock;
}

function blockClock(unix) {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(Number(unix) * 1000));
  return `${formatted} UTC`;
}

function readingsOf(block) {
  const bits = figureBits(block.id);
  while (bits.length < 45) bits.push(0);
  const rows = Array.from({ length: 9 }, (_, y) => bits.slice(y * 5, y * 5 + 5));
  const lit = bits.reduce((sum, bit) => sum + bit, 0);
  const center = rows.reduce((sum, row) => sum + row[4], 0);
  const visual = rows.reduce((sum, row) => {
    let squares = 0;
    for (let x = 0; x < 5; x += 1) if (row[x]) squares += x === 4 ? 1 : 2;
    return sum + squares;
  }, 0);
  const emptyRows = [];
  const fullRows = [];
  rows.forEach((row, y) => {
    const sum = row.reduce((total, bit) => total + bit, 0);
    if (sum === 0) emptyRows.push(y + 1);
    if (sum === 5) fullRows.push(y + 1);
  });
  const mirrored = [0, 1, 2, 3].every((y) => rows[y].every((bit, x) => bit === rows[8 - y][x]));
  const second = Number(block.timestamp) % 3600;
  const rawTx = Number(block.tx_count) || 0;
  const clamped = Math.max(1, Math.min(7000, rawTx));
  const total = 1n << 45n;
  return {
    lit,
    visual,
    center,
    emptyRows,
    fullRows,
    mirrored,
    second,
    sweep: Math.round(Math.max(second / 3600, 0.04) * 100),
    rawTx,
    clamped,
    line: Math.round(((clamped - 1) / 6999) * 100),
    figure: oneIn(1n, total),
    count: oneIn(countWays(lit), total),
    tail: String(block.id).slice(-16),
  };
}

function linkLine(href, text) {
  return `<a href="${href}" target="_blank" rel="noopener noreferrer">${escapeText(text)}</a>`;
}

function sheetHtml(item) {
  const { seal, block } = item;
  const txid = /^[0-9a-f]{64}i\d+$/i.test(seal.id) ? seal.id.slice(0, 64) : "";
  const inscription = linkLine(`https://ordinals.com/inscription/${encodeURIComponent(seal.id)}`, seal.id);
  const owner = seal.address
    ? linkLine(`https://mempool.space/address/${encodeURIComponent(seal.address)}`, seal.address)
    : "The holder is not in the list.";
  const transaction = txid
    ? linkLine(`https://mempool.space/tx/${txid}`, txid)
    : "The transaction is not in the id.";
  const number = Number.isInteger(seal.number) ? Number(seal.number).toLocaleString("en-US", { useGrouping: false }) : "";
  const confirmed = Number.isInteger(seal.confirmed) ? Number(seal.confirmed).toLocaleString("en-US", { useGrouping: false }) : "";
  const identity = `
    <p class="mono">${inscription}</p>
    ${number ? `<p class="mono muted">Inscription ${number}</p>` : ""}
    ${confirmed ? `<p class="mono muted" data-confirmed="${seal.confirmed}">Confirmed in block ${confirmed}</p>` : ""}
  `;
  const addresses = new Set(connected?.accounts || []);
  const sealAction = `<div class="wb-actions">${sealActionHtml(Number(seal.height), addresses)}</div>`;
  if (!block) {
    return `
      <div class="seal-dialog-top">
        <div>
          <h3 id="seal-dialog-title">${seal.height}.seal</h3>
          <p class="facts">The block could not be read, so the picture is missing.</p>
          ${sealAction}
        </div>
      </div>
      <h4>Owner</h4>
      <p class="mono" data-seal-owner>${owner}</p>
      <h4>Inscription</h4>
      ${identity}
      <h4>Transaction</h4>
      <p class="mono">${transaction}</p>
      <p class="mono muted">This transaction inscribed the text.</p>
    `;
  }
  const read = readingsOf(block);
  const shape = shapeOf(block.id);
  const reading = shapeReading(shape, made);
  const readingName = reading.def ? reading.def.label : "Glyph";
  const readingHint = reading.def ? reading.def.hint : "unclassified shape";
  const readingRarity = reading.count > 0 ? Math.round(reading.total / reading.count) : 0;
  const readingLine = reading.count > 0
    ? `This shape reads as a <strong>${readingName}</strong> — ${readingHint}. ${reading.count} of ${reading.total} seals share it, 1 in ${readingRarity}.`
    : `This shape reads as a <strong>${readingName}</strong> — ${readingHint}.`;
  const extras = [];
  if (read.emptyRows.length) {
    const chance = oneIn(1n, 32n ** BigInt(read.emptyRows.length));
    const verb = read.emptyRows.length === 1 ? "is empty" : "are empty";
    extras.push(`${rowList(read.emptyRows)} ${verb}. ${chance}.`);
  }
  if (read.fullRows.length) {
    const chance = oneIn(1n, 32n ** BigInt(read.fullRows.length));
    const verb = read.fullRows.length === 1 ? "is full" : "are full";
    extras.push(`${rowList(read.fullRows)} ${verb}. ${chance}.`);
  }
  if (read.center === 0) extras.push("The center column is empty. 1 in 512.");
  if (read.center === 9) extras.push("The center column is full. 1 in 512.");
  if (read.mirrored) extras.push("The rows also mirror from top to bottom. 1 in 1048576.");
  const arc = `${read.second.toLocaleString("en-US", { useGrouping: false })} seconds into the hour. The arc covers ${read.sweep}% of the circle.`;
  const floor = read.second < 144
    ? `<p class="mono">The arc is held at its shortest. That floor covers the first 144 seconds of an hour, 1 in 25.</p>`
    : "";
  let line = `${read.rawTx.toLocaleString("en-US", { useGrouping: false })} ${read.rawTx === 1 ? "transaction" : "transactions"}. `;
  if (read.rawTx <= 1) line += "The line is at its shortest.";
  else if (read.rawTx >= 7000) line += "The line is at its longest.";
  else line += `The line is ${read.line}% of the way from short to long.`;
  if (read.rawTx > 7000) line += " It stops at 7000.";
  const hash = linkLine(`https://mempool.space/block/${encodeURIComponent(block.id)}`, block.id);
  return `
    <div class="seal-dialog-top">
      ${glyphImage(block)}
      <div>
        <h3 id="seal-dialog-title">${Number(block.height).toLocaleString("en-US", { useGrouping: false })}.seal</h3>
        <p class="facts">${ringLabel(block.height)} · ${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</p>
        <p class="facts">${blockClock(block.timestamp)}</p>
        ${sealAction}
      </div>
    </div>
    <h4>Owner</h4>
    <p class="mono" data-seal-owner>${owner}</p>
    <h4>Inscription</h4>
    ${identity}
    <h4>Transaction</h4>
    <p class="mono">${transaction}</p>
    <p class="mono muted">This transaction inscribed the text.</p>
    <h4>Block</h4>
    <p class="mono">${hash}</p>
    <p class="mono muted">The last 16 hex digits draw the squares: ${escapeText(read.tail)}</p>
    <h4>The figure</h4>
    <p class="mono">${read.lit} of 45 bits are lit. The mirror draws ${read.visual} squares.</p>
    <p class="mono">This figure is ${read.figure.replace("1 in", "1 of")}.</p>
    <p class="mono muted">A figure with exactly ${read.lit} lit bits is ${read.count}.</p>
    <div class="shape-reading">
      ${shape ? shapeIcon(shape.grid, 40) : ""}
      <p class="mono">${readingLine}</p>
    </div>
    ${extras.map((note) => `<p class="mono">${escapeText(note)}</p>`).join("")}
    <h4>Halving</h4>
    <p class="mono">${halvingText(block.height)}</p>
    <h4>The hour</h4>
    <p class="mono">${arc}</p>
    ${floor}
    <h4>The line</h4>
    <p class="mono">${line}</p>
  `;
}

let made = [];
let madeState = "loading";
let pairHeights = new Set();
let filter = "all";
let special = "all";
let view = "grid";
let page = 1;
let shownSize = 24;

function pageOf() {
  return page;
}

function setPage(n) {
  page = n;
}

function pageSize() {
  if (view === "list" || window.matchMedia("(max-width: 700px)").matches) return 24;
  const el = document.getElementById("made");
  const columns = getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length;
  return columns === 5 ? 25 : 24;
}

function pageCount(total) {
  return Math.max(1, Math.ceil(total / pageSize()));
}

function pageWindow(pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index + 1);
  const nums = new Set([1, pages, pageOf() - 1, pageOf(), pageOf() + 1]);
  const ordered = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const windowed = [];
  for (const n of ordered) {
    const prev = windowed[windowed.length - 1];
    if (typeof prev === "number" && n - prev > 1) windowed.push("…");
    windowed.push(n);
  }
  return windowed;
}

function pagerHtml(pages) {
  const nums = pageWindow(pages).map((n) => {
    if (n === "…") return `<span class="gap" aria-hidden="true">…</span>`;
    const on = n === pageOf();
    return `<button type="button" class="chip${on ? " on" : ""}" data-page="${n}" aria-pressed="${on ? "true" : "false"}" aria-label="Page ${n}">${n}</button>`;
  }).join("");
  return `<button type="button" class="chip" data-page="prev"${pageOf() <= 1 ? " disabled" : ""}>Prev</button>${nums}<button type="button" class="chip" data-page="next"${pageOf() >= pages ? " disabled" : ""}>Next</button>`;
}

function renderPagers(total) {
  const pages = pageCount(total);
  setPage(Math.min(Math.max(pageOf(), 1), pages));
  const html = pages > 1 ? pagerHtml(pages) : "";
  for (const el of document.querySelectorAll(".pages")) {
    el.hidden = pages < 2;
    el.innerHTML = html;
  }
}

function clearPagers() {
  for (const el of document.querySelectorAll(".pages")) {
    el.hidden = true;
    el.innerHTML = "";
  }
}

function filtered(query) {
  let list = made.filter((item) => {
    if (query && String(item.height) === query) return true;
    if (filter === "pair" && !pairHeights.has(Number(item.height))) return false;
    if (filter.startsWith("era:") && String(rings(item.height)) !== filter.slice(4)) return false;
    if (special !== "all") {
      if (special.startsWith("shape:")) {
        if (!shapeTest(special.slice(6), item)) return false;
      } else if (!specialTest(special, Number(item.height))) return false;
    }
    if (query && !String(item.height).startsWith(query)) return false;
    return true;
  });
  if (filter === "latest") {
    list = list.slice().sort((a, b) => sealNumber(b) - sealNumber(a)).slice(0, 1);
  } else if (filter.startsWith("recent:")) {
    list = list.slice().sort((a, b) => sealNumber(b) - sealNumber(a)).slice(0, Number(filter.slice(7)));
  } else if (filter === "oldest") {
    list = list.slice().sort((a, b) => sealNumber(a) - sealNumber(b));
  } else if (filter === "height") {
    list = list.slice().sort((a, b) => Number(a.height) - Number(b.height));
  }
  return list;
}

function sealNumber(item) {
  const number = Number(item.seal?.number);
  if (Number.isFinite(number)) return number;
  const confirmed = Number(item.seal?.confirmed);
  if (Number.isFinite(confirmed)) return confirmed;
  return Number(item.height) || 0;
}

function renderMade() {
  madeEl.className = view === "list" ? "gallery list" : "gallery";
  shownSize = pageSize();
  const query = findInput.value.trim();
  const heightOk = /^(0|[1-9][0-9]*)$/.test(query);
  if (madeState === "loading") {
    findResult.className = "result";
    findResult.textContent = query ? "Reading the list…" : "";
    return;
  }
  if (madeState === "failed") {
    findResult.className = "result bad";
    findResult.textContent = "The list is unreachable.";
    madeEl.innerHTML = "";
    clearPagers();
    return;
  }
  if (made.length === 0) {
    findResult.className = "result";
    findResult.textContent = "";
    madeEl.innerHTML = `<p class="empty">No inscription in the list. When a text is confirmed, its id goes here.</p>`;
    clearPagers();
    return;
  }
  if (query && !heightOk) {
    findResult.className = "result bad";
    findResult.textContent = "Invalid height.";
    madeEl.innerHTML = "";
    clearPagers();
    return;
  }
  const shown = filtered(query);
  if (query) {
    const exact = made.some((item) => String(item.height) === query);
    findResult.className = "result";
    const name = `${Number(query).toLocaleString("en-US", { useGrouping: false })}.seal`;
    findResult.textContent = exact ? `${name} is inscribed.` : `${name} is not inscribed.`;
  } else {
    findResult.className = "result";
    findResult.textContent = "";
  }
  if (shown.length === 0) {
    madeEl.innerHTML = `<p class="empty">No inscription in this list.</p>`;
    clearPagers();
    return;
  }
  renderPagers(shown.length);
  const size = pageSize();
  const start = (page - 1) * size;
  madeEl.innerHTML = shown.slice(start, start + size).map((item) => {
    const hit = query && String(item.height) === query ? " hit" : "";
    if (pairHeights.has(Number(item.height)) && item.block) {
      return sealCard(item.seal, item.block, true).replace('class="seal pair"', `class="seal pair${hit}"`);
    }
    return item.html.replace('class="seal"', `class="seal${hit}"`);
  }).join("");
}

// The heights whose first seal and first bitmap sit on one address (a complete
// pair). The server computes them; the effect and the filter use this set.
async function loadPairs() {
  try {
    const response = await fetch("/api/pairs", { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json();
    if (Array.isArray(data.heights)) {
      pairHeights = new Set(data.heights.map(Number));
      renderMade();
      mapScheduleDraw();
    }
  } catch {
    // No pairs data: the effect and the filter stay empty.
  }
}

async function paintMade(seals) {
  if (!Array.isArray(seals)) {
    madeState = "failed";
    made = [];
    renderMade();
    return;
  }
  const ready = [];
  const missing = [];
  for (const seal of seals) {
    if (!seal || !Number.isInteger(seal.height) || seal.height < 0 || typeof seal.id !== "string" || !seal.id) continue;
    const stored = storedBlock(seal);
    if (stored) ready.push({ height: seal.height, html: sealCard(seal, stored), seal, block: stored });
    else missing.push(seal);
  }
  made = ready;
  madeState = "ready";
  renderMade();
  for (const seal of missing) {
    let html;
    let block = null;
    try {
      block = await blockByHeight(seal.height);
      html = sealCard(seal, block);
    } catch {
      html = `
        <article class="seal" data-height="${seal.height}" tabindex="0">
          <div>
            <span>${seal.height}.seal</span>
            <small>Block unreachable.</small>
            <a href="https://ordinals.com/inscription/${encodeURIComponent(seal.id)}" title="${escapeText(seal.id)}">${escapeText(shortId(seal.id))}</a>
          </div>
        </article>
      `;
    }
    made = made.concat([{ height: seal.height, html, seal, block }]);
    renderMade();
  }
  if (shownBlock) showBlock(shownBlock);
  syncSealDialog();
  renderFree();
  renderYourWallet();
  renderSealMap();
}

const SEAL_COPY = "Only the first inscription of each text is valid. A later copy is not a seal. Click a seal to read its holder, its transaction, and the picture. The id links to the explorer.";


findInput.addEventListener("input", () => {
  page = 1;
  renderMade();
});
findForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const query = findInput.value.trim();
  if (/^(0|[1-9][0-9]*)$/.test(query)) {
    const index = filtered(query).findIndex((item) => String(item.height) === query);
    if (index >= 0) page = Math.floor(index / pageSize()) + 1;
  }
  renderMade();
  const hit = madeEl.querySelector(".seal.hit");
  if (hit) hit.scrollIntoView({ behavior: "smooth", block: "nearest" });
});


const recentEl = document.querySelector("#recent");
const recentToggle = document.querySelector("#recent-toggle");
const recentMenu = document.querySelector("#recent-menu");


const FILTER_LABELS = {
  all: "All",
  pair: "Pair complete",
  latest: "Latest",
  oldest: "Oldest first",
  height: "By height",
};

function filterLabel(value) {
  if (value.startsWith("era:")) return `${value.slice(4)} circles`;
  if (value.startsWith("recent:")) return `Last ${value.slice(7)}`;
  return FILTER_LABELS[value] || "All";
}

function setRecentMenu(open) {
  recentMenu.hidden = !open;
  recentToggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) placeRecentMenu();
}

function placeMenu(toggle, menu) {
  const rect = toggle.getBoundingClientRect();
  const margin = 8;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const maxLeft = window.innerWidth - width - margin;
  const left = Math.max(margin, Math.min(rect.left, maxLeft));
  const below = rect.bottom + 6;
  const above = rect.top - height - 6;
  const top = below + height + margin > window.innerHeight && above >= margin ? above : below;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function placeRecentMenu() {
  placeMenu(recentToggle, recentMenu);
}

function paintFilter() {
  const on = filter !== "all";
  recentToggle.classList.toggle("on", on);
  recentToggle.setAttribute("aria-pressed", on ? "true" : "false");
  recentToggle.innerHTML = `${filterLabel(filter)} <span class="caret" aria-hidden="true">▾</span>`;
  for (const item of recentMenu.querySelectorAll("[data-filter]")) {
    const checked = item.dataset.filter === filter;
    item.classList.toggle("on", checked);
    item.setAttribute("aria-checked", checked ? "true" : "false");
  }
}

recentToggle.addEventListener("click", () => {
  setRecentMenu(recentMenu.hidden);
});

recentMenu.addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  page = 1;
  paintFilter();
  setRecentMenu(false);
  renderMade();
});

document.addEventListener("click", (event) => {
  if (!recentEl.contains(event.target)) setRecentMenu(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !recentMenu.hidden) {
    setRecentMenu(false);
    recentToggle.focus();
  }
});

let recentRaf = 0;
function repositionRecent() {
  if (recentMenu.hidden) return;
  if (recentRaf) return;
  recentRaf = requestAnimationFrame(() => {
    recentRaf = 0;
    placeRecentMenu();
  });
}

window.addEventListener("resize", repositionRecent);
window.addEventListener("scroll", repositionRecent, true);
document.addEventListener("scroll", repositionRecent, true);

document.addEventListener("click", (event) => {
  const button = event.target.closest(".pages [data-page]");
  if (!button || button.disabled) return;
  const value = button.dataset.page;
  if (value === "prev") setPage(pageOf() - 1);
  else if (value === "next") setPage(pageOf() + 1);
  else setPage(Number(value));
  renderMade();
  document.getElementById("made-title").scrollIntoView({ behavior: "smooth", block: "start" });
});

const sealDialog = document.querySelector("#seal-dialog");
const sealDialogBody = document.querySelector("#seal-dialog-body");

let sealDialogHeight = null;

function syncSealDialog() {
  if (!sealDialog.open || sealDialogHeight == null) return;
  const item = made.find((entry) => entry.height === sealDialogHeight);
  const slot = sealDialogBody.querySelector("[data-seal-owner]");
  if (!item || !slot) return;
  const address = item.seal.address || "";
  slot.innerHTML = address
    ? linkLine(`https://mempool.space/address/${encodeURIComponent(address)}`, address)
    : "The holder is not in the list.";
}

function openSeal(height) {
  sealDialogHeight = Number(height);
  const item = made.find((entry) => entry.height === Number(height));
  if (!item) return;
  sealDialog.classList.add("pair-wide");
  sealDialogBody.innerHTML = pairSheetHtml(item);
  if (!sealDialog.open) sealDialog.showModal();
  document.querySelector("#seal-dialog-close").focus();
  const slot = sealDialogBody.querySelector("[data-seal-panel] [data-confirmed]");
  const confirmed = Number(slot?.dataset.confirmed);
  if (slot && Number.isInteger(confirmed)) {
    confirmedClock(confirmed).then((clock) => {
      if (!slot.isConnected) return;
      slot.textContent = `Confirmed in block ${confirmed.toLocaleString("en-US", { useGrouping: false })}, ${clock}`;
    }).catch(() => {});
  }
  paintPairBitmap(Number(height), item.block);
}

// The seal and the bitmap of one block, side by side: the seal panel on the
// left, the bitmap panel on the right, each with its own full reading. This is
// the same pair the wallet shows, opened together.
function pairSheetHtml(item) {
  const height = Number(item.height);
  return `
    <div class="pair-sheet">
      <button type="button" class="pair-complete" data-pair-info="${height}" hidden>
        <span class="pair-complete-icon" aria-hidden="true">i</span> Pair complete
      </button>
      <section class="pair-panel" data-seal-panel>
        ${sheetHtml(item)}
      </section>
      <section class="pair-panel" data-pair-bitmap>
        ${bitmapDialogHtml(height, item.block, bitmapTotalsByHeight.get(height) || null, false, false)}
      </section>
    </div>
  `;
}

// The "Pair complete" button shows only when the seal and the bitmap really sit
// on one address (the pair is together), not merely when the wallet holds one.
function syncPairComplete(height) {
  const button = sealDialogBody.querySelector("[data-pair-info]");
  if (!button) return;
  const item = made.find((entry) => entry.height === height);
  const sealAddress = item?.seal?.address || "";
  const bitmap = yourBitmaps.get(height) || bitmapInfoByHeight.get(height);
  const bitmapAddress = bitmap?.address || "";
  button.hidden = !(sealAddress && bitmapAddress && sealAddress === bitmapAddress);
}

async function paintPairBitmap(height, block) {
  const slot = sealDialogBody.querySelector("[data-pair-bitmap]");
  if (!slot) return;
  const render = (b, totals, failed) => {
    if (!slot.isConnected || sealDialogHeight !== height) return;
    slot.innerHTML = bitmapDialogHtml(height, b, totals, failed, false);
    applyConfirmedClock(slot);
    syncPairComplete(height);
  };
  const cached = bitmapTotalsByHeight.get(height) || null;
  render(block, cached, false);
  // The bitmap's own inscription (owner, id, transaction) is not in the wallet
  // unless it holds the bitmap, so ask the server for the valid first N.bitmap.
  if (!yourBitmaps.has(height) && !bitmapInfoByHeight.has(height)) {
    fetchBitmapInfo(height).then(() => {
      if (slot.isConnected && sealDialogHeight === height) {
        render(block, bitmapTotalsByHeight.get(height) || cached, false);
      }
    });
  }
  // The Buy / Not-for-sale line needs the market listings for this height.
  if (!marketBitmapFresh(height)) {
    refreshMarketBitmaps([height]).then(() => {
      if (slot.isConnected && sealDialogHeight === height) {
        render(block, bitmapTotalsByHeight.get(height) || cached, false);
      }
    });
  }
  if (cached || !block?.id) return;
  try {
    const values = await bitmapValues(block.id);
    if (values.length) {
      bitmapTotalsByHeight.set(height, values);
      bitmapSvgByHeight.set(height, bitmapSvg(values));
    }
    render(block, values, false);
  } catch {
    render(block, [], false);
  }
}

async function fetchBitmapInfo(height) {
  if (bitmapInfoByHeight.has(height)) return bitmapInfoByHeight.get(height);
  try {
    const response = await fetch(`/api/bitmap?height=${height}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) return null;
    const data = await response.json();
    if (data && data.id) {
      bitmapInfoByHeight.set(height, data);
      return data;
    }
  } catch {
    // No bitmap info is fine: the panel keeps the picture and the block reading.
  }
  return null;
}


madeEl.addEventListener("click", (event) => {
  if (event.target.closest("a")) return;
  const card = event.target.closest(".seal");
  if (!card) return;
  openSeal(card.dataset.height);
});

madeEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest(".seal");
  if (!card || event.target !== card) return;
  event.preventDefault();
  openSeal(card.dataset.height);
});

sealDialog.addEventListener("close", () => {
  sealDialogHeight = null;
});

sealDialog.addEventListener("click", (event) => {
  if (event.target === sealDialog) sealDialog.close();
});

document.querySelector("#seal-dialog-close").addEventListener("click", () => {
  sealDialog.close();
});

sealDialogBody.addEventListener("click", (event) => {
  const pairInfoButton = event.target.closest("[data-pair-info]");
  if (pairInfoButton) {
    openSeal(Number(pairInfoButton.dataset.pairInfo));
    return;
  }
  const sealListButton = event.target.closest("[data-list]");
  if (sealListButton) {
    sealDialog.close();
    openListDialog("seal", Number(sealListButton.dataset.list));
    return;
  }
  const listButton = event.target.closest("[data-list-bitmap]");
  if (listButton) {
    sealDialog.close();
    openListDialog("bitmap", Number(listButton.dataset.listBitmap));
    return;
  }
  const bitmapButton = event.target.closest("[data-open-bitmap]");
  if (bitmapButton) {
    sealDialog.close();
    openBitmapDialog(Number(bitmapButton.dataset.openBitmap));
    return;
  }
});

document.querySelector(".view-switch").addEventListener("click", (event) => {
  const button = event.target.closest("[data-view]");
  if (!button) return;
  const index = (pageOf() - 1) * shownSize;
  view = button.dataset.view;
  const gallery = view === "list" ? "gallery list" : "gallery";
  madeEl.className = gallery;
  setPage(Math.floor(index / pageSize()) + 1);
  document.querySelectorAll("[data-view]").forEach((item) => {
    const on = item === button;
    item.classList.toggle("on", on);
    item.setAttribute("aria-pressed", on ? "true" : "false");
  });
  renderMade();
});

window.addEventListener("resize", () => {
  const next = pageSize();
  if (next === shownSize) return;
  const index = (pageOf() - 1) * shownSize;
  setPage(Math.floor(index / next) + 1);
  if (madeState === "ready") renderMade();
});

let shownBlock = null;
let shownKey = "";
let pending = [];

function shortAddress(address) {
  const text = String(address || "");
  return text.length <= 20 ? text : `${text.slice(0, 8)}…${text.slice(-6)}`;
}

function lookupSeal(height) {
  return made.find((item) => item.height === height)?.seal || null;
}

function hasFee(item) {
  return Number.isFinite(Number(item.fee));
}

function pendingFor(height) {
  return pending.filter((item) => Number(item.height) === Number(height) && /^[0-9a-f]{64}$/i.test(item.txid || ""));
}

function satVb(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return "";
  const text = value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return text.replace(/\.?0+$/, "");
}

function pendingHtml(rows) {
  if (!rows.length) return "";
  const priced = rows.every(hasFee);
  let head;
  if (priced) {
    head = rows.length === 1
      ? "In the mempool. Not a seal until it confirms."
      : "In the mempool. The first to confirm is the seal.";
  } else {
    head = rows.length === 1
      ? "Sent. Not a seal until it confirms."
      : "Sent. The first to confirm is the seal.";
  }
  const attempts = rows.map((item) => {
    const address = item.address
      ? `<p class="holder" title="${escapeText(item.address)}">${escapeText(shortAddress(item.address))}</p>`
      : "";
    const rate = satVb(item.rate);
    const fee = hasFee(item)
      ? `<p class="facts">${Number(item.fee).toLocaleString("en-US", { useGrouping: false })} sat${rate ? ` · ${rate} sat/vB` : ""}</p>`
      : "";
    const tx = `https://mempool.space/tx/${item.txid}`;
    return `
      <div class="attempt">
        ${address}
        ${fee}
        <a class="seal-id" href="${tx}" target="_blank" rel="noopener noreferrer" title="${escapeText(item.txid)}">${escapeText(shortId(item.txid))}</a>
      </div>
    `;
  }).join("");
  return `<p class="facts">${head}</p>${attempts}`;
}

async function loadPending() {
  try {
    const response = await fetch("/pending.json", { cache: "no-store" });
    if (response.status === 404) {
      pending = [];
      pendingSeen = true;
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (Array.isArray(data)) {
      pending = data;
      pendingSeen = true;
    }
  } catch {
    // Keep the last list. A missed fetch is not an empty mempool.
  }
}

function inscribeHref(height) {
  const text = `${Number(height)}.seal`;
  return `https://unisat.io/inscribe?tab=text&content=${encodeURIComponent(text)}`;
}

const FREE_CAP = 25;
const freeFrom = document.querySelector("#free-from");
const freeCircles = document.querySelector("#free-circles");
const freeFilter = document.querySelector("#free-filter");
const freeFilterToggle = document.querySelector("#free-filter-toggle");
const freeFilterMenu = document.querySelector("#free-filter-menu");
const freeNote = document.querySelector("#free-note");
const freeSummary = document.querySelector("#free-summary");
const freeClear = document.querySelector("#free-clear");
const freeHistory = document.querySelector("#free-history");
let historyScope = (() => {
  try { return localStorage.getItem("seal.inscribe.address") || ""; } catch { return ""; }
})();
const yourInscribe = document.querySelector("#your-inscribe");
const freeList = document.querySelector("#free-list");
const freePrev = document.querySelector("#free-prev");
const freeNext = document.querySelector("#free-next");
const freeInscribe = document.querySelector("#free-inscribe");
const freeSelected = new Set();
const freeBlocks = new Map();
const freeMiss = new Set();
const freeBlockPending = new Set();
const inscribeTray = document.querySelector("#inscribe-tray");
const trayItems = document.querySelector("#tray-items");
const trayCount = document.querySelector("#tray-count");
const trayInscribe = document.querySelector("#tray-inscribe");
const trayClear = document.querySelector("#tray-clear");
let traySeen = 0;
const recentlyTaken = new Map();
let sealsSeen = false;
let pendingSeen = false;
let freePage = 1;
let freeEra = "all";
let freeSpecial = "all";
let freeStart = null;
let freeRowsKey = "";
let freeDraw = 0;
let freeBusy = false;

// The Inscribe selection is remembered across visits, so a user can collect
// several free heights (e.g. bitmaps without a seal) and inscribe them later.
const FREE_KEY = "seal.free";

function saveFreeSelection() {
  try {
    localStorage.setItem(FREE_KEY, JSON.stringify([...freeSelected]));
  } catch {
    // Storage may be unavailable; the selection just won't persist.
  }
}

function loadFreeSelection() {
  try {
    const raw = localStorage.getItem(FREE_KEY);
    if (!raw) return;
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    for (const value of list) {
      const height = Number(value);
      if (Number.isInteger(height) && height >= 0) freeSelected.add(height);
    }
  } catch {
    // Ignore a corrupt value.
  }
}

// Toggle a block in the Inscribe selection (from a bitmap card). It does not
// jump to the Inscribe section: the card shows the selection, the Inscribe box
// keeps a summary, and the choice is remembered across visits.
function toggleFreeHeight(height) {
  const value = Number(height);
  if (!Number.isInteger(value) || value < 0) return;
  if (freeSelected.has(value)) {
    freeSelected.delete(value);
  } else {
    if (freeSelected.size >= FREE_CAP) {
      freeNote.textContent = `Select up to ${FREE_CAP}.`;
      return;
    }
    freeSelected.add(value);
  }
  saveFreeSelection();
  renderFree();
  renderYourWallet();
}

// "Seal your bitmap": a bitmap holder can inscribe the missing seal of the same
// block in one step. Add the height to the selection, then open the confirm
// dialog.
function sealBitmap(height) {
  const value = Number(height);
  if (!Number.isInteger(value) || value < 0) return;
  if (!freeSelected.has(value)) {
    if (freeSelected.size >= FREE_CAP) {
      freeNote.textContent = `Select up to ${FREE_CAP}.`;
      return;
    }
    freeSelected.add(value);
    saveFreeSelection();
    renderFree();
    renderYourWallet();
  }
  openInscribeDialog();
}

loadFreeSelection();

function freePageSize() {
  return window.matchMedia("(max-width: 700px)").matches ? 24 : 25;
}

function inscribeManyHref(heights) {
  const ordered = [...heights].sort((a, b) => a - b);
  if (ordered.length < 2) return inscribeHref(ordered[0]);
  const content = ordered.map((height) => `${height}.seal`).join("\\n");
  const web = `https://unisat.io/inscribe/ordinals?tab=text&textMode=bulk&content=${encodeURIComponent(content)}`;
  const ua = navigator.userAgent || "";
  if (/Android/i.test(ua)) {
    return `intent://${web.slice("https://".length)}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(web)};end`;
  }
  if (/iPhone|iPad|iPod/i.test(ua)) return `x-safari-https://${web.slice("https://".length)}`;
  return web;
}

// Markets with a public web inscribe page. UniSat's prefill is verified; the
// others use a `?text=` prefill that should be checked against each site.
const INSCRIBE_MARKETS = [
  { id: "unisat", name: "UniSat", logo: "https://next-cdn.unisat.space/_/web-v3688/img/favicon.ico" },
  { id: "ordinalswallet", name: "Ordinals Wallet", logo: "https://ordinalswallet.com/icon-512x512.png" },
  { id: "okx", name: "OKX", logo: "https://web3.okx.com/cdn/assets/imgs/441/655A924890DB43CDA7E79F6A9CA93434.png" },
];

function inscribeMarketHref(market, heights) {
  const ordered = [...heights].sort((a, b) => a - b);
  const text = ordered.map((height) => `${height}.seal`).join("\n");
  switch (market) {
    case "ordinalswallet":
      // Ordinals Wallet's inscribe page reads no text parameter, so it opens
      // without a prefill; the user pastes the text.
      return "https://ordinalswallet.com/inscribe";
    case "okx":
      return `https://web3.okx.com/nft/inscription?text=${encodeURIComponent(text)}`;
    case "unisat":
    default:
      return inscribeManyHref(ordered);
  }
}

function takenHeights() {
  const taken = new Set();
  for (const item of made) taken.add(Number(item.height));
  for (const item of pending) {
    if (/^[0-9a-f]{64}$/i.test(item.txid || "")) taken.add(Number(item.height));
  }
  const now = Date.now();
  for (const height of taken) recentlyTaken.set(height, now);
  for (const [height, at] of recentlyTaken) {
    if (now - at > 120000) recentlyTaken.delete(height);
    else taken.add(height);
  }
  return taken;
}

function freeRange() {
  const tip = Number(seenTip) || 0;
  let high = tip;
  let low = 0;
  if (freeEra !== "all") {
    const circles = Number(freeEra);
    if (circles <= 1) low = 4 * 210000;
    else {
      const eraIndex = 5 - circles;
      low = eraIndex * 210000;
      high = Math.min(high, low + 210000 - 1);
    }
  }
  if (freeStart !== null) high = Math.min(high, freeStart);
  return { high, low };
}

function freeSlice() {
  const { high, low } = freeRange();
  const taken = takenHeights();
  const size = freePageSize();
  const skip = (freePage - 1) * size;
  const rows = [];
  let passed = 0;
  let more = false;
  if (high < low) return { rows, more };
  for (let height = high; height >= low; height -= 1) {
    if (taken.has(height)) continue;
    if (freeSpecial !== "all" && !specialTest(freeSpecial, height)) continue;
    if (passed < skip) {
      passed += 1;
      continue;
    }
    if (rows.length === size) {
      more = true;
      break;
    }
    rows.push(height);
  }
  return { rows, more };
}

function storeFreeBlock(block) {
  if (!block || !/^[0-9a-f]{64}$/i.test(block.id || "")) return false;
  const height = Number(block.height);
  const timestamp = Number(block.timestamp);
  const txCount = Number(block.tx_count);
  if (!Number.isFinite(height) || !Number.isFinite(timestamp) || !Number.isFinite(txCount)) return false;
  freeBlocks.set(height, { id: block.id, height, timestamp, tx_count: txCount });
  return true;
}

function knownFreeBlock(height) {
  const cached = freeBlocks.get(height);
  if (cached) return cached;
  const recent = latestBlocks.find((block) => Number(block.height) === height);
  if (!recent || !storeFreeBlock(recent)) return null;
  return freeBlocks.get(height);
}

function freePicture(height) {
  const block = knownFreeBlock(height);
  const image = block ? glyphImage(block) : "";
  return `<span class="free-picture" data-free-picture="${height}">${image}</span>`;
}

function paintFreeSlots(rows) {
  for (const height of rows) {
    const block = knownFreeBlock(height);
    const slot = freeList.querySelector(`[data-free-picture="${height}"]`);
    if (slot && block && !slot.querySelector("img")) slot.innerHTML = glyphImage(block);
  }
}

async function drawFreePictures(rows, draw) {
  const missing = () => rows.filter((height) => !knownFreeBlock(height) && !freeMiss.has(height));
  if (!missing().length) return;
  freeBusy = true;
  try {
    for (let guard = 0; guard < 4 && missing().length && draw === freeDraw; guard += 1) {
      const height = Math.max(...missing());
      try {
        const blocks = await mempoolJson(`/v1/blocks/${height}`, 20000);
        if (Array.isArray(blocks)) for (const block of blocks) storeFreeBlock(block);
      } catch {
        try {
          storeFreeBlock(await blockByHeight(height));
        } catch {
          freeMiss.add(height);
        }
      }
      if (!knownFreeBlock(height)) freeMiss.add(height);
      if (draw !== freeDraw) return;
      paintFreeSlots(rows);
    }
  } finally {
    if (draw === freeDraw) freeBusy = false;
  }
}

// The Inscribe summary: the selected heights as removable chips, plus a Clear
// button. Shown whatever the free list is doing, so a selection made from a
// bitmap card is always visible here.
function renderFreeSummary(count, ordered) {
  if (freeSummary) {
    if (count) {
      freeSummary.hidden = false;
      freeSummary.innerHTML = `<span class="free-summary-label">Selected (${count}):</span> ` +
        ordered.map((h) => `<button type="button" class="free-chip" data-free-remove="${h}" title="Remove">${Number(h).toLocaleString("en-US", { useGrouping: false })} ✕</button>`).join(" ");
    } else {
      freeSummary.hidden = true;
      freeSummary.innerHTML = "";
    }
  }
  if (freeClear) freeClear.hidden = !count;
  if (yourInscribe) {
    yourInscribe.hidden = !count;
    yourInscribe.textContent = `Inscribe selected (${count})`;
  }
}

function renderFree() {
  renderTray();
  const taken = takenHeights();
  const before = freeSelected.size;
  for (const height of freeSelected) {
    if (taken.has(height)) freeSelected.delete(height);
  }
  if (freeSelected.size !== before) saveFreeSelection();
  const count = freeSelected.size;
  const ordered = [...freeSelected].sort((a, b) => a - b);
  renderFreeSummary(count, ordered);
  const tip = Number(seenTip) || 0;
  if (!tip && seenTip !== 0) {
    freeNote.textContent = "The blocks are unreachable.";
    freeList.innerHTML = "";
    freeRowsKey = "";
    freeInscribe.hidden = true;
    return;
  }
  if (!tip) {
    freeNote.textContent = "Reading the blocks…";
    freeList.innerHTML = "";
    freeRowsKey = "";
    freeInscribe.hidden = true;
    return;
  }
  if (!sealsSeen || !pendingSeen) {
    freeNote.textContent = "Reading the seals…";
    freeList.innerHTML = "";
    freeRowsKey = "";
    freeInscribe.hidden = true;
    return;
  }
  const { rows, more } = freeSlice();
  if (!rows.length && freePage > 1) {
    freePage = 1;
    renderFree();
    return;
  }
  const chosen = count ? `${count} of ${FREE_CAP} selected.` : "";
  freeNote.textContent = rows.length ? chosen : chosen ? `${chosen} No free height in this range.` : "No free height in this range.";
  const rowKey = rows.join(",");
  if (rowKey !== freeRowsKey) {
    freeRowsKey = rowKey;
    freeDraw += 1;
    freeList.innerHTML = rows.map((height) => {
      const checked = freeSelected.has(height);
      const disabled = !checked && count >= FREE_CAP;
      return `
        <label class="free-row">
          <input type="checkbox" data-free="${height}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
          ${freePicture(height)}
          <span class="free-name">${Number(height).toLocaleString("en-US", { useGrouping: false })}.seal</span>
        </label>
      `;
    }).join("");
    drawFreePictures(rows, freeDraw);
  } else {
    for (const input of freeList.querySelectorAll("input[data-free]")) {
      const height = Number(input.dataset.free);
      const checked = freeSelected.has(height);
      input.checked = checked;
      input.disabled = !checked && count >= FREE_CAP;
    }
    if (!freeBusy && rows.some((height) => !knownFreeBlock(height))) {
      freeDraw += 1;
      drawFreePictures(rows, freeDraw);
    }
  }
  freePrev.disabled = freePage <= 1;
  freeNext.disabled = !more;
  if (!count) {
    freeInscribe.hidden = true;
    freeInscribe.removeAttribute("href");
    return;
  }
  freeInscribe.hidden = false;
  const href = inscribeManyHref(ordered);
  freeInscribe.href = href;
  if (href.startsWith("http")) {
    freeInscribe.target = "_blank";
    freeInscribe.rel = "noopener noreferrer";
  } else {
    freeInscribe.target = "_self";
    freeInscribe.removeAttribute("rel");
  }
  freeInscribe.textContent = count === 1 ? "Inscribe" : `Inscribe (${count})`;
}

window.matchMedia("(max-width: 700px)").addEventListener("change", () => {
  freePage = 1;
  renderFree();
});

let freeStartTimer = 0;

function applyFreeStart() {
  const typed = freeFrom.value.trim();
  const next = !typed ? null : /^(0|[1-9][0-9]*)$/.test(typed) ? Number(typed) : freeStart;
  if (next === freeStart) return;
  freeStart = next;
  freePage = 1;
  renderFree();
}

freeFrom?.addEventListener("input", () => {
  clearTimeout(freeStartTimer);
  freeStartTimer = setTimeout(applyFreeStart, 350);
});

document.querySelector("#free-form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(freeStartTimer);
  applyFreeStart();
});

function freeEraLabel(value) {
  if (value === "all") return "All";
  return `${value} circle${value === "1" ? "" : "s"}`;
}

function setFreeFilterMenu(open) {
  freeFilterMenu.hidden = !open;
  freeFilterToggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) placeMenu(freeFilterToggle, freeFilterMenu);
}

function paintFreeFilter() {
  const on = freeEra !== "all";
  freeFilterToggle.classList.toggle("on", on);
  freeFilterToggle.setAttribute("aria-pressed", on ? "true" : "false");
  freeFilterToggle.innerHTML = `${freeEraLabel(freeEra)} <span class="caret" aria-hidden="true">▾</span>`;
  for (const item of freeFilterMenu.querySelectorAll("[data-free-era]")) {
    const checked = item.dataset.freeEra === freeEra;
    item.classList.toggle("on", checked);
    item.setAttribute("aria-checked", checked ? "true" : "false");
  }
}

freeFilterToggle?.addEventListener("click", () => setFreeFilterMenu(freeFilterMenu.hidden));

freeCircles?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-free-era]");
  if (!button) return;
  setFreeFilterMenu(false);
  if (button.dataset.freeEra === freeEra) return;
  freeEra = button.dataset.freeEra;
  freePage = 1;
  paintFreeFilter();
  renderFree();
});

document.addEventListener("click", (event) => {
  if (!freeFilter?.contains(event.target)) setFreeFilterMenu(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !freeFilterMenu.hidden) {
    setFreeFilterMenu(false);
    freeFilterToggle.focus();
  }
});

const freeSpecialOpen = document.querySelector("#free-special-open");

function paintFreeSpecialButton() {
  if (!freeSpecialOpen) return;
  const on = freeSpecial !== "all";
  freeSpecialOpen.classList.toggle("on", on);
  freeSpecialOpen.textContent = on ? `Special: ${specialLabel(freeSpecial)}` : "Special";
}

freeSpecialOpen?.addEventListener("click", () => openSpecialDialog("free"));

const recentSpecialOpen = document.querySelector("#recent-special-open");

function paintSpecialButton() {
  if (!recentSpecialOpen) return;
  const on = special !== "all";
  recentSpecialOpen.classList.toggle("on", on);
  recentSpecialOpen.textContent = on ? `Special: ${specialLabel(special)}` : "Special";
}

// Special filters modal: a clean grid of predicate filters for both lists.
const specialDialog = document.querySelector("#special-dialog");
const specialDialogBody = document.querySelector("#special-dialog-body");
let specialContext = "made";
let specialPreviewKey = null;

// Counts for the free range are expensive (the range can be ~1M heights), so
// they are computed once per [low, high] in chunks and cached. The Inscribed
// list is small, so its counts are computed directly.
const specialCountCache = new Map();
const specialCountWaiters = new Map();
let primeSieveLimit = 0;
let primeSieve = null;

function primesUpTo(limit) {
  if (primeSieve && primeSieveLimit >= limit) return primeSieve;
  const sieve = new Uint8Array(limit + 1);
  sieve.fill(1);
  if (limit >= 0) sieve[0] = 0;
  if (limit >= 1) sieve[1] = 0;
  for (let i = 2; i * i <= limit; i += 1) {
    if (!sieve[i]) continue;
    for (let j = i * i; j <= limit; j += i) sieve[j] = 0;
  }
  primeSieve = sieve;
  primeSieveLimit = limit;
  return sieve;
}

function specialCountKey(context) {
  if (context !== "free") return `made:${made.length}`;
  const { high, low } = freeRange();
  return `free:${low}:${high}`;
}

function computeSpecialCounts(context, done) {
  const counts = {};
  const examples = {};
  for (const f of SPECIAL_FILTERS) {
    counts[f.key] = 0;
    examples[f.key] = [];
  }
  const bump = (key, height) => {
    counts[key] += 1;
    if (examples[key].length < 3) examples[key].push(height);
  };
  if (context !== "free") {
    for (const item of made) {
      const height = Number(item.height);
      for (const f of SPECIAL_FILTERS) if (f.test(height)) bump(f.key, height);
    }
    done({ counts, examples });
    return;
  }
  const { high, low } = freeRange();
  if (high < low) {
    done({ counts, examples });
    return;
  }
  const sieve = high >= 2 ? primesUpTo(high) : null;
  let h = low;
  const step = () => {
    const end = Math.min(high, h + 20000 - 1);
    for (; h <= end; h += 1) {
      const s = String(h);
      const L = s.length;
      let rep = L > 1;
      for (let i = 1; i < L; i += 1) { if (s[i] !== s[0]) { rep = false; break; } }
      if (rep) bump("repdigit", h);
      let pal = L > 1;
      for (let i = 0, j = L - 1; i < j; i += 1, j -= 1) { if (s[i] !== s[j]) { pal = false; break; } }
      if (pal) bump("palindrome", h);
      if (L >= 3) {
        let up = true;
        let down = true;
        for (let i = 1; i < L; i += 1) {
          const d = s.charCodeAt(i) - 48;
          const p = s.charCodeAt(i - 1) - 48;
          if (d !== (p + 1) % 10) up = false;
          if (d !== (p + 9) % 10) down = false;
        }
        if (up || down) bump("sequence", h);
      }
      if (L >= 4) {
        let pat = false;
        for (let k = 1; k <= L / 2; k += 1) {
          if (L % k !== 0) continue;
          let ok = true;
          for (let i = k; i < L; i += 1) { if (s[i] !== s[i % k]) { ok = false; break; } }
          if (ok) { pat = true; break; }
        }
        if (pat) bump("pattern", h);
      }
      if (h > 0 && h % 10000 === 0) bump("round", h);
      if (isSquare(h)) bump("square", h);
      if (h > 1 && (h & (h - 1)) === 0) bump("power2", h);
      if (isFibonacci(h)) bump("fibonacci", h);
      if (sieve && sieve[h]) bump("prime", h);
      if (PERFECT_NUMBERS.has(h)) bump("perfect", h);
      if (CONSTANT_HEIGHTS.has(h)) bump("constant", h);
      if (CURIOSITY_HEIGHTS.has(h)) bump("curiosity", h);
    }
    if (h <= high) setTimeout(step, 0);
    else done({ counts, examples });
  };
  step();
}

function requestSpecialCounts(context, callback) {
  if (context !== "free") {
    computeSpecialCounts(context, callback);
    return;
  }
  const key = specialCountKey(context);
  if (specialCountCache.has(key)) {
    callback(specialCountCache.get(key));
    return;
  }
  if (specialCountWaiters.has(key)) {
    specialCountWaiters.get(key).push(callback);
    return;
  }
  specialCountWaiters.set(key, [callback]);
  computeSpecialCounts(context, (data) => {
    specialCountCache.set(key, data);
    const waiters = specialCountWaiters.get(key) || [];
    specialCountWaiters.delete(key);
    for (const cb of waiters) cb(data);
  });
}

// The range counts include taken heights; drop them (and their examples) so the
// numbers match what the Inscribe list can actually offer.
function adjustSpecialCounts(context, data) {
  const counts = { ...data.counts };
  const examples = {};
  for (const f of SPECIAL_FILTERS) examples[f.key] = data.examples[f.key].slice();
  if (context === "free") {
    const { high, low } = freeRange();
    const taken = takenHeights();
    for (const height of taken) {
      if (height < low || height > high) continue;
      for (const f of SPECIAL_FILTERS) {
        if (!f.test(height)) continue;
        counts[f.key] -= 1;
        const index = examples[f.key].indexOf(height);
        if (index >= 0) examples[f.key].splice(index, 1);
      }
    }
  }
  return { counts, examples };
}

let specialTab = "numbers";
let specialInfoOpen = false;

function numericGridHtml(active) {
  const cards = SPECIAL_FILTERS.map((f) => {
    const on = active === f.key || specialPreviewKey === f.key;
    return `<button type="button" class="special-card${on ? " on" : ""}" data-special="${f.key}">
      <span class="special-name">${f.label}</span>
      <span class="special-count" data-special-count="${f.key}">…</span>
      <span class="special-eg">${f.example || ""}</span>
    </button>`;
  }).join("");
  return `<div class="special-grid">${cards}</div>`;
}

function shapeGridHtml(active) {
  const groups = ["Density", "Topology", "Structure", "Symmetry"];
  return groups.map((group) => {
    const cards = SHAPE_FILTERS.filter((f) => f.group === group).map((f) => {
      const key = `shape:${f.key}`;
      const on = active === key || specialPreviewKey === key;
      const matches = shapeMatches(f, made);
      const sample = matches[0] ? shapeOf(matches[0].block.id) : null;
      const icon = shapeIcon(sample ? sample.grid : CANONICAL_SHAPES[f.key]);
      const example = matches.length === 0 ? `<span class="special-example">example</span>` : "";
      return `<button type="button" class="special-card shape-card${on ? " on" : ""}" data-special="${key}">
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

function shapePreviewHtml() {
  if (!specialPreviewKey || !specialPreviewKey.startsWith("shape:")) return "";
  const def = SHAPE_BY_KEY.get(specialPreviewKey.slice(6));
  if (!def) return "";
  const matches = shapeMatches(def, made).slice(0, 3);
  const list = matches.length
    ? matches.map((item) => {
        const shape = shapeOf(item.block.id);
        return `<span class="special-preview-shape">${shapeIcon(shape.grid, 28)}<span class="special-preview-height">${Number(item.height).toLocaleString("en-US", { useGrouping: false })}.seal</span></span>`;
      }).join("")
    : `<span class="special-preview-empty">No match in this list.</span>`;
  return `<div class="special-preview"><span class="special-preview-label">${def.label}</span> ${list}</div>`;
}

function specialDialogHtml(context) {
  const isMade = context !== "free";
  const active = isMade ? special : freeSpecial;
  const showShapes = isMade && specialTab === "shapes";
  const tabs = isMade ? `
    <div class="special-tabs" role="tablist" aria-label="Special filters">
      <button type="button" class="chip${specialTab === "numbers" ? " on" : ""}" data-special-tab="numbers" role="tab" aria-selected="${specialTab === "numbers" ? "true" : "false"}">Numbers</button>
      <button type="button" class="chip${specialTab === "shapes" ? " on" : ""}" data-special-tab="shapes" role="tab" aria-selected="${specialTab === "shapes" ? "true" : "false"}">Shapes</button>
      ${showShapes ? `<button type="button" class="chip special-info-toggle" id="special-info-toggle" aria-expanded="${specialInfoOpen ? "true" : "false"}" aria-label="About shapes">i</button>` : ""}
    </div>` : "";
  const info = showShapes ? `
    <div class="special-info" id="special-info"${specialInfoOpen ? "" : " hidden"}>
      <p><strong>Reading shapes</strong></p>
      <p>Each card is a way to read a seal's picture. The number is how many inscribed seals match.</p>
      <p>When no seal matches yet, the icon is an example of that shape — a future block could produce it.</p>
      <p>Shapes index seals by rarity: rarer shapes have fewer matches.</p>
      <p class="special-info-legend"><span class="special-info-dot real"></span> real seal <span class="special-info-dot example"></span> example</p>
    </div>` : "";
  const grid = showShapes ? shapeGridHtml(active) : numericGridHtml(active);
  const preview = showShapes ? shapePreviewHtml() : (specialPreviewKey
    ? `<div class="special-preview" id="special-preview"><span class="special-preview-label">${specialLabel(specialPreviewKey)}</span> <span class="special-preview-list">…</span></div>`
    : "");
  const apply = specialPreviewKey
    ? `<button type="button" class="inscribe inscribe-primary" id="special-apply">Apply ${specialLabel(specialPreviewKey)}</button>`
    : "";
  return `
    <h3 id="special-dialog-title">Special filters</h3>
    <p class="facts">${showShapes ? "Show only the seals whose picture has a given shape." : "Show only the seals whose block height matches a pattern."}</p>
    ${tabs}
    ${info}
    ${grid}
    ${preview}
    <div class="inscribe-actions">
      ${apply}
      <button type="button" class="chip" data-special="all">Clear</button>
    </div>
  `;
}

function renderSpecialDialog(context) {
  specialDialogBody.innerHTML = specialDialogHtml(context);
  if (context !== "free" && specialTab === "shapes") return;
  requestSpecialCounts(context, (data) => {
    const adjusted = adjustSpecialCounts(context, data);
    for (const f of SPECIAL_FILTERS) {
      const el = specialDialogBody.querySelector(`[data-special-count="${f.key}"]`);
      if (el) el.textContent = adjusted.counts[f.key];
    }
    const previewList = specialDialogBody.querySelector("#special-preview .special-preview-list");
    if (previewList && specialPreviewKey) {
      const list = adjusted.examples[specialPreviewKey] || [];
      previewList.innerHTML = list.length
        ? list.map((height) => `<span class="special-preview-height">${Number(height).toLocaleString("en-US", { useGrouping: false })}.seal</span>`).join(" · ")
        : `<span class="special-preview-empty">${context === "free" ? "No match in this range." : "No match in this list."}</span>`;
    }
  });
}

function applySpecial(key) {
  if (specialContext === "free") {
    freeSpecial = key;
    freePage = 1;
    paintFreeSpecialButton();
    renderFree();
  } else {
    special = key;
    page = 1;
    paintSpecialButton();
    renderMade();
  }
  specialPreviewKey = null;
  specialDialog.close();
}

function openSpecialDialog(context) {
  specialContext = context;
  specialPreviewKey = null;
  specialInfoOpen = false;
  specialTab = context !== "free" && special.startsWith("shape:") ? "shapes" : "numbers";
  renderSpecialDialog(context);
  if (!specialDialog.open) specialDialog.showModal();
  document.querySelector("#special-dialog-close").focus();
}

specialDialogBody?.addEventListener("click", (event) => {
  if (event.target.closest("#special-info-toggle")) {
    specialInfoOpen = !specialInfoOpen;
    const info = specialDialogBody.querySelector("#special-info");
    const toggle = specialDialogBody.querySelector("#special-info-toggle");
    if (info) info.hidden = !specialInfoOpen;
    if (toggle) toggle.setAttribute("aria-expanded", specialInfoOpen ? "true" : "false");
    return;
  }
  const tab = event.target.closest("[data-special-tab]");
  if (tab) {
    specialTab = tab.dataset.specialTab;
    specialPreviewKey = null;
    renderSpecialDialog(specialContext);
    return;
  }
  if (event.target.closest("#special-apply")) {
    applySpecial(specialPreviewKey);
    return;
  }
  const card = event.target.closest("[data-special]");
  if (!card) return;
  const key = card.dataset.special;
  if (key === "all") {
    applySpecial("all");
    return;
  }
  specialPreviewKey = key;
  renderSpecialDialog(specialContext);
});

document.querySelector("#special-dialog-close")?.addEventListener("click", () => specialDialog.close());
specialDialog?.addEventListener("click", (event) => { if (event.target === specialDialog) specialDialog.close(); });
recentSpecialOpen?.addEventListener("click", () => openSpecialDialog("made"));

freePrev?.addEventListener("click", () => {
  if (freePage <= 1) return;
  freePage -= 1;
  renderFree();
});

freeNext?.addEventListener("click", () => {
  freePage += 1;
  renderFree();
});

freeList?.addEventListener("change", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.matches("input[data-free]")) return;
  const height = Number(input.dataset.free);
  if (input.checked) {
    if (freeSelected.size >= FREE_CAP) {
      input.checked = false;
      return;
    }
    freeSelected.add(height);
  } else {
    freeSelected.delete(height);
  }
  saveFreeSelection();
  renderFree();
  renderYourWallet();
});

freeClear?.addEventListener("click", () => {
  freeSelected.clear();
  saveFreeSelection();
  renderFree();
  renderYourWallet();
});

freeHistory?.addEventListener("click", () => openInscribeDialog(true));

freeSummary?.addEventListener("click", (event) => {
  const chip = event.target.closest("[data-free-remove]");
  if (!chip) return;
  freeSelected.delete(Number(chip.dataset.freeRemove));
  saveFreeSelection();
  renderFree();
  renderYourWallet();
});

// "Inscribe" opens the final summary first; the dialog's Inscribe button then
// opens the market dropdown that does the actual inscribe.
freeInscribe?.addEventListener("click", (event) => {
  if (!freeSelected.size) return;
  event.preventDefault();
  openInscribeDialog();
});

// The button next to "Your wallet" opens the same inscribe modal as the
// cards, so the selected heights are reviewed and inscribed in one place.
yourInscribe?.addEventListener("click", () => {
  if (freeSelected.size) openInscribeDialog();
});

// Sticky tray: the current Inscribe selection, visible whenever there is a
// selection (with or without a wallet). It mirrors the cards and the Inscribe
// section; the Inscribe button opens the same modal, so the selection is always
// in view.
function renderTray() {
  if (!inscribeTray) return;
  const ordered = [...freeSelected].sort((a, b) => a - b);
  const show = ordered.length > 0;
  inscribeTray.hidden = !show;
  document.body.classList.toggle("has-tray", show);
  if (!show) {
    traySeen = 0;
    return;
  }
  trayItems.innerHTML = ordered.map((height) => {
    const name = Number(height).toLocaleString("en-US", { useGrouping: false });
    const block = knownFreeBlock(height);
    const picture = block ? glyphImage(block) : "";
    return `<button type="button" class="tray-item" data-tray-remove="${height}" title="Remove ${name}.seal"><span class="tray-glyph">${picture}</span>${name}.seal <span class="tray-x" aria-hidden="true">✕</span></button>`;
  }).join("");
  trayCount.textContent = `${ordered.length} selected`;
  trayInscribe.textContent = ordered.length === 1 ? "Inscribe" : `Inscribe (${ordered.length})`;
  if (ordered.length !== traySeen) {
    inscribeTray.classList.remove("pop");
    void inscribeTray.offsetWidth;
    inscribeTray.classList.add("pop");
    traySeen = ordered.length;
  }
}

trayInscribe?.addEventListener("click", () => {
  if (freeSelected.size) openInscribeDialog();
});

trayClear?.addEventListener("click", () => {
  freeSelected.clear();
  saveFreeSelection();
  renderFree();
  renderYourWallet();
});

trayItems?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-tray-remove]");
  if (!button) return;
  freeSelected.delete(Number(button.dataset.trayRemove));
  saveFreeSelection();
  renderFree();
  renderYourWallet();
  if (inscribeDialog.open) refreshInscribeDialog();
});

// A card's Inscribe button toggles the height in the selection and, when it is
// added, plays the entropy entry in the seal slot. It does not open the modal:
// the tray and the Inscribe section are the visible result, and the modal opens
// from the tray/header Inscribe button.
function toggleSealFromCard(height) {
  const value = Number(height);
  if (!Number.isInteger(value) || value < 0) return;
  if (freeSelected.has(value)) {
    dissolveSealFromCard(value);
    return;
  }
  if (freeSelected.size >= FREE_CAP) {
    freeNote.textContent = `Select up to ${FREE_CAP}.`;
    return;
  }
  freeSelected.add(value);
  saveFreeSelection();
  renderFree();
  renderYourWallet();
  playSealEntropy(value);
}

// Deselect from a card: the seal dissolves back into the hex codes, then the
// height leaves the selection. The card keeps the border until the end.
function dissolveSealFromCard(height) {
  const value = Number(height);
  const card = yourWallet.querySelector(`.wallet-block[data-height="${value}"]`);
  const slot = card?.querySelector(".wb-slot.wb-seal.selected");
  const finish = () => {
    freeSelected.delete(value);
    saveFreeSelection();
    renderFree();
    renderYourWallet();
    if (inscribeDialog.open) refreshInscribeDialog();
  };
  if (!slot || !slot.querySelector("img.glyph")) {
    finish();
    return;
  }
  slot.classList.remove("seal-forming", "assembled");
  slot.classList.add("seal-dissolving");
  const overlay = document.createElement("span");
  overlay.className = "entropy";
  overlay.setAttribute("aria-hidden", "true");
  slot.appendChild(overlay);
  entropyScramble(overlay, () => {
    overlay.classList.add("done");
    setTimeout(finish, 450);
  });
}

// The seal picture assembles from a grid of random hex codes: the codes churn,
// the glyph fades in behind them, then the codes dissolve. The picture is the
// same one glyphSvg draws from the block; if the block is not loaded yet, fetch
// it once and play when it arrives (the label alone shows if it cannot).
// Shared: churn random hex codes in the overlay, then call onDone.
function entropyScramble(overlay, onDone) {
  const chars = "0123456789abcdef";
  const cols = 8;
  const count = 32;
  let frame = 0;
  const total = 16;
  let timer = 0;
  const tick = () => {
    let out = "";
    for (let i = 0; i < count; i += 1) {
      out += chars[(Math.random() * chars.length) | 0];
      if ((i + 1) % cols === 0) out += "\n";
    }
    overlay.textContent = out;
    frame += 1;
    if (frame >= total) {
      clearInterval(timer);
      if (onDone) onDone();
    }
  };
  tick();
  timer = setInterval(tick, 55);
}

// A newly found block in the hero: the seal assembles once from the hex codes,
// pulses with an orange glow, then returns to normal like the other blocks.
function playChainEntropy(slot) {
  if (!slot || !slot.querySelector("img.glyph")) return;
  slot.classList.add("seal-forming");
  const overlay = document.createElement("span");
  overlay.className = "entropy";
  overlay.setAttribute("aria-hidden", "true");
  slot.appendChild(overlay);
  entropyScramble(overlay, () => {
    overlay.classList.add("done");
    slot.classList.add("assembled");
    setTimeout(() => overlay.remove(), 500);
    setTimeout(() => {
      slot.classList.add("wow");
      slot.classList.remove("seal-forming", "assembled");
    }, 560);
  });
}

function playSealEntropy(height) {
  height = Number(height);
  const card = yourWallet.querySelector(`.wallet-block[data-height="${height}"]`);
  const slot = card?.querySelector(".wb-slot.wb-seal");
  if (!slot || !slot.classList.contains("selected")) return;
  const block = knownFreeBlock(height);
  if (!block) {
    if (!freeBlocks.has(height)) {
      blockByHeight(height).then((b) => {
        if (b && storeFreeBlock(b)) playSealEntropy(height);
      }).catch(() => {});
    }
    return;
  }
  slot.classList.add("seal-forming");
  slot.innerHTML = `${glyphImage(block)}<span class="wb-label">${height}.seal</span><span class="entropy" aria-hidden="true"></span>`;
  const overlay = slot.querySelector(".entropy");
  entropyScramble(overlay, () => {
    overlay.classList.add("done");
    slot.classList.add("assembled");
    setTimeout(() => overlay.remove(), 500);
  });
}

function showBlock(block) {
  shownBlock = block;
  const seal = lookupSeal(block.height);
  const rows = seal ? [] : pendingFor(block.height);
  const key = `${block.id}|${seal?.id || ""}|${connected?.id || ""}|${rows.map((item) => `${item.txid}:${item.fee ?? ""}:${item.rate ?? ""}`).join(",")}`;
  if (key === shownKey) {
    renderFree();
    return;
  }
  shownKey = key;
  const name = `${Number(block.height).toLocaleString("en-US", { useGrouping: false })}.seal`;
  const owner = seal?.address
    ? `<p class="holder" title="${escapeText(seal.address)}">${escapeText(shortAddress(seal.address))}</p>`
    : "";
  const inscription = seal
    ? `<a class="seal-id" href="https://ordinals.com/inscription/${encodeURIComponent(seal.id)}" title="${escapeText(seal.id)}">${escapeText(shortId(seal.id))}</a>`
    : "";
  const waiting = seal ? "" : pendingHtml(rows);
  const open = !seal && !rows.length;
  const inscribe = open
    ? `<a class="inscribe" href="${inscribeHref(block.height)}" target="_blank" rel="noopener noreferrer">Inscribe</a>`
    : "";
  const canWallet = !seal && Number(block.height) <= Number(seenTip) && !!connected;
  const inscribeWallet = canWallet
    ? `<button type="button" class="inscribe" data-inscribe="${block.height}">Inscribe with ${escapeText(connected.name || "wallet")}</button>`
    : "";
  stageEl.innerHTML = `
    <div class="stage">
      ${glyphImage(block)}
      <div>
        <p class="only-name">${block.height}.seal</p>
        <p class="facts">${ringLabel(block.height)} · ${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</p>
        ${seal ? `<p class="facts">Inscribed.</p>` : rows.length ? "" : `<p class="facts">Not inscribed.</p>`}
        ${inscribe}
        ${inscribeWallet}
        ${owner}
        ${inscription}
        ${waiting}
      </div>
    </div>
  `;
  resultEl.className = "result";
  if (seal) resultEl.textContent = `${name} is inscribed.`;
  else if (rows.some(hasFee)) resultEl.textContent = `${name} is in the mempool.`;
  else if (rows.length) resultEl.textContent = `${name} is sent.`;
  else resultEl.textContent = `${name} is not inscribed.`;
  renderFree();
}

// Inscribe one height through the wallet: build commit + reveal ourselves, ask
// the wallet only to sign the commit PSBT, save both raw transactions, then
// broadcast. Works with any wallet that can sign a PSBT.
async function inscribeWithWallet(heights, target, onStep) {
  const step = (id, status) => { try { onStep?.(id, status); } catch {} };
  const show = (cls, html) => {
    if (!target) return;
    target.className = cls;
    target.innerHTML = html;
  };
  if (!connected) {
    show("result bad", "Connect a wallet first.");
    return;
  }
  const unique = [...new Set((Array.isArray(heights) ? heights : [heights])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0))];
  if (!unique.length) {
    show("result bad", "Nothing selected.");
    return;
  }
  const texts = unique.map((h) => `${h}.seal`);
  const batch = unique.length > 1;
  const rate = selectedFeeRate();
  show("result", batch ? `Preparing ${unique.length} inscriptions…` : "Preparing the inscription…");
  try {
    const mod = await import("./inscribe.js?v=30");
    const addrs = await getAddresses(connected.id);
    historyScope = addrs.ordinals.address || historyScope;
    try { localStorage.setItem("seal.inscribe.address", historyScope); } catch {}
    if (!/^(bc|tb)1[qp]/i.test(addrs.ordinals.address)) {
      throw new Error("Your wallet has no Taproot (bc1p) or Native Segwit (bc1q) address. Switch the address type and reconnect.");
    }
    const isMainnetAddr = /^(bc1|[13])/i.test(addrs.payment.address);
    if (INSCRIBE_NET === "mainnet" && !isMainnetAddr) {
      throw new Error("Your wallet is on a testnet, but the site is on mainnet. Switch the wallet to mainnet.");
    }
    if (INSCRIBE_NET !== "mainnet" && isMainnetAddr) {
      throw new Error(`Your wallet is on mainnet, but the site is on ${INSCRIBE_NET}. Switch the wallet to ${INSCRIBE_NET}.`);
    }
    show("result", "Reading your coins…");
    // Run the independent reads in parallel so the wait is the slowest one, not
    // their sum. UniSat's available-utxo-data returns only clean coins (no
    // inscriptions) and is much faster than the mempool for big addresses; fall
    // back to the mempool fetch if it is unreachable or empty. UniSat's own
    // wallet list (getDirtyOutpoints) is authoritative and local, so we skip the
    // server-side UniSat proxy for it; other wallets use the proxy.
    const [availUtxos, dirtyRes, bsClean, inscribedRes] = await Promise.all([
      INSCRIBE_NET === "mainnet" ? mod.fetchAvailableUtxos(addrs.payment.address) : Promise.resolve(null),
      Promise.race([
        getDirtyOutpoints(connected.id, { strict: true }).then((set) => ({ ok: true, set })),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out reading the wallet inscriptions.")), 12000)),
      ]),
      INSCRIBE_NET === "mainnet" ? mod.fetchCleanOutpoints(addrs.payment.address) : Promise.resolve(null),
      INSCRIBE_NET === "mainnet"
        ? mod.fetchInscribedOutpoints(addrs.payment.address, { strict: true }).then((set) => ({ ok: true, set }))
        : Promise.resolve({ ok: true, set: new Set() }),
    ]);
    if (!dirtyRes.ok || !inscribedRes.ok) {
      throw new Error("Cannot verify inscription UTXOs (wallet and index checks failed). Aborting to avoid spending inscriptions.");
    }
    const dirtyKeys = new Set([...dirtyRes.set, ...inscribedRes.set]);
    let utxos = availUtxos && availUtxos.length ? availUtxos : await mod.fetchUtxos(addrs.payment.address, INSCRIBE_NET);
    let usingPending = false;
    if (!utxos.length) {
      const all = await mod.fetchUtxos(addrs.payment.address, INSCRIBE_NET, { includeUnconfirmed: true });
      const pending = all.filter((u) => !u.confirmed);
      if (pending.length) {
        utxos = pending;
        usingPending = true;
      }
    }
    if (!utxos.length) {
      throw new Error("No spendable BTC found — your coins are still unconfirmed.");
    }
    let clean = utxos.filter((u) => !dirtyKeys.has(`${u.txid}:${u.vout}`));
    if (bsClean && !usingPending) clean = clean.filter((u) => bsClean.has(`${u.txid}:${u.vout}`));
    if (INSCRIBE_NET === "mainnet" && !usingPending && !(bsClean instanceof Set)) {
      throw new Error("No spendable BTC found — your coins could not be checked for inscriptions.");
    }
    if (!clean.length) throw new Error("No spendable BTC found — your UTXOs carry inscriptions or are still unconfirmed.");
    let cpfp = null;
    if (usingPending) {
      const parent = await mod.fetchTxInfo(clean[0].txid, INSCRIBE_NET);
      cpfp = { parentFee: parent.fee, parentVsize: parent.vsize, targetRate: rate };
      const ok = await confirmCpfp({ parent: clean[0].txid, rate, count: unique.length });
      if (!ok) {
        show("result bad", "Cancelled. Wait for the pending transaction to confirm, or use an address with confirmed BTC.");
        return { cancelled: true };
      }
      show("result", "No confirmed coins: using your pending change with a boosted fee (CPFP)…");
    }

    step("build", "active");
    show("result", batch ? `Building the batch commit (${unique.length} seals)…` : "Building the commit…");
    const plan = await mod.planInscription({
      contents: texts,
      paymentAddress: addrs.payment.address,
      paymentPubkey: addrs.payment.pubkey,
      ordinalsAddress: addrs.ordinals.address,
      feeRate: rate,
      feeSats: INSCRIBE_NET === "mainnet" && SEAL_FEE_ADDRESS
        ? (supportEnabled ? Math.max(SUPPORT_MIN, Math.min(10000000, Number(supportSats) || 0)) : SEAL_FEE_PER_SEAL * unique.length)
        : 0,
      feeAddress: SEAL_FEE_ADDRESS,
      utxos: clean,
      network: INSCRIBE_NET,
      cpfp,
    });
    step("build", "done");

    step("sign", "active");
    show("result", batch ? `Sign one commit for ${unique.length} seals in your wallet…` : "Sign the commit transaction in your wallet…");
    const signed = await signPsbt(connected.id, plan.commitPsbtBase64, {
      address: addrs.payment.address,
      indices: Array.from({ length: plan.inputCount }, (_, i) => i),
      network: INSCRIBE_NET,
    });
    const commit = await mod.finalizeCommit(signed, plan);
    const reveal = await mod.buildReveal(plan, commit.txid);
    step("sign", "done");

    // Save both raw transactions before anything is broadcast.
    step("save", "active");
    mod.savePending({
      ...plan,
      commitTxid: commit.txid,
      commitHex: commit.hex,
      revealTxid: reveal.txid,
      revealHex: reveal.hex,
      heights: unique,
      text: texts.join("\n"),
      wallet: connected.id,
      at: Date.now(),
    });

    const ownerAddress = addrs.ordinals.address;
    const recordInscriptionHistory = () => {
      const now = Date.now();
      unique.forEach((height, index) => {
        mod.addHistory({
          height,
          text: `${height}.seal`,
          commitTxid: commit.txid,
          revealTxid: reveal.txid,
          inscriptionIndex: index,
          address: ownerAddress,
          ownerAddress,
          network: INSCRIBE_NET,
          wallet: connected.id,
          at: now,
        });
      });
    };

    show("result", "Broadcasting…");
    let commitSent = false;
    let historySaved = false;
    try {
      await mod.broadcast(commit.hex, INSCRIBE_NET);
      commitSent = true;
      recordInscriptionHistory();
      historySaved = true;
      await mod.broadcast(reveal.hex, INSCRIBE_NET);
    } catch (error) {
      if (commitSent) {
        if (!historySaved) recordInscriptionHistory();
        renderHistory();
        throw new Error("Commit broadcast succeeded, but reveal failed — retry reveal from Recent Inscriptions below.");
      }
      throw error;
    }
    step("save", "done");
    // The heights are no longer free: drop them from the selection so they do
    // not stay checked and "Inscribe selected" goes away.
    for (const height of unique) freeSelected.delete(height);
    saveFreeSelection();
    renderFree();
    renderYourWallet();
    renderHistory();
    const link = (index) => {
      const id = `${reveal.txid}i${index}`;
      return `<a class="seal-id" href="https://ordinals.com/inscription/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`;
    };
    if (batch) {
      show("result", `${unique.length} seals on their way. First ${link(0)} · last ${link(unique.length - 1)}`);
    } else {
      show("result", `${escapeText(texts[0])} is on its way. ${link(0)}`);
    }
    step("done", "done");
  } catch (error) {
    step("error", "error");
    const reclaim = /No spendable BTC|Not enough balance|inscriptions or are still unconfirmed/i.test(error?.message || "")
      ? ` <button type="button" class="chip reclaim-link" data-open-reclaim>Open Reclaim Sats</button>`
      : "";
    show("result bad", `Could not inscribe: ${escapeText(error.message)}${reclaim}`);
  }
}

async function doInscribe(height) {
  await inscribeWithWallet(height, resultEl);
}

stageEl.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-inscribe]");
  if (!button) return;
  await doInscribe(Number(button.dataset.inscribe));
});

async function paintShown(block) {
  await loadPending();
  showBlock(block);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const typed = heightInput.value.trim();
  if (!/^(0|[1-9][0-9]*)$/.test(typed)) {
    shownBlock = null;
    shownKey = "";
    resultEl.className = "result bad";
    resultEl.textContent = "Invalid height.";
    stageEl.innerHTML = "";
    return;
  }
  resultEl.className = "result";
  resultEl.textContent = "Reading the block…";
  shownKey = "";
  try {
    await paintShown(await blockByHeight(Number(typed)));
  } catch {
    shownBlock = null;
    shownKey = "";
    resultEl.className = "result bad";
    resultEl.textContent = "Height not found.";
    stageEl.innerHTML = "";
  }
});

function ago(unix) {
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - Number(unix));
  if (delta < 60) return `${delta}s ago`;
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  return `${Math.floor(delta / 3600)}h ago`;
}

function formatSats(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US", { useGrouping: false })} sat`;
}

function formatRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate)) return "—";
  if (rate >= 100) return Math.round(rate).toLocaleString("en-US", { useGrouping: false });
  if (rate >= 10) return rate.toFixed(1);
  return rate.toFixed(2);
}

function feeColor(satVb) {
  const t = Math.max(0, Math.min(1, Math.log10(Math.max(Number(satVb) || 0.2, 0.2) / 0.2) / 2.3));
  return `hsl(32 85% ${22 + t * 36}%)`;
}

function feeStack(range) {
  const bands = (Array.isArray(range) ? range : []).slice().reverse();
  const marks = bands.map((rate) => `<i style="background:${feeColor(rate)}"></i>`).join("");
  return `<div class="fee-stack" aria-hidden="true">${marks}</div>`;
}

function waitingBlocks(pending) {
  return pending.slice(0, 4).reverse().map((block, index, list) => {
    const ahead = list.length - 1 - index;
    const name = ahead === 0 ? "Next" : `+${ahead}`;
    return `
      <article class="block wait">
        ${feeStack(block.feeRange)}
        <b>${name}</b>
        <small>${formatSats(block.totalFees)}</small>
        <small>${formatRate(block.medianFee)} sat/vB · ${Number(block.nTx).toLocaleString("en-US", { useGrouping: false })} tx</small>
      </article>
    `;
  }).join("");
}

function paintChain(blocks, pending) {
  const tip = Number(blocks[0]?.height) || 0;
  const firstPaint = seenTip === 0;
  const arrived = !firstPaint && tip > seenTip;
  if (tip) seenTip = tip;
  const waiting = waitingBlocks(pending);
  const mined = blocks.slice(0, 6).map((block, index) => {
    const fresh = arrived && index === 0;
    // Every mined block breathes. The delay staggers them into a wave so they
    // do not pulse in lockstep; the fresh one assembles first, then joins.
    const picture = fresh
      ? `<span class="chain-glyph" data-entropy-height="${block.height}">${glyphImage(block)}</span>`
      : `<span class="chain-glyph wow" style="animation-delay:${(index * 0.35).toFixed(2)}s">${glyphImage(block)}</span>`;
    return `
    <article class="block${fresh ? " arriving" : ""}">
      ${picture}
      <b>${Number(block.height).toLocaleString("en-US", { useGrouping: false })}</b>
      <small>${formatSats(block.extras?.totalFees)}</small>
      <small>${formatRate(block.extras?.medianFee)} sat/vB · ${ago(block.timestamp)}</small>
    </article>
  `;
  }).join("");
  chainEl.innerHTML = `
    <div class="lane waiting">${waiting}</div>
    <div class="gate" aria-hidden="true"></div>
    <div class="lane mined">${mined}</div>
  `;
  if (!gateCentered || arrived) {
    requestAnimationFrame(() => {
      centerGate();
      gateCentered = true;
    });
  }
  chainEl.querySelectorAll("img.glyph").forEach((img) => {
    if (img.complete) return;
    img.addEventListener("load", centerGate, { once: true });
  });
  // A newly found block assembles once from the hex codes; the newest block
  // keeps a slow pulse (set above). Everyone sees it; no wallet needed.
  if (arrived) {
    const slot = chainEl.querySelector("[data-entropy-height]");
    if (slot) playChainEntropy(slot);
  }
}

function paintWaiting(pending) {
  const lane = chainEl.querySelector(".lane.waiting");
  if (lane) lane.innerHTML = waitingBlocks(pending);
}

function dataImage(svg, alt) {
  const compact = svg.replace(/\s+/g, " ").trim();
  const src = `data:image/svg+xml,${encodeURIComponent(compact)}`;
  return `<img class="glyph bitmap" src="${src}" alt="${alt}" width="160" height="160" draggable="false">`;
}



const bitmapByHash = new Map();


async function bitmapValues(hash) {
  if (bitmapByHash.has(hash)) return bitmapByHash.get(hash);
  try {
    const rows = await mempoolJson(`/v1/block/${hash}/summary`, 20000);
    const values = Array.isArray(rows) ? rows.map((tx) => Number(tx.value) || 0) : [];
    bitmapByHash.set(hash, values);
    return values;
  } catch {
    return [];
  }
}



function centerGate() {
  const gate = chainEl.querySelector(".gate");
  if (!gate) return;
  const fits = chainEl.scrollWidth <= chainEl.clientWidth + 1;
  chainEl.style.justifyContent = fits ? "center" : "flex-start";
  if (fits) {
    chainEl.scrollLeft = 0;
    return;
  }
  chainEl.scrollLeft = gate.offsetLeft - (chainEl.clientWidth - gate.offsetWidth) / 2;
}

let latestBlocks = [];
let seenTip = 0;
let gateCentered = false;
let tipBusy = false;

async function recentBlocks() {
  try {
    const blocks = await mempoolJson("/v1/blocks", 20000);
    if (Array.isArray(blocks) && blocks.length) return blocks;
  } catch {
    // fall through to blockstream
  }
  try {
    const rows = await getJson(`${BLOCKSTREAM}/blocks`, 20000);
    if (Array.isArray(rows) && rows.length) return rows.map((block) => ({ ...block, extras: block.extras || {} }));
  } catch {
    // fall through to the last known blocks
  }
  return latestBlocks;
}

async function mempoolBlocks() {
  try {
    return await mempoolJson("/v1/fees/mempool-blocks", 20000);
  } catch {
    return [];
  }
}

async function paintTip() {
  if (tipBusy) return;
  tipBusy = true;
  try {
    const [blocks, pending] = await Promise.all([recentBlocks(), mempoolBlocks()]);
    latestBlocks = blocks;
    const tip = latestBlocks[0]?.height;
    liveEl.textContent = tip ? `latest block ${Number(tip).toLocaleString("en-US", { useGrouping: false })}` : "blocks unreachable";
    const waiting = Array.isArray(pending) ? pending : [];
    paintChain(latestBlocks, waiting);
    renderFree();
    renderSealMap();
  } catch {
    if (!latestBlocks.length) liveEl.textContent = "blocks unreachable";
  } finally {
    tipBusy = false;
  }
}

let sealFile = "";

async function reloadSeals() {
  try {
    const urls = ["/seals.json"];
    let response = null;
    for (const url of urls) {
      try {
        const next = await fetch(url, { cache: "no-store" });
        if (next.ok) {
          response = next;
          break;
        }
      } catch {
        // The next copy of the list is on this machine.
      }
    }
    if (!response) throw new Error("list");
    const text = await response.text();
    sealsSeen = true;
    if (text === sealFile) return;
    sealFile = text;
    await paintMade(JSON.parse(text));
  } catch {
    if (!sealFile) {
      madeState = "failed";
      made = [];
      renderMade();
    }
  }
}

function feeLine(value, label) {
  const rate = Number(value);
  const shown = Number.isFinite(rate) ? Math.round(rate).toLocaleString("en-US", { useGrouping: false }) : "—";
  return `<span><b>${shown}</b><span class="k">${label}</span></span>`;
}

let feesReady = false;
let nextFeeRate = 0;
let feeRates = { fast: 0, halfHour: 0, hour: 0 };
let inscribeFeeMode = (() => { try { return localStorage.getItem("seal.fee.mode") || "fast"; } catch { return "fast"; } })();
let inscribeFeeCustom = (() => { try { return Math.max(1, Number(localStorage.getItem("seal.fee.custom")) || 0); } catch { return 0; } })();
let supportEnabled = false;
let supportSats = 330;
const SUPPORT_MIN = 330;

function selectedFeeRate() {
  const fallback = Math.max(1, Number(nextFeeRate) || 1);
  if (inscribeFeeMode === "custom") {
    return Math.max(1, Math.min(10000, Number(inscribeFeeCustom) || fallback));
  }
  const value = Number(feeRates[inscribeFeeMode]);
  return Math.max(1, Math.min(10000, Number.isFinite(value) && value > 0 ? value : fallback));
}

async function reloadFees() {
  try {
    let fees;
    try {
      fees = await mempoolJson("/v1/fees/recommended", 8000);
    } catch {
      const estimates = await getJson(`${BLOCKSTREAM}/fee-estimates`, 8000);
      const pick = (...targets) => {
        for (const target of targets) {
          const value = Number(estimates[target]);
          if (Number.isFinite(value)) return value;
        }
        return NaN;
      };
      fees = {
        fastestFee: pick("1", "2"),
        halfHourFee: pick("3", "2"),
        hourFee: pick("6", "3"),
      };
    }
    feeRates = {
      fast: Number(fees.fastestFee) || 0,
      halfHour: Number(fees.halfHourFee) || 0,
      hour: Number(fees.hourFee) || 0,
    };
    nextFeeRate = feeRates.fast;
    feesEl.innerHTML = [
      feeLine(fees.fastestFee, "next"),
      feeLine(fees.halfHourFee, "30m"),
      feeLine(fees.hourFee, "1h"),
      `<span class="unit">sat/vB</span>`,
    ].join("");
    feesReady = true;
    updateInscribeFeeChips();
  } catch {
    if (!feesReady) feesEl.textContent = "—";
  }
}

async function refreshFree() {
  await Promise.all([loadPending(), reloadSeals()]);
  renderFree();
}

const LIVE_URLS = [
  "wss://mempool.space/api/v1/ws",
  "wss://mempool.emzy.de/api/v1/ws",
  "wss://mempool.ninja/api/v1/ws",
];
let liveSocket = null;
let liveRetry = 0;
let liveTimer = 0;
let liveAt = 0;
let liveUrlAt = 0;

function liveRefresh() {
  const now = Date.now();
  if (now - liveAt < 2000) return;
  liveAt = now;
  paintTip();
}

function scheduleLive() {
  clearTimeout(liveTimer);
  const delay = Math.min(30000, 1000 * 2 ** Math.min(liveRetry, 5));
  liveTimer = setTimeout(connectLive, delay);
}

function connectLive() {
  if (typeof WebSocket === "undefined" || liveSocket) return;
  let socket;
  try {
    socket = new WebSocket(LIVE_URLS[liveUrlAt]);
  } catch {
    liveUrlAt = (liveUrlAt + 1) % LIVE_URLS.length;
    liveRetry += 1;
    scheduleLive();
    return;
  }
  liveSocket = socket;
  socket.addEventListener("open", () => {
    liveRetry = 0;
    try {
      socket.send(JSON.stringify({ action: "want", data: ["blocks", "mempool-blocks"] }));
    } catch {
      // The poll still keeps the page current.
    }
  });
  socket.addEventListener("message", (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!data) return;
    const pushed = Array.isArray(data.blocks) ? data.blocks[0] : data.block;
    const tip = Number(pushed?.height) || 0;
    if (tip > seenTip) liveRefresh();
  });
  socket.addEventListener("close", () => {
    if (liveSocket === socket) liveSocket = null;
    liveUrlAt = (liveUrlAt + 1) % LIVE_URLS.length;
    liveRetry += 1;
    scheduleLive();
  });
  socket.addEventListener("error", () => {
    try {
      socket.close();
    } catch {
      // The close handler schedules the next try.
    }
  });
}

// --- Wallet: connect an injected Bitcoin wallet and show the seals it holds ---

const walletEl = document.querySelector("#wallet");
const walletConnect = document.querySelector("#wallet-connect");
const walletMenu = document.querySelector("#wallet-menu");
const walletAddress = document.querySelector("#wallet-address");
const walletDisconnect = document.querySelector("#wallet-disconnect");
const walletNote = document.querySelector("#wallet-note");
const yourSection = document.querySelector("#your-section");
const yourWallet = document.querySelector("#your-wallet");
const yourStatus = document.querySelector("#your-status");
const yourPages = document.querySelector("#your-pages");
const yourCopy = document.querySelector("#your-copy");
const yourFilters = document.querySelector("#your-filters");
const yourSelectAll = document.querySelector("#your-select-all");
const walletDialog = document.querySelector("#wallet-dialog");
const walletDrawerClose = document.querySelector("#wallet-drawer-close");
const walletDrawerCopy = document.querySelector("#wallet-drawer-copy");

let connected = null; // { id, name, accounts }
let yourPage = 1;
let yourFilter = "all";
let yourSelectable = []; // bitmap-only heights, for "Select all"
const YOUR_FILTER_LABELS = { all: "All", pairs: "Pairs", bitmaps: "Bitmap only", seals: "Seal only", sale: "For sale", history: "History" };
const YOUR_PAGE_SIZE = 10;

// Market: listings from listings.json, keyed by kind and height (a seal and a
// bitmap of the same block can both be for sale). The card in "Your wallet"
// shows "List seal" / "List bitmap" and opens the list dialog.
let listingsByKey = new Map();
let marketBitmaps = new Map(); // height -> { okx, ow, at }
let marketBitmapsLoading = false;
let marketBitmapsPromise = Promise.resolve();
const marketBitmapsQueue = new Set();
const MARKET_BITMAP_TTL = 60000;

function marketBitmapFresh(height) {
  const entry = marketBitmaps.get(height);
  return Boolean(entry && Date.now() - entry.at < MARKET_BITMAP_TTL);
}

function listingFor(kind, height) {
  return listingsByKey.get(listingKey(kind, height));
}

// Wallet messages (errors, "no wallet") live under the Connect button, not in
// the "Your seals" section, so they are visible on mobile right after tapping.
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
  clearWalletNote();
  if (!connected) {
    walletConnect.hidden = false;
    walletConnect.disabled = false;
    walletConnect.textContent = "Connect wallet";
    walletConnect.classList.remove("soon");
    walletAddress.hidden = true;
    walletAddress.textContent = "";
    walletDisconnect.hidden = true;
    yourSection.hidden = true;
    if (walletDialog.open) walletDialog.close();
    yourBitmaps = new Map();
    yourBitmapsAddress = "";
    if (shownBlock) showBlock(shownBlock);
    renderSealMap();
    return;
  }
  walletConnect.hidden = true;
  walletAddress.hidden = false;
  walletDisconnect.hidden = false;
  yourSection.hidden = false;
  try { localStorage.setItem("seal.inscribe.wallet", connected.id); } catch {}
  const savedAddress = connected.accounts?.[0] || "";
  if (savedAddress) {
    historyScope = savedAddress;
    try { localStorage.setItem("seal.inscribe.address", historyScope); } catch {}
  }
  renderYourWallet();
  renderSealMap();
  renderHistory();
  loadYourBitmaps();
  if (shownBlock) showBlock(shownBlock);
  void scroll;
}

async function openReclaim() {
  if (!connected) {
    showWalletNote("Connect a wallet first.", true);
    return;
  }
  try {
    const mod = await import("./reclaim.js?v=30");
    await mod.openReclaimDialog({ walletId: connected.id, walletName: connected.name, network: INSCRIBE_NET });
  } catch (error) {
    showWalletNote(`Could not open Reclaim Sats: ${error?.message || String(error)}`, true);
  }
}

function openWalletDrawer() {
  if (!connected) return;
  if (!walletDialog.open) walletDialog.showModal();
}

function scrollWalletDrawerTop() {
  const body = walletDialog.querySelector(".wallet-drawer-body");
  if (body) body.scrollTop = 0;
}

function yourSeals() {
  if (!connected) return [];
  const addresses = new Set(connected.accounts);
  return made.filter((item) => addresses.has(item.seal?.address));
}

// One card per block the wallet touches: the seal and the bitmap side by side.
// A block appears if the wallet holds its seal, its bitmap, or both.
function myActiveListings(addresses) {
  return [...listingsByKey.values()].filter((listing) => {
    if (!listing || listing.status === "sold" || listing.status === "cancelled") return false;
    const seller = listing.seller || listing.address || "";
    return addresses.has(seller);
  });
}

function assetPicture(kind, height) {
  if (kind === "seal") {
    const item = made.find((entry) => entry.height === height);
    return item?.block ? glyphImage(item.block) : `<span class="wb-empty">no seal</span>`;
  }
  if (!bitmapSvgByHeight.has(height)) scheduleBitmapSvg(height);
  return bitmapSvgByHeight.has(height)
    ? dataImage(bitmapSvgByHeight.get(height), `${height}.bitmap.svg`)
    : bitmapGlyph(height);
}

function saleEntry(listing) {
  const kind = listing.kind === "bitmap" ? "bitmap" : "seal";
  const height = Number(listing.height);
  const picture = assetPicture(kind, height);
  const badge = listing.psbt ? "" : `<span class="pair-badge">Needs relist</span>`;
  const editAttr = kind === "seal" ? `data-list="${height}"` : `data-list-bitmap="${height}"`;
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
  const txUrl = mempoolTxUrl(entry.network, entry.txid);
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
    renderYourWallet();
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

function renderYourWallet() {
  renderTray();
  if (!connected) return;
  const addresses = new Set(connected.accounts);
  const myListings = myActiveListings(addresses);
  const myHistory = loadHistory().filter((entry) => addresses.has(entry.address) || addresses.has(entry.paymentAddress));
  const mine = yourSeals();
  const heights = new Set();
  for (const item of mine) heights.add(item.height);
  for (const height of yourBitmaps.keys()) heights.add(height);
  const all = [...heights].sort((a, b) => a - b);
  // Classify each block by what the wallet holds: a pair (both), a bitmap only,
  // or a seal only. The filters select one of these.
  const states = all.map((height) => {
    const sealItem = made.find((item) => item.height === height);
    const holdsSeal = Boolean(sealItem && addresses.has(sealItem.seal?.address));
    const holdsBitmap = yourBitmaps.has(height);
    const bitmapAddress = yourBitmaps.get(height)?.address || "";
    const pair = Boolean(holdsSeal && holdsBitmap && sealItem?.seal?.address && sealItem.seal.address === bitmapAddress);
    return { height, holdsSeal, holdsBitmap, pair };
  });
  const pairs = states.filter((s) => s.pair).length;
  const bitmapOnly = states.filter((s) => s.holdsBitmap && !s.holdsSeal).length;
  const sealOnly = states.filter((s) => s.holdsSeal && !s.holdsBitmap).length;
  yourSelectable = states.filter((s) => s.holdsBitmap && !s.holdsSeal).map((s) => s.height);
  updateYourFilters(all.length, pairs, bitmapOnly, sealOnly, myListings.length, myHistory.length);
  if (yourSelectAll) {
    const show = yourFilter === "bitmaps" && yourSelectable.length > 0;
    yourSelectAll.hidden = !show;
    yourSelectAll.textContent = `Select all (${yourSelectable.length})`;
  }
  const list = states.filter((s) => {
    if (yourFilter === "pairs") return s.pair;
    if (yourFilter === "bitmaps") return s.holdsBitmap && !s.holdsSeal;
    if (yourFilter === "seals") return s.holdsSeal && !s.holdsBitmap;
    return true;
  }).map((s) => s.height);
  const sealCount = mine.length;
  const bitmapCount = yourBitmaps.size;
  const who = `${connected.name} · ${shortAddress(connected.accounts[0] || "")}`;
  const parts = [];
  if (sealCount) parts.push(`${sealCount} ${sealCount === 1 ? "seal" : "seals"}`);
  if (bitmapCount) parts.push(`${bitmapCount} ${bitmapCount === 1 ? "bitmap" : "bitmaps"}`);
  const held = parts.length ? parts.join(" · ") : "nothing yet";
  walletAddress.textContent = `${who} · ${held}`;
  yourCopy.innerHTML = `<span class="connected">Connected</span> ${escapeText(who)} — ${held}. Each block shows its seal and its bitmap side by side.`;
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
      const ka = a.kind === "bitmap" ? 1 : 0;
      const kb = b.kind === "bitmap" ? 1 : 0;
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
  if (madeState !== "ready") {
    yourStatus.className = "result";
    yourStatus.textContent = madeState === "failed" ? "Could not read the seal list." : "Reading the list…";
    yourWallet.innerHTML = "";
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  if (!all.length) {
    yourStatus.className = "result";
    yourStatus.textContent = yourBitmapsError
      ? `Could not read your bitmaps: ${yourBitmapsError}`
      : yourBitmapsLoading ? "Reading your bitmaps…" : "No seals or bitmaps in this wallet yet.";
    yourWallet.innerHTML = "";
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  if (!list.length) {
    yourStatus.className = "result";
    yourStatus.textContent = yourFilter === "pairs" ? "No complete pairs in this wallet."
      : yourFilter === "bitmaps" ? "No bitmaps without a seal."
      : yourFilter === "seals" ? "No seals without a bitmap."
      : "Nothing here.";
    yourWallet.innerHTML = "";
    yourPages.hidden = true;
    yourPages.innerHTML = "";
    return;
  }
  yourStatus.className = "result";
  yourStatus.textContent = yourBitmapsError
    ? `Could not read your bitmaps: ${yourBitmapsError}`
    : yourBitmapsLoading ? "Reading the rest of your bitmaps…" : "";
  const pages = Math.max(1, Math.ceil(list.length / YOUR_PAGE_SIZE));
  yourPage = Math.min(Math.max(yourPage, 1), pages);
  const start = (yourPage - 1) * YOUR_PAGE_SIZE;
  const shown = list.slice(start, start + YOUR_PAGE_SIZE);
  // A selected height shows the seal preview, so its block is needed even if
  // the wallet only holds the bitmap. Fetch it once, then repaint.
  for (const height of shown) {
    if (!freeSelected.has(height) || freeBlocks.has(height) || freeBlockPending.has(height)) continue;
    freeBlockPending.add(height);
    blockByHeight(height).then((block) => {
      freeBlockPending.delete(height);
      if (block && storeFreeBlock(block)) renderYourWallet();
    }).catch(() => freeBlockPending.delete(height));
  }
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

function yourPagerHtml(pages) {
  const prev = `<button type="button" class="chip" data-your-page="prev"${yourPage <= 1 ? " disabled" : ""}>Prev</button>`;
  const next = `<button type="button" class="chip" data-your-page="next"${yourPage >= pages ? " disabled" : ""}>Next</button>`;
  const count = `<span class="your-count">${yourPage} / ${pages}</span>`;
  return `${prev}${count}${next}`;
}

// The price as shown on the wallet button, in decimal bitcoin (1 BTC = 1e8
// sats). Up to 5 decimals (0.00001 BTC = 1000 sats), trailing zeros trimmed,
// so it stays on one line. The exact sats price is in the list dialog.
function btcLabel(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  const text = (n / 1e8).toFixed(5).replace(/\.?0+$/, "");
  return `${text} BTC`;
}

// The bitmap's sale action, shared by the wallet card and the seal dialog's
// bitmap panel: List when the wallet holds it, Buy when it is really for sale
// (our market or an external one), and a plain "Not for sale" otherwise. No
// marketplace link is offered when nothing is for sale.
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
  if (bitmapListing) candidates.push({ market: ".seal market", price: Number(bitmapListing.price), href: "/market.html", mine: isMine(bitmapListing.seller) });
  if (markets?.okx?.listed && markets.okx.price) candidates.push({ market: "OKX", price: markets.okx.price, href: `https://web3.okx.com/nft/asset/btc/${encodeURIComponent(markets.okx.id)}`, mine: isMine(markets.okx.seller) });
  if (markets?.satflow?.listed && markets.satflow.price) candidates.push({ market: "Satflow", price: markets.satflow.price, href: `https://www.satflow.com/ordinal/${encodeURIComponent(markets.satflow.id)}`, mine: false });
  if (markets?.unisat?.listed && markets.unisat.price) candidates.push({ market: "UniSat", price: markets.unisat.price, href: `https://unisat.io/inscription/${encodeURIComponent(markets.unisat.id)}`, mine: isMine(markets.unisat.seller) });
  if (markets?.ow?.price) candidates.push({ market: "Ordinals Wallet", price: markets.ow.price, href: `https://ordinalswallet.com/inscription/${encodeURIComponent(markets.ow.id)}`, mine: isMine(markets.ow.seller) });
  candidates.sort((a, b) => a.price - b.price);
  const best = candidates[0];
  // One valid bitmap is one inscription, so one owner. If any market says the
  // seller is this wallet, the bitmap is ours; the other markets are the same
  // inscription listed again, not a second seller.
  const mine = candidates.some((item) => item.mine);
  if (best && !mine) {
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

// The seal's sale action, for the seal panel: List when the wallet holds it,
// Buy when it is listed on the .seal market, and a plain "Not for sale"
// otherwise. Seals trade only on our own market, so there is no external lookup.
function sealActionHtml(height, addresses) {
  const sealItem = made.find((item) => item.height === height);
  const sealListing = listingFor("seal", height);
  const holdsSeal = Boolean(sealItem && addresses.has(sealItem.seal?.address));
  if (holdsSeal) {
    if (sealListing) {
      return `<span class="listed-actions"><span class="list-link listed" title="Listed by you">${btcLabel(sealListing.price)}</span><button type="button" class="list-link" data-list="${height}" title="Edit price">Edit</button></span>`;
    }
    return `<button type="button" class="list-link" data-list="${height}">List</button>`;
  }
  if (sealListing) {
    if (addresses.has(sealListing.seller)) return `<a class="list-link" href="/market.html" title="Your listing">Listed by you</a>`;
    return `<a class="list-link listed" href="/market.html" title="Buy on .seal market">Buy · ${btcLabel(sealListing.price)}</a>`;
  }
  return `<span class="wb-label">Not for sale</span>`;
}

// A block card: the seal on the left, the bitmap on the right. Each slot shows
// what the wallet holds; a missing slot says so. A List button sits under the
// card for each side the wallet holds (seal and/or bitmap).
function walletEntry(height, addresses) {
  const sealItem = made.find((item) => item.height === height);
  const holdsSeal = Boolean(sealItem && addresses.has(sealItem.seal?.address));
  const holdsBitmap = yourBitmaps.has(height);
  const selectedForInscribe = freeSelected.has(height);
  const bitmapAddress = yourBitmaps.get(height)?.address || "";
  // A pair is complete only when one address holds both firsts, not merely
  // when the wallet holds each of them on different addresses.
  const sameOwner = Boolean(holdsSeal && holdsBitmap && sealItem?.seal?.address && sealItem.seal.address === bitmapAddress);
  const sealListing = listingFor("seal", height);
  const sealSellerIsMe = Boolean(sealListing && addresses.has(sealListing.seller));

  let sealSlot;
  if (sealItem) {
    const glyph = sealItem.block ? glyphImage(sealItem.block) : "";
    const state = holdsSeal ? "held" : "elsewhere";
    const label = holdsSeal ? `${height}.seal` : "held elsewhere";
    sealSlot = `<div class="wb-slot wb-seal ${state}" data-seal-height="${height}" tabindex="0" role="button">${glyph}<span class="wb-label">${label}</span></div>`;
  } else {
    const preview = selectedForInscribe ? knownFreeBlock(height) : null;
    sealSlot = preview
      ? `<div class="wb-slot wb-seal none selected">${glyphImage(preview)}<span class="wb-label">${height}.seal</span></div>`
      : `<div class="wb-slot wb-seal none${selectedForInscribe ? " selected" : ""}"><span class="wb-empty">no seal</span><span class="wb-label">not inscribed</span></div>`;
  }

  let bitmapSlot;
  if (holdsBitmap) {
    const picture = bitmapSvgByHeight.has(height)
      ? dataImage(bitmapSvgByHeight.get(height), `${height}.bitmap.svg`)
      : bitmapGlyph(height);
    bitmapSlot = `<div class="wb-slot wb-bitmap held" data-bitmap-height="${height}" tabindex="0" role="button">${picture}<span class="wb-label">${height}.bitmap</span></div>`;
  } else {
    // The bitmap is not in this wallet, but the block still has its picture:
    // draw the real bitmap and say whether it is for sale.
    if (!bitmapSvgByHeight.has(height)) scheduleBitmapSvg(height);
    const picture = bitmapSvgByHeight.has(height)
      ? dataImage(bitmapSvgByHeight.get(height), `${height}.bitmap.svg`)
      : bitmapGlyph(height);
    bitmapSlot = `<div class="wb-slot wb-bitmap elsewhere">${picture}<span class="wb-label">${height}.bitmap</span></div>`;
  }

  const pair = sameOwner
    ? `<button type="button" class="pair-badge pair-badge-btn" data-pair-info="${height}"><span class="pair-complete-icon" aria-hidden="true">i</span> Pair complete</button>`
    : "";
  let note = "";
  if (sameOwner) note = "The first seal and the first bitmap of this block sit on one address — yours.";
  else if (holdsSeal && holdsBitmap) note = "You hold the seal and the bitmap, but on different addresses. A pair is complete only when one address holds both.";
  else if (holdsSeal) note = "You hold the seal. The bitmap is not in this wallet.";
  else if (!sealItem) note = "You hold the bitmap. The seal is not inscribed yet.";
  else if (sealListing && !sealSellerIsMe) note = "You hold the bitmap. The seal is held elsewhere and listed for sale.";
  else note = "You hold the bitmap. The seal is held elsewhere.";

  // One action per side, under its own slot, so the two slots always keep the
  // same size and line up: List when the wallet holds it, Inscribe when the
  // seal is missing, Buy when it is for sale elsewhere.
  let sealAction = "";
  if (holdsSeal) {
    if (sealListing) {
      sealAction = `<span class="listed-actions"><span class="list-link listed" title="Listed by you">${btcLabel(sealListing.price)}</span><button type="button" class="list-link" data-list="${height}" title="Edit price">Edit</button></span>`;
    } else {
      sealAction = `<button type="button" class="list-link" data-list="${height}">List</button>`;
    }
  } else if (!sealItem) {
    const label = selectedForInscribe ? "✓ Selected" : "Inscribe";
    sealAction = `<button type="button" class="list-link${selectedForInscribe ? " selected" : ""}" data-free-add="${height}">${label}</button>`;
  } else if (sealListing && !sealSellerIsMe) {
    sealAction = `<a class="list-link listed" href="/market.html">Buy</a>`;
  }

  let bitmapAction = bitmapActionHtml(height, addresses);

  return `<article class="wallet-block${sameOwner ? " pair" : ""}" data-height="${height}">
    <div class="wb-head"><span class="wb-height">Block ${Number(height).toLocaleString("en-US", { useGrouping: false })}</span>${pair}</div>
    <div class="wb-pair">
      <div class="wb-col">${sealSlot}${sealAction ? `<div class="wb-actions">${sealAction}</div>` : ""}</div>
      <div class="wb-col">${bitmapSlot}${bitmapAction ? `<div class="wb-actions">${bitmapAction}</div>` : ""}</div>
    </div>
    <p class="pair-note">${note}</p>
  </article>`;
}

// Market: read listings.json (via market-lib). Nothing is for sale until the
// file says so.
async function reloadListings() {
  listingsByKey = await loadListings();
  if (connected) renderYourWallet();
  renderSealMap();
}

// Other markets: the server asks OKX and Ordinals Wallet whether a bitmap is
// for sale. The browser cannot call them directly (no CORS on OKX, a 6.6 MB
// escrow file on Ordinals Wallet), so /api/markets/bitmaps answers for us.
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
        renderYourWallet();
      }
    } catch {
      // Do not retry on every render; the next page load tries again.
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

// Diagnostics are gone: the wallet reads one file, so there is nothing to scan.
// --- Your bitmaps: for each connected address, the "N.bitmap" inscriptions it
// holds are kept only if they are the first of their block (checked against
// the block page). A copy that is not the first one is never shown. ---

let yourBitmaps = new Map(); // height -> { id, number, confirmed, address }
let yourBitmapsAddress = "";
let yourBitmapsLoading = false;
let yourBitmapsError = "";
let bitmapSvgByHeight = new Map(); // height -> svg string (the real bitmap picture)
let bitmapTotalsByHeight = new Map(); // height -> sat totals per transaction
let bitmapInfoByHeight = new Map(); // height -> { id, number, confirmed, address } from /api/bitmap


// The real bitmap picture of a block: sat totals per transaction, drawn by
// bitmap.js. The block hash comes from mempool (a plain-text reply, not JSON);
// both lookups are cached.
async function ensureBitmapSvg(height) {
  if (bitmapSvgByHeight.has(height)) return;
  try {
    const hash = (await mempoolText(`/block-height/${height}`, 20000)).trim();
    if (!/^[0-9a-f]{64}$/.test(hash)) return;
    const values = await bitmapValues(hash);
    if (values.length) {
      bitmapSvgByHeight.set(height, bitmapSvg(values));
      bitmapTotalsByHeight.set(height, values);
    }
  } catch {
    // No picture is fine: the card falls back to the plain orange square.
  }
}

// A bitmap the wallet does not hold still has a picture. Fetch it once, then
// repaint the wallet; a failed lookup is not retried on every render.
const bitmapSvgPending = new Set();
const bitmapSvgFailed = new Set();

function scheduleBitmapSvg(height) {
  if (bitmapSvgByHeight.has(height) || bitmapSvgPending.has(height) || bitmapSvgFailed.has(height)) return;
  bitmapSvgPending.add(height);
  ensureBitmapSvg(height).then(() => {
    bitmapSvgPending.delete(height);
    if (bitmapSvgByHeight.has(height)) renderYourWallet();
    else bitmapSvgFailed.add(height);
  }, () => {
    bitmapSvgPending.delete(height);
    bitmapSvgFailed.add(height);
  });
}

// UniSat knows the wallet's inscriptions and their content types locally, so
// it can hand the server just the short text ids to verify (fast path). Other
// wallets return null and the server reads the address itself.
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

// Owned bitmaps of one address: the `{height}.bitmap` inscriptions it holds
// that are the FIRST of their text (the valid bitmap). The server verifies
// this against the on-chain BitmapOCI index (blocks < 840000) and by scanning
// the block (blocks >= 840000), and caches the result per address.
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
    if (data.status === "ready") {
      return Array.isArray(data.bitmaps) ? data.bitmaps : [];
    }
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
  renderYourWallet();
  const found = new Map();
  try {
    for (const address of addresses) {
      for (const bitmap of await ownedBitmaps(address)) {
        found.set(bitmap.height, { id: bitmap.id, number: bitmap.number, confirmed: bitmap.confirmed, address });
      }
      yourBitmaps = found;
      renderYourWallet();
    }
  } catch (error) {
    yourBitmapsError = String(error?.message || error);
  }
  yourBitmaps = found;
  yourBitmapsAddress = addresses.join(",");
  yourBitmapsLoading = false;
  renderYourWallet();
  await Promise.all([...found.keys()].map(ensureBitmapSvg));
  renderYourWallet();
}

// Temporary diagnostic: run `await sealDebugBitmaps()` in the console while the
// wallet is connected to see exactly where the bitmap lookup stops.
window.sealDebugBitmaps = async () => {
  const lines = [];
  const log = (...args) => {
    const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    lines.push(line);
    console.log(line);
  };
  if (!connected) {
    log("not connected");
    return lines.join("\n");
  }
  log("wallet", connected.id, connected.accounts);
  for (const address of connected.accounts) {
    try {
      const response = await fetch(`/api/bitmaps?address=${encodeURIComponent(address)}`);
      const data = await response.json();
      log("api", address, "status", response.status, "state", data.status, "bitmaps", (data.bitmaps || []).length);
      const owned = await ownedBitmaps(address);
      log("owned", owned.length, owned.map((b) => b.height));
    } catch (error) {
      log("error", address, String(error));
    }
  }
  return lines.join("\n");
};

function bitmapGlyph(height) {
  return `<span class="bitmap-glyph" aria-hidden="true"><svg viewBox="0 0 100 100" role="img"><rect x="4" y="4" width="92" height="92" fill="#f7931a"/><text x="50" y="60" text-anchor="middle" font-family="monospace" font-size="26" fill="#1a1206">${height}</text></svg></span>`;
}

// --- Bitmap dialog: the same layout as the seal dialog, for a bitmap. ---

const bitmapDialog = document.querySelector("#bitmap-dialog");
const bitmapDialogBody = document.querySelector("#bitmap-dialog-body");

let bitmapDialogHeight = null;
let bitmapDialogToken = 0;

function bitmapFigureHtml(totals) {
  if (!totals) {
    return `<p class="mono muted">Reading the block's transactions…</p>`;
  }
  if (!totals.length) {
    return `<p class="mono muted">The transactions could not be read.</p>`;
  }
  const sizes = totals.map(logTxSize);
  const count = sizes.length;
  const min = Math.min(...sizes);
  const max = Math.max(...sizes);
  const total = totals.reduce((sum, value) => sum + value, 0);
  const minSats = Math.min(...totals);
  const maxSats = Math.max(...totals);
  const histogram = new Map();
  for (const size of sizes) histogram.set(size, (histogram.get(size) || 0) + 1);
  const spread = [...histogram.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([size, n]) => `${size} ${size === 1 ? "cell" : "cells"} × ${n.toLocaleString("en-US", { useGrouping: false })}`)
    .join(", ");
  const squares = count === 1 ? "1 square" : `${count.toLocaleString("en-US", { useGrouping: false })} squares`;
  const widest = max === 1 ? "1 cell" : `${max} cells`;
  const narrowest = min === 1 ? "1 cell" : `${min} cells`;
  return `
    <p class="mono">${squares}, one for each transaction. The largest is ${widest} wide, the smallest ${narrowest}.</p>
    <p class="mono">Squares by side: ${spread}.</p>
    <p class="mono">The transactions total ${total.toLocaleString("en-US", { useGrouping: false })} sats. The largest carries ${maxSats.toLocaleString("en-US", { useGrouping: false })} sats, the smallest ${minSats.toLocaleString("en-US", { useGrouping: false })}.</p>
    <p class="mono muted">A square's side is ceil(log10(sats)) - 5, at least 1. The squares pack in block order.</p>
  `;
}

function bitmapSealHtml(height, sealItem, sealListing, sellerIsMe) {
  const name = Number(height).toLocaleString("en-US", { useGrouping: false });
  if (!sealItem) {
    return `
      <p class="mono muted">The ${name}.seal is not inscribed yet.</p>
      <div class="twin-actions"><button type="button" class="chip" data-free-add="${height}">Inscribe ${name}.seal</button></div>
    `;
  }
  const seal = sealItem.seal || {};
  const picture = sealItem.block ? glyphImage(sealItem.block) : "";
  const inscription = seal.id
    ? linkLine(`https://ordinals.com/inscription/${encodeURIComponent(seal.id)}`, seal.id)
    : "";
  const owner = seal.address
    ? linkLine(`https://mempool.space/address/${encodeURIComponent(seal.address)}`, seal.address)
    : "";
  const lines = [`<p class="mono">The first ${name}.seal is the seal of this block.</p>`];
  if (inscription) lines.push(`<p class="mono muted">${inscription}</p>`);
  if (owner) lines.push(`<p class="mono muted">${owner}</p>`);
  if (sealListing) lines.push(`<p class="mono muted">${sellerIsMe ? "Listed by you" : "For sale"}${sealListing.price ? ` · ${btcLabel(sealListing.price)}` : ""}.</p>`);
  const actions = [`<button type="button" class="chip" data-open-seal="${height}">Open seal</button>`];
  if (sealListing) actions.push(`<a class="chip" href="/market.html">Seal market</a>`);
  return `
    ${picture}
    <h3>${name}.seal</h3>
    ${lines.join("")}
    <div class="twin-actions">${actions.join("")}</div>
  `;
}

function bitmapDialogHtml(height, block, totals, failed, withTwin = true) {
  const bitmap = yourBitmaps.get(height) || bitmapInfoByHeight.get(height);
  const addresses = new Set(connected?.accounts || []);
  const sealItem = made.find((item) => item.height === height);
  const sealListing = listingFor("seal", height);
  const sellerIsMe = Boolean(sealListing && addresses.has(sealListing.seller));
  const picture = bitmapSvgByHeight.has(height)
    ? dataImage(bitmapSvgByHeight.get(height), `${height}.bitmap.svg`)
    : bitmapGlyph(height);
  const txid = /^[0-9a-f]{64}i\d+$/i.test(bitmap?.id || "") ? bitmap.id.slice(0, 64) : "";
  const inscription = bitmap?.id
    ? linkLine(`https://ordinals.com/inscription/${encodeURIComponent(bitmap.id)}`, bitmap.id)
    : "The inscription id could not be read.";
  const ownerAddress = bitmap?.address || "";
  const owner = ownerAddress
    ? linkLine(`https://mempool.space/address/${encodeURIComponent(ownerAddress)}`, ownerAddress)
    : "The holder is not in the list.";
  const transaction = txid
    ? linkLine(`https://mempool.space/tx/${txid}`, txid)
    : "The transaction is not in the id.";
  const number = Number(bitmap?.number) > 0 ? Number(bitmap.number).toLocaleString("en-US", { useGrouping: false }) : "";
  const confirmed = Number(bitmap?.confirmed) > 0 ? Number(bitmap.confirmed).toLocaleString("en-US", { useGrouping: false }) : "";
  const identity = `
    <p class="mono">${inscription}</p>
    ${number ? `<p class="mono muted">Inscription ${number}</p>` : ""}
    ${confirmed ? `<p class="mono muted" data-confirmed="${bitmap.confirmed}">Confirmed in block ${confirmed}</p>` : ""}
  `;
  // The note is about the two firsts, not about the connected wallet: it only
  // says "held elsewhere" when the seal and the bitmap really sit on different
  // addresses. When they match, the pair is complete.
  const sealAddress = sealItem?.seal?.address || "";
  const bitmapAddress = bitmap?.address || "";
  let pair = "";
  if (!sealItem) {
    pair = `<p class="pair-note">The ${height}.seal is not inscribed yet. Only the first inscription of the text is the seal.</p>`;
  } else if (sealAddress && bitmapAddress && sealAddress !== bitmapAddress) {
    pair = sealListing
      ? `<p class="pair-note">The ${height}.seal is held elsewhere and listed for sale.</p>`
      : `<p class="pair-note">The ${height}.seal is held elsewhere.</p>`;
  }
  const bitmapAction = `<div class="wb-actions">${bitmapActionHtml(height, addresses)}</div>`;
  const head = block
    ? `
        <p class="facts">${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</p>
        <p class="facts">${blockClock(block.timestamp)}</p>
      `
    : `<p class="facts">${failed ? "The block could not be read, so the picture is missing." : "Reading the block…"}</p>`;
  const hash = block
    ? linkLine(`https://mempool.space/block/${encodeURIComponent(block.id)}`, block.id)
    : "The block could not be read.";
  const top = withTwin
    ? `<div class="seal-dialog-top seal-dialog-pair">
        <div class="pair-face">
          ${picture}
          <h3 id="bitmap-dialog-title">${height}.bitmap</h3>
          ${head}
          ${bitmapAction}
        </div>
        <div class="pair-face">
          ${bitmapSealHtml(height, sealItem, sealListing, sellerIsMe)}
        </div>
      </div>`
    : `<div class="seal-dialog-top">
        ${picture}
        <div>
          <h3 id="bitmap-dialog-title">${height}.bitmap</h3>
          ${head}
          ${bitmapAction}
        </div>
      </div>`;
  return `
    ${top}
    ${pair}
    <h4>Owner</h4>
    <p class="mono">${owner}</p>
    <h4>Inscription</h4>
    ${identity}
    <h4>Transaction</h4>
    <p class="mono">${transaction}</p>
    <p class="mono muted">This transaction inscribed the text.</p>
    <h4>Block</h4>
    <p class="mono">${hash}</p>
    <p class="mono muted">The squares are drawn from the sat totals of the block's transactions.</p>
    <h4>The bitmap</h4>
    ${bitmapFigureHtml(totals)}
  `;
}

function applyConfirmedClock(root) {
  const slot = root.querySelector("[data-confirmed]");
  const confirmed = Number(slot?.dataset.confirmed);
  if (!slot || !Number.isInteger(confirmed) || confirmed <= 0) return;
  confirmedClock(confirmed).then((clock) => {
    if (!slot.isConnected) return;
    slot.textContent = `Confirmed in block ${confirmed.toLocaleString("en-US", { useGrouping: false })}, ${clock}`;
  }).catch(() => {});
}

function applyBitmapConfirmedClock() {
  applyConfirmedClock(bitmapDialogBody);
}

function openBitmapDialog(height) {
  if (!yourBitmaps.has(height)) return;
  bitmapDialogHeight = height;
  const token = ++bitmapDialogToken;
  bitmapDialogBody.innerHTML = bitmapDialogHtml(height, null, null, false);
  applyBitmapConfirmedClock();
  if (!bitmapDialog.open) bitmapDialog.showModal();
  document.querySelector("#bitmap-dialog-close").focus();
  const paint = (block, totals, failed) => {
    if (token !== bitmapDialogToken || !bitmapDialog.open) return;
    bitmapDialogBody.innerHTML = bitmapDialogHtml(height, block, totals, failed);
    applyBitmapConfirmedClock();
  };
  blockByHeight(height).then(async (block) => {
    const cached = bitmapTotalsByHeight.get(height) || null;
    paint(block, cached, false);
    if (cached) return;
    try {
      const values = await bitmapValues(block.id);
      if (values.length) bitmapTotalsByHeight.set(height, values);
      paint(block, values, false);
    } catch {
      paint(block, [], false);
    }
  }).catch(() => {
    paint(null, null, true);
  });
}

bitmapDialog.addEventListener("close", () => {
  bitmapDialogHeight = null;
  bitmapDialogToken += 1;
});

bitmapDialog.addEventListener("click", (event) => {
  if (event.target === bitmapDialog) bitmapDialog.close();
});

document.querySelector("#bitmap-dialog-close").addEventListener("click", () => {
  bitmapDialog.close();
});

bitmapDialogBody.addEventListener("click", (event) => {
  const listButton = event.target.closest("[data-list-bitmap]");
  if (listButton) {
    bitmapDialog.close();
    openListDialog("bitmap", Number(listButton.dataset.listBitmap));
    return;
  }
  const openSealButton = event.target.closest("[data-open-seal]");
  if (openSealButton) {
    bitmapDialog.close();
    openSeal(Number(openSealButton.dataset.openSeal));
    return;
  }
  const freeButton = event.target.closest("[data-free-add]");
  if (freeButton) {
    bitmapDialog.close();
    sealBitmap(Number(freeButton.dataset.freeAdd));
  }
});


// --- Inscribe dialog: the final summary before inscribing the selection. ---

// CPFP confirmation: when the payment address has only pending coins, the
// commit spends them and pays a boosted fee. Ask the user first.
const cpfpDialog = document.querySelector("#cpfp-dialog");
const cpfpBody = document.querySelector("#cpfp-body");
let cpfpResolve = null;

function confirmCpfp({ parent, rate, count }) {
  return new Promise((resolve) => {
    cpfpResolve = resolve;
    cpfpBody.innerHTML = `
      <div class="seal-dialog-top">
        <div>
          <h3 id="cpfp-title">Use pending coins?</h3>
          <p class="facts">No confirmed coins in this address. You have pending change from a recent transaction.</p>
        </div>
      </div>
      <p class="facts">We can spend that pending change now and pay a higher commit fee (CPFP) so the pending transaction and the commit confirm together. Your wallet will show the exact fee before you sign.</p>
      <p class="facts">Target fee rate: ${rate} sat/vB · ${count} inscription${count === 1 ? "" : "s"} · parent ${escapeText(shortId(parent))}</p>
      <div class="inscribe-actions">
        <button type="button" class="inscribe inscribe-primary" id="cpfp-use">Use pending coins</button>
        <button type="button" class="chip" id="cpfp-wait">Wait</button>
      </div>
    `;
    if (!cpfpDialog.open) cpfpDialog.showModal();
    document.querySelector("#cpfp-close").focus();
  });
}

function closeCpfp(result) {
  const resolve = cpfpResolve;
  cpfpResolve = null;
  if (cpfpDialog.open) cpfpDialog.close();
  if (resolve) resolve(result);
}

cpfpDialog.addEventListener("click", (event) => {
  if (event.target === cpfpDialog) closeCpfp(false);
});
cpfpDialog.addEventListener("close", () => {
  if (cpfpResolve) {
    const resolve = cpfpResolve;
    cpfpResolve = null;
    resolve(false);
  }
});
document.querySelector("#cpfp-close").addEventListener("click", () => closeCpfp(false));
cpfpBody.addEventListener("click", (event) => {
  if (event.target.closest("#cpfp-use")) { closeCpfp(true); return; }
  if (event.target.closest("#cpfp-wait")) closeCpfp(false);
});

const inscribeDialog = document.querySelector("#inscribe-dialog");
const inscribeDialogBody = document.querySelector("#inscribe-dialog-body");
let inscribeDialogHeights = [];

function inscribeDialogHtml(heights) {
  const ordered = [...heights].sort((a, b) => a - b);
  const count = ordered.length;
  const list = ordered.map((h) => {
    const name = Number(h).toLocaleString("en-US", { useGrouping: false });
    return `<li class="inscribe-item"><span>${name}.seal</span><button type="button" class="inscribe-remove" data-inscribe-remove="${h}" title="Remove ${name}.seal" aria-label="Remove ${name}.seal">✕</button></li>`;
  }).join("");
  const marketOptions = INSCRIBE_MARKETS.map(
    (market) =>
      `<a class="market-option" role="menuitem" href="${inscribeMarketHref(market.id, ordered)}" target="_blank" rel="noopener noreferrer"><span class="market-logo"><img src="${market.logo}" alt="" loading="lazy" onerror="this.remove()"></span>${market.name}</a>`
  ).join("");
  const marketBlock = `<div class="inscribe-market">
          <button type="button" class="inscribe inscribe-outline" id="inscribe-dialog-markets" aria-haspopup="true" aria-expanded="false">Link Web <span class="caret" aria-hidden="true">▾</span></button>
          <div class="market-menu" id="inscribe-market-menu" role="menu" hidden>${marketOptions}</div>
        </div>`;
  const walletLogo = (() => {
    const provider = allWallets().find((w) => w.id === connected?.id);
    if (!provider) return "";
    return `<span class="wallet-logo" style="background:${provider.color}"><span class="wallet-mark">${provider.mark || ""}</span><img src="${provider.logo}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-logo');this.remove()"></span>`;
  })();
  const walletName = (() => {
    const name = String(connected?.name || "wallet");
    return /wallet\s*$/i.test(name) ? name : `${name} Wallet`;
  })();
  const walletShort = (() => {
    const name = String(connected?.name || "your wallet");
    return name.replace(/\s*wallet\s*$/i, "") || "your wallet";
  })();
  const walletAddress = shortAddress(connected?.accounts?.[0] || "");
  const action = connected
    ? `<button type="button" class="inscribe inscribe-with inscribe-primary" id="inscribe-dialog-wallet" data-heights="${ordered.join(",")}" title="Inscribe with ${escapeText(walletName)}${walletAddress ? " · " + escapeText(walletAddress) : ""}">${walletLogo}<span class="inscribe-wallet-name">${escapeText(walletName)}</span><span class="inscribe-arrow" aria-hidden="true">→</span></button>${marketBlock}`
    : `<button type="button" class="inscribe inscribe-outline" id="inscribe-dialog-connect">Connect wallet</button>${marketBlock}`;
  const feeRow = connected ? (() => {
    const presets = [["fast", "Fast", feeRates.fast], ["halfHour", "30m", feeRates.halfHour], ["hour", "1h", feeRates.hour]];
    const chips = presets.map(([key, label, value]) => `<button type="button" class="chip${inscribeFeeMode === key ? " on" : ""}" data-fee-mode="${key}">${label} ${value || "—"}</button>`).join("");
    const customValue = inscribeFeeCustom || feeRates.halfHour || 1;
    return `<div class="inscribe-fee" role="group" aria-label="Fee rate">
      <span class="inscribe-fee-label">Fee</span>
      ${chips}
      <label class="chip fee-custom-chip${inscribeFeeMode === "custom" ? " on" : ""}"><span class="fee-custom-box"><input type="number" id="fee-custom" min="1" max="10000" step="0.1" value="${customValue}" data-fee-custom></span> <span class="fee-custom-unit">sat/vB</span></label>
    </div>`;
  })() : "";
  const feeNote = connected && INSCRIBE_NET === "mainnet" && SEAL_FEE_ADDRESS && SEAL_FEE_PER_SEAL > 0 && count
    ? `<p class="facts">Protocol fee: ${SEAL_FEE_PER_SEAL} sats per seal · ${count * SEAL_FEE_PER_SEAL} sats total.</p>`
    : "";
  const supportRow = connected && INSCRIBE_NET === "mainnet" && SEAL_FEE_ADDRESS
    ? `<div class="inscribe-support" role="group" aria-label="Support Seal Protocol">
      <label class="chip support-toggle-chip${supportEnabled ? " on" : ""}"><input type="checkbox" id="support-toggle" data-support-toggle${supportEnabled ? " checked" : ""}> <span>Support Seal Protocol</span></label>
      <label class="chip"><input type="number" id="support-sats" min="${SUPPORT_MIN}" max="10000000" step="10" value="${Math.max(SUPPORT_MIN, Number(supportSats) || SUPPORT_MIN)}" data-support-sats${supportEnabled ? "" : " disabled"}> <span>sats</span></label>
      <button type="button" class="chip chip-mini" data-support-preset="1000">1k</button>
      <button type="button" class="chip chip-mini" data-support-preset="5000">5k</button>
      <button type="button" class="chip chip-mini" data-support-preset="10000">10k</button>
      <span class="support-hint">min ${SUPPORT_MIN} sats</span>
    </div>`
    : "";
  const heading = count
    ? (count === 1
        ? `Inscribe ${Number(ordered[0]).toLocaleString("en-US", { useGrouping: false })}.seal`
        : `Inscribe ${count} seals`)
    : "Recent inscriptions";
  const previewBlock = count ? knownFreeBlock(ordered[0]) : null;
  const previewGlyph = previewBlock ? glyphImage(previewBlock) : "";
  const previewGlyphs = ordered.map((h) => {
    const block = knownFreeBlock(h);
    return block ? glyphImage(block) : "";
  }).join("");
  const previewText = count === 1
    ? `${Number(ordered[0]).toLocaleString("en-US", { useGrouping: false })}.seal`
    : (count ? `${count} seals` : "");
  const postage = 546 * Math.max(1, count);
  const rate = selectedFeeRate();
  const estVsize = 354 + Math.max(0, count - 1) * 70;
  const estFee = Math.round(estVsize * rate);
  const netFeeLabel = `~${estFee.toLocaleString("en-US")} sats (${rate} sat/vB)`;
  const protocolFeeLabel = INSCRIBE_NET === "mainnet" && SEAL_FEE_ADDRESS && SEAL_FEE_PER_SEAL > 0
    ? `${count * SEAL_FEE_PER_SEAL} sats`
    : "0 sats (0%)";
  const previewStatus = connected ? "AWAITING WALLET SIGNATURE" : "CONNECT WALLET";
  const steps = [
    ["build", "Build Taproot commit + reveal in browser"],
    ["sign", `Sign PSBT in ${escapeText(walletShort)} (keys never leave wallet)`],
    ["save", "Save reveal locally & broadcast to Bitcoin"],
  ].map(([id, label]) => `<li data-step="${id}"><span class="step-ico" aria-hidden="true"></span><span class="step-label">${label}</span></li>`).join("");
  return `
    <div class="inscribe-studio">
      <div class="inscribe-studio-head">
        <span class="inscribe-kicker"><span class="dot" aria-hidden="true"></span> 1-CLICK ON-SITE INSCRIPTION</span>
        <h3 id="inscribe-dialog-title">${heading}</h3>
      </div>
      <div class="inscribe-studio-grid">
        <div class="inscribe-studio-left">
          <div class="inscribe-summary">
            <div class="inscribe-sum-row"><span>Inscription Text</span><b>${count === 1 ? escapeText(previewText) : `${count} seals`}</b></div>
            <div class="inscribe-sum-row"><span>Protocol / Service Fee</span><b>${protocolFeeLabel}</b></div>
            <div class="inscribe-sum-row"><span>Inscription Postage</span><b>${postage.toLocaleString("en-US")} sats</b></div>
            <div class="inscribe-sum-row"><span>Bitcoin Network Fee</span><b id="inscribe-net-fee">${netFeeLabel}</b></div>
          </div>
          ${count > 1 ? `<ul class="inscribe-list">${list}</ul>` : ""}
          ${count ? `<ul class="inscribe-steps" id="inscribe-steps">${steps}</ul>` : ""}
          <p class="inscribe-progress" id="inscribe-dialog-progress" hidden></p>
          <p class="result" id="inscribe-dialog-status" role="status"></p>
          ${feeRow}
          ${feeNote}
          ${supportRow}
          ${count ? `<div class="inscribe-actions">
            ${action}
            <button type="button" class="chip" id="inscribe-dialog-cancel">Cancel</button>
          </div>` : ""}

        </div>
        <div class="inscribe-studio-right">
          <div class="inscribe-preview" id="inscribe-preview">
            <div class="inscribe-preview-glyph">
              <div class="inscribe-preview-stage${count > 1 ? " is-grid" : ""}" id="inscribe-preview-stage">
                ${count > 1 ? `<div class="inscribe-preview-grid">${previewGlyphs}</div>` : previewGlyph}
                <span class="entropy" id="inscribe-preview-entropy" aria-hidden="true"></span>
              </div>
              <svg class="inscribe-preview-ring" id="inscribe-preview-ring" viewBox="0 0 100 100" aria-hidden="true">
                <circle class="ring-track" cx="50" cy="50" r="47"></circle>
                <circle class="ring-fill" cx="50" cy="50" r="47"></circle>
              </svg>
            </div>
            <div class="inscribe-preview-text">${escapeText(previewText)}</div>
            <div class="inscribe-preview-status" id="inscribe-preview-status">${previewStatus}</div>
            <div class="inscribe-flow" id="inscribe-flow" aria-hidden="true">
              <span class="flow-node" data-flow="commit">COMMIT</span>
              <span class="flow-link"><span class="flow-link-fill"></span></span>
              <span class="flow-node" data-flow="reveal">REVEAL</span>
            </div>
          </div>
        </div>
      </div>
      <div class="inscribe-trust" aria-label="How it works">
        <span>Non-custodial PSBT</span>
        <span>100% client-side</span>
        <span>Pre-signed reveal</span>
        <span>UTXO-safe</span>
      </div>
      <div id="inscribe-dialog-receipt" hidden></div>
      <div id="inscribe-dialog-history"></div>
    </div>
  `;
}

// Live network-fee estimate in the inscribe studio (updates with the fee rate).
function showInscribeReceipt(html) {
  const box = document.querySelector("#inscribe-dialog-receipt");
  if (!box) return;
  box.hidden = !html;
  box.innerHTML = html || "";
}

function finishInscribedBar() {
  document.querySelectorAll("[data-inscribe-remove]").forEach((node) => node.remove());
  const walletButton = document.querySelector("#inscribe-dialog-wallet");
  const row = walletButton?.parentElement;
  if (walletButton) walletButton.hidden = true;
  document.querySelector("#inscribe-dialog-cancel")?.setAttribute("hidden", "");
  if (row && !row.querySelector("#inscribe-more")) {
    row.insertAdjacentHTML("beforeend", `<button type="button" class="chip" id="inscribe-more">Inscribe more</button><button type="button" class="chip" id="inscribe-done">Done</button>`);
  }
}

function updateInscribeFeeEstimate() {
  const el = inscribeDialogBody.querySelector("#inscribe-net-fee");
  if (!el) return;
  const count = inscribeDialogHeights.length || 1;
  const rate = selectedFeeRate();
  const estVsize = 354 + Math.max(0, count - 1) * 70;
  const estFee = Math.round(estVsize * rate);
  el.textContent = `~${estFee.toLocaleString("en-US")} sats (${rate} sat/vB)`;
}

// Keep the Fast/30m/1h chips in sync with the live fee rates while the dialog is open.
function updateInscribeFeeChips() {
  const dialog = document.querySelector("#inscribe-dialog");
  if (!dialog || !dialog.open) return;
  const labels = { fast: "Fast", halfHour: "30m", hour: "1h" };
  for (const button of dialog.querySelectorAll("[data-fee-mode]")) {
    const key = button.dataset.feeMode;
    const value = feeRates[key];
    button.textContent = `${labels[key] || key} ${value || "—"}`;
  }
  updateInscribeFeeEstimate();
}

// Wallet picker shown inside the inscribe dialog when no wallet is connected, so
// the choice appears where the user clicked instead of under the header button.
function inscribeWalletPickerHtml(heights, note = "") {
  const wallets = availableWallets();
  const buttons = wallets
    .map((w) => `<button type="button" class="chip" data-inscribe-wallet="${w.id}"><span class="wallet-logo" style="background:${w.color}"><span class="wallet-mark">${w.mark || ""}</span><img src="${w.logo}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-logo');this.remove()"></span>${w.name}</button>`)
    .join("");
  return `
    <h3 id="inscribe-dialog-title">Connect a wallet</h3>
    <p class="facts">Choose the wallet to inscribe with.</p>
    ${note ? `<p class="facts on">${escapeText(note)}</p>` : ""}
    ${wallets.length ? `<div class="inscribe-actions">${buttons}</div>` : `<p class="facts on">No wallet detected. Install UniSat, Xverse, or OKX and reload.</p>`}
    <div class="inscribe-actions">
      <button type="button" class="chip" id="inscribe-dialog-cancel">Cancel</button>
    </div>
  `;
}

function openInscribeDialog(allowEmpty = false) {
  const ordered = [...freeSelected].sort((a, b) => a - b);
  if (!ordered.length && !allowEmpty) return;
  supportEnabled = false;
  inscribeDialogHeights = ordered;
  inscribeDialog.classList.toggle("inscribe-studio-dialog", ordered.length > 0);
  inscribeDialogBody.innerHTML = inscribeDialogHtml(ordered);
  if (!inscribeDialog.open) inscribeDialog.showModal();
  import("./inscribe.js?v=30").then((mod) => mod.preload?.()).catch(() => {});
  renderHistory();
  document.querySelector("#inscribe-dialog-close").focus();
}

// Rebuild the modal from the current selection, so removing a height updates
// the list and the button live. With nothing left it shows the history view.
function refreshInscribeDialog() {
  const ordered = [...freeSelected].sort((a, b) => a - b);
  inscribeDialogHeights = ordered;
  inscribeDialog.classList.toggle("inscribe-studio-dialog", ordered.length > 0);
  inscribeDialogBody.innerHTML = inscribeDialogHtml(ordered);
  renderHistory();
}

// The market dropdown in the inscribe dialog: a fixed menu placed next to the
// button (the dialog scrolls, so an absolute menu would be clipped).
function inscribeMarketMenuEl() {
  return inscribeDialogBody.querySelector("#inscribe-market-menu");
}

function placeInscribeMarketMenu() {
  const button = inscribeDialogBody.querySelector("#inscribe-dialog-markets");
  const menu = inscribeMarketMenuEl();
  if (!button || !menu || menu.hidden) return;
  const rect = button.getBoundingClientRect();
  const margin = 8;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const maxLeft = window.innerWidth - width - margin;
  const left = Math.max(margin, Math.min(rect.left, maxLeft));
  const below = rect.bottom + 6;
  const above = rect.top - height - 6;
  const top = below + height + margin > window.innerHeight && above >= margin ? above : below;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function setInscribeMarketMenu(open) {
  const button = inscribeDialogBody.querySelector("#inscribe-dialog-markets");
  const menu = inscribeMarketMenuEl();
  if (!button || !menu) return;
  menu.hidden = !open;
  button.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) placeInscribeMarketMenu();
}

inscribeDialog.addEventListener("click", (event) => {
  if (event.target === inscribeDialog) inscribeDialog.close();
});

document.querySelector("#inscribe-dialog-close").addEventListener("click", () => {
  inscribeDialog.close();
});

// Close the market menu on an outside click, keep it attached while the dialog
// scrolls or the window resizes, and hide it when the dialog closes.
document.addEventListener("click", (event) => {
  const menu = inscribeMarketMenuEl();
  if (!menu || menu.hidden) return;
  if (!event.target.closest(".inscribe-market")) setInscribeMarketMenu(false);
});

inscribeDialog.addEventListener("scroll", () => {
  const menu = inscribeMarketMenuEl();
  if (menu && !menu.hidden) placeInscribeMarketMenu();
}, true);

window.addEventListener("resize", () => {
  const menu = inscribeMarketMenuEl();
  if (menu && !menu.hidden) placeInscribeMarketMenu();
});

inscribeDialogBody.addEventListener("input", (event) => {
  const sats = event.target.closest("[data-support-sats]");
  if (!sats) return;
  supportSats = Math.max(SUPPORT_MIN, Math.min(10000000, Number(sats.value) || 0));
});
inscribeDialogBody.addEventListener("change", (event) => {
  const sats = event.target.closest("[data-support-sats]");
  if (!sats) return;
  const value = Math.max(SUPPORT_MIN, Math.min(10000000, Number(sats.value) || SUPPORT_MIN));
  supportSats = value;
  sats.value = value;
});

inscribeDialogBody.addEventListener("input", (event) => {
  const input = event.target.closest("[data-fee-custom]");
  if (!input) return;
  const value = Math.max(1, Math.min(10000, Number(input.value) || 1));
  inscribeFeeCustom = value;
  inscribeFeeMode = "custom";
  try {
    localStorage.setItem("seal.fee.mode", "custom");
    localStorage.setItem("seal.fee.custom", String(value));
  } catch {}
  for (const button of inscribeDialogBody.querySelectorAll("[data-fee-mode]")) button.classList.remove("on");
  input.closest("label")?.classList.add("on");
  updateInscribeFeeEstimate();
});

inscribeDialog.addEventListener("close", () => setInscribeMarketMenu(false));

inscribeDialogBody.addEventListener("click", async (event) => {
  if (event.target.closest("#inscribe-dialog-cancel") || event.target.closest("#inscribe-done")) {
    inscribeDialog.close();
    return;
  }
  if (event.target.closest("#inscribe-more")) {
    refreshInscribeDialog();
    return;
  }
  if (event.target.closest("[data-open-reclaim]")) {
    event.preventDefault();
    openReclaim();
    return;
  }
  const removeButton = event.target.closest("[data-inscribe-remove]");
  if (removeButton) {
    freeSelected.delete(Number(removeButton.dataset.inscribeRemove));
    saveFreeSelection();
    renderFree();
    renderYourWallet();
    refreshInscribeDialog();
    return;
  }
  const feeButton = event.target.closest("[data-fee-mode]");
  if (feeButton) {
    inscribeFeeMode = feeButton.dataset.feeMode;
    try { localStorage.setItem("seal.fee.mode", inscribeFeeMode); } catch {}
    for (const button of inscribeDialogBody.querySelectorAll("[data-fee-mode]")) {
      button.classList.toggle("on", button.dataset.feeMode === inscribeFeeMode);
    }
    const customLabel = inscribeDialogBody.querySelector("[data-fee-custom]")?.closest("label");
    if (customLabel) customLabel.classList.toggle("on", inscribeFeeMode === "custom");
    updateInscribeFeeEstimate();
    return;
  }
  if (event.target.closest("#inscribe-dialog-markets")) {
    const menu = inscribeMarketMenuEl();
    setInscribeMarketMenu(menu ? menu.hidden : false);
    return;
  }
  if (event.target.closest("a.market-option")) {
    inscribeDialog.close();
    return;
  }
  if (event.target.closest("#inscribe-dialog-connect")) {
    // No wallet yet: show the wallet picker inside the dialog (where the user
    // clicked), not the header menu anchored to the top Connect button.
    inscribeDialogBody.innerHTML = inscribeWalletPickerHtml(inscribeDialogHeights);
    return;
  }
  const pick = event.target.closest("[data-inscribe-wallet]");
  if (pick) {
    const id = pick.dataset.inscribeWallet;
    for (const b of inscribeDialogBody.querySelectorAll("[data-inscribe-wallet]")) b.disabled = true;
    const failure = await doConnect(id);
    if (connected) {
      refreshInscribeDialog();
    } else {
      inscribeDialogBody.innerHTML = inscribeWalletPickerHtml(inscribeDialogHeights, failure?.message || "Could not connect. Try again.");
    }
    return;
  }
  if (event.target.closest("a.inscribe")) {
    inscribeDialog.close();
    return;
  }
  const walletButton = event.target.closest("#inscribe-dialog-wallet");
  if (!walletButton) return;
  const heights = String(walletButton.dataset.heights || "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n));
  const status = document.querySelector("#inscribe-dialog-status");
  const progress = document.querySelector("#inscribe-dialog-progress");
  const stepsEl = inscribeDialogBody.querySelector("#inscribe-steps");
  const previewEl = inscribeDialogBody.querySelector("#inscribe-preview");
  const previewStatus = inscribeDialogBody.querySelector("#inscribe-preview-status");
  const setStep = (id, state) => {
    const li = stepsEl?.querySelector(`[data-step="${id}"]`);
    if (!li) return;
    li.classList.remove("active", "done", "error");
    if (state) li.classList.add(state);
  };
  const ring = inscribeDialogBody.querySelector("#inscribe-preview-ring");
  const flowEl = inscribeDialogBody.querySelector("#inscribe-flow");
  const flowLink = flowEl?.querySelector(".flow-link");
  const stage = inscribeDialogBody.querySelector("#inscribe-preview-stage");
  const entropy = inscribeDialogBody.querySelector("#inscribe-preview-entropy");
  const setFlow = (name, state) => {
    const node = flowEl?.querySelector(`[data-flow="${name}"]`);
    if (!node) return;
    node.classList.remove("active", "done");
    if (state) node.classList.add(state);
  };
  const onStep = (id, state) => {
    if (id === "error") {
      stepsEl?.querySelectorAll("li.active").forEach((li) => { li.classList.remove("active"); li.classList.add("error"); });
      previewEl?.classList.remove("inscribed");
      previewEl?.classList.add("failed");
      ring?.classList.remove("active", "done");
      flowEl?.querySelectorAll(".flow-node").forEach((n) => n.classList.remove("active"));
      if (previewStatus) previewStatus.textContent = "FAILED";
      return;
    }
    if (id === "done") {
      previewEl?.classList.remove("failed");
      previewEl?.classList.add("inscribed");
      ring?.classList.remove("active");
      ring?.classList.add("done");
      setFlow("commit", "done");
      setFlow("reveal", "done");
      flowLink?.classList.add("done");
      if (previewStatus) previewStatus.textContent = "INSCRIBED ✓";
      return;
    }
    setStep(id, state);
    const fill = inscribeDialogBody.querySelector(".inscribe-progress-fill");
    const widths = { build: "30%", sign: "65%", save: "90%", done: "100%" };
    if (fill && widths[id] && (state === "active" || id === "done")) fill.style.width = widths[id];
    if (state === "active") {
      ring?.classList.add("active");
      if (id === "build") {
        setFlow("commit", "active");
        if (stage && entropy) {
          stage.classList.add("seal-forming");
          stage.classList.remove("assembled");
          entropy.classList.remove("done");
          entropyScramble(entropy, () => {
            entropy.classList.add("done");
            stage.classList.add("assembled");
            setTimeout(() => entropy.classList.remove("done"), 500);
          });
        }
      } else {
        setFlow("reveal", "active");
      }
      if (previewStatus) {
        previewStatus.textContent = id === "build" ? "BUILDING COMMIT…" : id === "sign" ? "AWAITING WALLET SIGNATURE" : "SAVING & BROADCASTING…";
      }
    } else if (state === "done") {
      if (id === "build") {
        setFlow("commit", "done");
        setFlow("reveal", "active");
      } else if (id === "sign") {
        setFlow("reveal", "active");
      } else if (id === "save") {
        setFlow("reveal", "done");
        flowLink?.classList.add("done");
      }
    }
  };
  const total = heights.length;
  const originalLabel = walletButton.innerHTML;
  walletButton.disabled = true;
  walletButton.innerHTML = `<span class="inscribe-wallet-name">Signing & Broadcasting PSBT…</span>`;
  if (progress) {
    progress.hidden = false;
    const label = total > 1 ? `${total} seals · one commit + one reveal` : "One seal · commit + reveal";
    progress.innerHTML = `<span>${label}</span><span class="inscribe-progress-track"><span class="inscribe-progress-fill" style="width:0%"></span></span>`;
  }
  await inscribeWithWallet(heights, status, onStep);
  const failed = Boolean(status && status.classList.contains("bad"));
  if (progress) {
    const fill = progress.querySelector(".inscribe-progress-fill");
    if (failed) progress.querySelector("span").textContent = "Stopped.";
    else if (fill) fill.style.width = "100%";
  }
  if (failed) {
    walletButton.disabled = false;
    walletButton.innerHTML = originalLabel;
  } else {
    const summary = status ? status.innerHTML : "";
    showInscribeReceipt(summary);
    if (status) {
      status.className = "result";
      status.textContent = "";
    }
    finishInscribedBar();
    renderHistory();
  }
});

// --- Unfinished inscriptions: rebroadcast saved raw transactions ---


function inscribeApiBase(network) {
  if (network === "testnet3") return "https://mempool.space/testnet";
  if (network === "testnet4") return "https://mempool.space/testnet4";
  if (network === "signet") return "https://mempool.space/signet";
  return "https://mempool.space";
}

async function inscribeTxInfo(network, txid) {
  if (!txid) return null;
  const base = network === "testnet3" ? "https://mempool.space/testnet"
    : network === "testnet4" ? "https://mempool.space/testnet4"
    : network === "signet" ? "https://mempool.space/signet"
    : "https://mempool.space";
  try {
    const res = await fetch(`${base}/api/tx/${encodeURIComponent(txid)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const tx = await res.json();
    return { fee: Number(tx.fee) || 0, vsize: Math.max(1, Math.floor((Number(tx.weight) || 0) / 4)) };
  } catch {
    return null;
  }
}

async function inscribeTxStatus(network, txid) {
  if (!txid) return { confirmed: false };
  const base = inscribeApiBase(network);
  try {
    const res = await fetch(`${base}/api/tx/${encodeURIComponent(txid)}/status`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { confirmed: false };
    return await res.json();
  } catch {
    return { confirmed: false };
  }
}

async function inscribeTxLookup(network, txid) {
  if (!txid) return { found: false, confirmed: false, checked: true };
  try {
    const res = await fetch(`${inscribeApiBase(network)}/api/tx/${encodeURIComponent(txid)}/status`, { signal: AbortSignal.timeout(15000) });
    if (res.status === 404) return { found: false, confirmed: false, checked: true };
    if (!res.ok) return { found: false, confirmed: false, checked: false };
    const status = await res.json();
    return { found: true, confirmed: Boolean(status?.confirmed), checked: true };
  } catch {
    return { found: false, confirmed: false, checked: false };
  }
}

async function inscribeOutspend(network, txid, vout = 0) {
  if (!txid) return null;
  try {
    const res = await fetch(`${inscribeApiBase(network)}/api/tx/${encodeURIComponent(txid)}/outspend/${vout}`, { signal: AbortSignal.timeout(15000) });
    if (res.status === 404) return { spent: false, confirmed: false };
    if (!res.ok) return null;
    const body = await res.json();
    return {
      spent: Boolean(body?.spent),
      confirmed: Boolean(body?.status?.confirmed),
      txid: body?.txid || "",
    };
  } catch {
    return null;
  }
}



// --- Recent inscriptions: a local log shown inside the Inscribe modal ---



function historyTime(at) {
  const d = new Date(Number(at) || 0);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function historyWalletLabel(id) {
  const provider = allWallets().find((w) => w.id === id);
  return provider ? provider.name : "";
}

const HISTORY_PAGE = 25;

// mempool.space transaction URL for the record's network (mainnet by default).
function mempoolTxUrl(network, txid) {
  const base = network === "testnet3" ? "https://mempool.space/testnet"
    : network === "testnet4" ? "https://mempool.space/testnet4"
    : network === "signet" ? "https://mempool.space/signet"
    : "https://mempool.space";
  return `${base}/tx/${encodeURIComponent(txid)}`;
}

function pendingControlsHtml(record) {
  const state = record._commitConfirmed ? "commit confirmed, reveal pending" : "commit pending";
  const id = escapeText(record.commitTxid || "");
  return ` <span class="pending-controls" data-pending-commit="${id}"><span class="pending-state">· ${state}</span> <button type="button" class="chip chip-mini" data-pending-bump>Bump</button> <button type="button" class="chip chip-mini" data-pending-rebroadcast>Rebroadcast</button> <button type="button" class="chip chip-mini" data-pending-dismiss>Dismiss</button></span>`;
}

function historyMiniHtml(list, limit = HISTORY_PAGE, walletId = "", address = "", pendings = []) {
  // The log is stored newest-first (addHistory unshifts), so the first `limit`
  // entries are the most recent ones.
  const items = list.slice(0, limit);
  const label = historyWalletLabel(walletId);
  const who = [label, address ? shortAddress(address) : ""].filter(Boolean).join(" \u00b7 ");
  const title = who ? `Recent inscriptions \u00b7 ${escapeText(who)}` : "Recent inscriptions";
  const pendingByCommit = new Map(pendings.filter((row) => row.commitTxid).map((row) => [row.commitTxid, row]));
  const matched = new Set();
  const rows = items.map((item) => {
    const id = item.revealTxid ? `${item.revealTxid}i${Number(item.inscriptionIndex) || 0}` : "";
    const link = id
      ? `<a class="seal-id" href="https://ordinals.com/inscription/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`
      : "";
    const tx = item.revealTxid
      ? `<a class="seal-id" href="${mempoolTxUrl(item.network, item.revealTxid)}" target="_blank" rel="noopener noreferrer" title="View transaction on mempool.space">tx</a>`
      : "";
    const pending = item.commitTxid ? pendingByCommit.get(item.commitTxid) : null;
    if (pending) matched.add(pending.commitTxid);
    return `<li><span class="mono">${escapeText(item.text || `${item.height}.seal`)}</span> ${link} ${tx} <small>${escapeText(historyTime(item.at))}</small>${pending ? pendingControlsHtml(pending) : ""}</li>`;
  });
  for (const pending of pendings) {
    if (!pending?.commitTxid || matched.has(pending.commitTxid)) continue;
    const id = pending.revealTxid ? `${pending.revealTxid}i0` : "";
    const link = id
      ? `<a class="seal-id" href="https://ordinals.com/inscription/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`
      : "";
    const tx = pending.revealTxid
      ? `<a class="seal-id" href="${mempoolTxUrl(pending.network, pending.revealTxid)}" target="_blank" rel="noopener noreferrer" title="View transaction on mempool.space">tx</a>`
      : "";
    rows.unshift(`<li><span class="mono">${escapeText(pending.text || "")}</span> ${link} ${tx}${pendingControlsHtml(pending)}</li>`);
  }
  const body = rows.length
    ? `<ul class="inscribe-history-list">${rows.join("")}</ul>`
    : `<p class="facts">No inscriptions yet for this wallet on this device.</p>`;
  const more = list.length > HISTORY_PAGE
    ? `<button type="button" class="chip chip-mini" data-history-more style="margin-top:8px">${historyExpanded ? "Show less" : `Show all (${list.length})`}</button>`
    : "";
  return `<h4 class="inscribe-mini-title">${title}</h4>${body}${more}`;
}

let pendingRecords = [];
let pendingRecord = null;
let pendingCommitConfirmed = false;
let pendingCommitFee = 0;
let pendingCommitVsize = 0;
let historyExpanded = false;

async function renderHistory() {
  const mod = await import("./inscribe.js?v=30");
  // The log is per wallet: show it only while a wallet is connected, and only
  // for the current network, so testnet inscriptions never leak onto mainnet.
  if (!connected) {
    pendingRecords = [];
    pendingRecord = null;
    pendingCommitConfirmed = false;
    if (freeHistory) freeHistory.hidden = true;
    const box = document.querySelector("#inscribe-dialog-history");
    if (box) box.innerHTML = "";
    return;
  }
  let all = mod.loadHistory();
  const walletId = connected.id;
  let address = historyScope;
  try {
    if (!address) address = localStorage.getItem("seal.inscribe.address") || "";
  } catch {
    // localStorage is optional here.
  }
  const rowNetwork = (item) => {
    if (item?.network) return item.network;
    const addr = String(item?.address || "");
    if (/^(tb1|[2mn])/i.test(addr)) return "testnet";
    return "mainnet";
  };
  const onThisNetwork = (item) => rowNetwork(item) === INSCRIBE_NET;
  if (address) {
    let changed = false;
    all = all.map((item) => {
      if (!item.address && item.wallet === walletId && onThisNetwork(item)) {
        changed = true;
        return { ...item, address };
      }
      return item;
    });
    if (changed) mod.saveHistory(all);
  }
  const list = all.filter((item) => {
    if (!onThisNetwork(item)) return false;
    if (!address) return item.wallet === walletId;
    return item.address === address || item.ownerAddress === address;
  });
  let kept = pendingRecords;
  try {
    const records = Object.values(mod.loadPending()).filter(onThisNetwork);
    const DAY = 24 * 60 * 60 * 1000;
    const next = [];
    for (const rec of records) {
      const net = rec.network || "mainnet";
      const [commitLookup, revealLookup] = await Promise.all([
        inscribeTxLookup(net, rec.commitTxid),
        inscribeTxLookup(net, rec.revealTxid),
      ]);
      let drop = Boolean(revealLookup.found && revealLookup.confirmed);
      if (!drop && rec.commitTxid) {
        const spend = await inscribeOutspend(net, rec.commitTxid, 0);
        if (spend?.spent && spend.confirmed) drop = true;
      }
      const savedAt = Number(rec.at) || 0;
      if (!drop && savedAt > 0 && Date.now() - savedAt > DAY && commitLookup.checked && revealLookup.checked && !commitLookup.found && !revealLookup.found) {
        drop = true;
      }
      if (drop) {
        mod.clearPending(rec.commitTxid);
        continue;
      }
      next.push({ ...rec, _commitConfirmed: Boolean(commitLookup.found && commitLookup.confirmed) });
    }
    kept = next;
  } catch {
    // Leave the previous pending list if the status check fails.
  }
  pendingRecords = kept;
  pendingRecord = kept[0] || null;
  pendingCommitConfirmed = Boolean(pendingRecord?._commitConfirmed);
  if (freeHistory) freeHistory.hidden = !(list.length || kept.length);
  const box = document.querySelector("#inscribe-dialog-history");
  const limit = historyExpanded ? Math.max(HISTORY_PAGE, list.length) : HISTORY_PAGE;
  if (box) box.innerHTML = historyMiniHtml(list, limit, walletId, address, kept);
}

function pendingFromButton(button) {
  const id = button?.closest("[data-pending-commit]")?.dataset.pendingCommit || "";
  return pendingRecords.find((row) => row.commitTxid === id) || null;
}

async function focusPending(record) {
  pendingRecord = record || null;
  pendingCommitConfirmed = Boolean(record?._commitConfirmed);
  pendingCommitFee = 0;
  pendingCommitVsize = 0;
  if (record && !pendingCommitConfirmed) {
    const info = await inscribeTxInfo(record.network || "mainnet", record.commitTxid);
    pendingCommitFee = info ? info.fee : 0;
    pendingCommitVsize = info ? info.vsize : 0;
  }
}

function bumpOldRate() {
  const record = pendingRecord;
  if (!record) return 1;
  return Number(record.revealFee) / Math.max(1, Number(record.revealVsize)) || Number(nextFeeRate) || 1;
}

function bumpMinRate() {
  if (!pendingRecord) return 1;
  if (pendingCommitConfirmed) {
    return Math.max(1, Math.round((bumpOldRate() + 1) * 10) / 10);
  }
  const vsize = pendingCommitVsize || 165;
  const sumFees = pendingCommitFee + Number(pendingRecord.revealFee || 0);
  return Math.max(1, Math.ceil((sumFees / vsize + 1) * 10) / 10);
}

function bumpProposal() {
  return Math.max(1, Math.round(Math.max(bumpOldRate() * 2, Number(feeRates.fast) || 1, bumpMinRate(), 1) * 10) / 10);
}

function showBumpEditor(button) {
  const holder = button.closest("li")?.querySelector(".pending-controls");
  if (!holder) return;
  const proposed = bumpProposal();
  holder.innerHTML = `<span class="pending-state">New rate</span> <input type="number" class="pending-rate" min="1" max="10000" step="0.1" min="${bumpMinRate()}" value="${proposed}" data-pending-rate> <span class="pending-state">sat/vB</span> <button type="button" class="chip chip-mini" data-pending-confirm>Confirm</button> <button type="button" class="chip chip-mini" data-pending-cancel>Cancel</button>`;
  holder.querySelector("[data-pending-rate]")?.focus();
}

async function bumpPendingAt(rate, button) {
  if (!pendingRecord) return;
  const mod = await import("./inscribe.js?v=30");
  const record = pendingRecord;
  const net = record.network || "mainnet";
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Bumping…";
  try {
    if (pendingCommitConfirmed) {
      const reveal = await mod.bumpReveal(record, record.commitTxid, rate);
      await mod.broadcast(reveal.hex, net);
      mod.savePending({ ...record, revealTxid: reveal.txid, revealHex: reveal.hex, revealFee: reveal.fee, revealVsize: reveal.vsize });
    } else {
      if (!connected) throw new Error("Reconnect the wallet to sign the replacement commit.");
      if (!Array.isArray(record.utxos) || !record.utxos.length) throw new Error("Coin data missing; use Rebroadcast.");
      const plan = await mod.planInscription({
        contents: record.contents || [record.content],
        contentType: record.contentType,
        paymentAddress: record.paymentAddress,
        paymentPubkey: record.paymentPubkey,
        ordinalsAddress: record.ordinalsAddress,
        feeRate: rate,
        utxos: record.utxos,
        network: net,
        feeSats: Number(record.feeSats) || 0,
        feeAddress: record.feeAddress || "",
      });
      const signed = await signPsbt(connected.id, plan.commitPsbtBase64, {
        address: record.paymentAddress,
        indices: Array.from({ length: plan.inputCount }, (_, i) => i),
        network: net,
      });
      const commit = await mod.finalizeCommit(signed);
      const reveal = await mod.buildReveal(plan, commit.txid);
      mod.savePending({ ...plan, commitTxid: commit.txid, commitHex: commit.hex, revealTxid: reveal.txid, revealHex: reveal.hex, wallet: connected.id });
      await mod.broadcast(commit.hex, net);
      await mod.broadcast(reveal.hex, net);
      mod.clearPending(record.commitTxid);
    }
    renderHistory();
  } catch (error) {
    button.disabled = false;
    button.textContent = label;
    const note = document.createElement("span");
    note.className = "pending-error";
    note.textContent = /insufficient fee|less fees/i.test(error.message)
      ? ` · The new fee must exceed the current tx: use at least ${bumpMinRate()} sat/vB.`
      : ` · ${error.message}`;
    button.after(note);
  }
}

async function rebroadcastPending(button) {
  if (!pendingRecord) return;
  const mod = await import("./inscribe.js?v=30");
  const record = pendingRecord;
  const net = record.network || "mainnet";
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Sending…";
  try {
    await mod.broadcast(record.commitHex, net);
    await mod.broadcast(record.revealHex, net);
    button.textContent = "Sent";
    setTimeout(() => { renderHistory(); }, 1500);
  } catch {
    button.disabled = false;
    button.textContent = label;
  }
}

inscribeDialogBody.addEventListener("click", async (event) => {
  const supportToggle = event.target.closest("[data-support-toggle]");
  if (supportToggle) {
    supportEnabled = supportToggle.checked;
    const input = inscribeDialogBody.querySelector("[data-support-sats]");
    if (input) input.disabled = !supportEnabled;
    supportToggle.closest(".chip")?.classList.toggle("on", supportEnabled);
    return;
  }
  const preset = event.target.closest("[data-support-preset]");
  if (preset) {
    supportSats = Math.max(SUPPORT_MIN, Number(preset.dataset.supportPreset) || SUPPORT_MIN);
    supportEnabled = true;
    const input = inscribeDialogBody.querySelector("[data-support-sats]");
    if (input) { input.value = supportSats; input.disabled = false; }
    const toggle = inscribeDialogBody.querySelector("[data-support-toggle]");
    if (toggle) { toggle.checked = true; toggle.closest(".chip")?.classList.add("on"); }
    return;
  }
  if (event.target.closest("[data-history-more]")) {
    historyExpanded = !historyExpanded;
    renderHistory();
    return;
  }
  const bump = event.target.closest("[data-pending-bump]");
  if (bump) {
    await focusPending(pendingFromButton(bump));
    showBumpEditor(bump);
    return;
  }
  const confirm = event.target.closest("[data-pending-confirm]");
  if (confirm) {
    await focusPending(pendingFromButton(confirm));
    const input = confirm.closest("li")?.querySelector("[data-pending-rate]");
    const rate = Math.max(bumpMinRate(), Math.min(10000, Number(input?.value) || bumpProposal()));
    await bumpPendingAt(rate, confirm);
    return;
  }
  if (event.target.closest("[data-pending-cancel]")) {
    renderHistory();
    return;
  }
  const dismiss = event.target.closest("[data-pending-dismiss]");
  if (dismiss) {
    const id = dismiss.closest("[data-pending-commit]")?.dataset.pendingCommit || "";
    if (id) {
      const mod = await import("./inscribe.js?v=30");
      mod.clearPending(id);
    }
    renderHistory();
    return;
  }
  const rebroadcast = event.target.closest("[data-pending-rebroadcast]");
  if (rebroadcast) {
    await focusPending(pendingFromButton(rebroadcast));
    await rebroadcastPending(rebroadcast);
  }
});


renderHistory();

// --- Support Seal Protocol: a voluntary donation dialog ---

const supportDialog = document.querySelector("#support-dialog");
const supportDialogBody = document.querySelector("#support-dialog-body");
const supportOpen = document.querySelector("#support-open");
let supportAmount = 330;
let supportStatus = "";

function supportDialogHtml() {
  const presets = [1000, 5000, 10000, 50000];
  const chips = presets.map((v) => `<button type="button" class="chip${supportAmount === v ? " on" : ""}" data-support-amount="${v}">${v >= 1000 ? `${v / 1000}k` : v}</button>`).join("");
  const action = connected
    ? `<button type="button" class="inscribe inscribe-primary" id="support-pay">Support with ${Number(supportAmount).toLocaleString("en-US", { useGrouping: false })} sats <span class="inscribe-arrow" aria-hidden="true">→</span></button>`
    : `<button type="button" class="inscribe inscribe-outline" id="support-connect">Connect wallet</button>`;
  return `
    <div class="support-hero">
      <div class="support-ring" aria-hidden="true"></div>
      <pre class="support-logo" aria-hidden="true">░░░░█▀▀░█▀▀░█▀█░█░░
░░░░▀▀█░█▀▀░█▀█░█░░
░▀░░▀▀▀░▀▀▀░▀░▀░▀▀▀</pre>
    </div>
    <h3 id="support-dialog-title">Support Seal Protocol</h3>
    <p class="facts">Seal Protocol is free and has no fees. If it has been useful to you, you can support it with any amount in sats. No obligation, no account.</p>
    <div class="support-amounts" role="group" aria-label="Amount">
      ${chips}
      <label class="chip"><input type="number" id="support-custom" min="${SUPPORT_MIN}" max="10000000" step="10" value="${Math.max(SUPPORT_MIN, Number(supportAmount) || SUPPORT_MIN)}" data-support-custom> <span>sats</span></label>
    </div>
    <p class="facts support-hint">Minimum ${SUPPORT_MIN} sats (the network dust limit).</p>
    <p class="result" id="support-status" role="status">${supportStatus}</p>
    <div class="inscribe-actions">${action}</div>
    <div class="support-address">
      <p class="facts">Or send to this address:</p>
      <code class="support-addr" id="support-addr">${SEAL_FEE_ADDRESS}</code>
      <button type="button" class="chip" id="support-copy">Copy address</button>
    </div>
  `;
}

function openSupportDialog() {
  supportStatus = "";
  supportDialogBody.innerHTML = supportDialogHtml();
  if (!supportDialog.open) supportDialog.showModal();
  document.querySelector("#support-dialog-close").focus();
}

function supportWalletPickerHtml(note = "") {
  const wallets = availableWallets();
  const buttons = wallets
    .map((w) => `<button type="button" class="chip" data-support-wallet="${w.id}"><span class="wallet-logo" style="background:${w.color}"><span class="wallet-mark">${w.mark || ""}</span><img src="${w.logo}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-logo');this.remove()"></span>${w.name}</button>`)
    .join("");
  return `
    <h3 id="support-dialog-title">Connect a wallet</h3>
    <p class="facts">Choose the wallet to support with.</p>
    ${note ? `<p class="facts on">${escapeText(note)}</p>` : ""}
    ${wallets.length ? `<div class="inscribe-actions">${buttons}</div>` : `<p class="facts on">No wallet detected. Install UniSat, Xverse, or OKX and reload.</p>`}
    <div class="inscribe-actions">
      <button type="button" class="chip" id="support-dialog-cancel">Cancel</button>
    </div>
  `;
}

async function supportWithWallet(amountSats) {
  const mod = await import("./inscribe.js?v=30");
  const addrs = await getAddresses(connected.id);
  const isMainnetAddr = /^(bc1|[13])/i.test(addrs.payment.address);
  if (INSCRIBE_NET === "mainnet" && !isMainnetAddr) {
    throw new Error("Your wallet is on a testnet, but the site is on mainnet. Switch the wallet to mainnet.");
  }
  const [dirtyRes, inscribedRes, bsClean] = await Promise.all([
    Promise.race([
      getDirtyOutpoints(connected.id, { strict: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out reading the wallet inscriptions.")), 12000)),
    ]),
    INSCRIBE_NET === "mainnet"
      ? mod.fetchInscribedOutpoints(addrs.payment.address, { strict: true })
      : Promise.resolve(new Set()),
    INSCRIBE_NET === "mainnet" ? mod.fetchCleanOutpoints(addrs.payment.address) : Promise.resolve(null),
  ]);
  const dirtyKeys = new Set([...dirtyRes, ...inscribedRes]);
  let utxos = await mod.fetchUtxos(addrs.payment.address, INSCRIBE_NET);
  utxos = utxos.filter((u) => !dirtyKeys.has(`${u.txid}:${u.vout}`));
  if (bsClean instanceof Set) utxos = utxos.filter((u) => bsClean.has(`${u.txid}:${u.vout}`));
  if (INSCRIBE_NET === "mainnet" && !(bsClean instanceof Set)) {
    throw new Error("No spendable BTC found — your coins could not be checked for inscriptions.");
  }
  if (!utxos.length) throw new Error("No spendable BTC found — your UTXOs carry inscriptions or are still unconfirmed.");
  const plan = await mod.buildDonationPsbt({
    paymentAddress: addrs.payment.address,
    paymentPubkey: addrs.payment.pubkey,
    utxos,
    feeRate: selectedFeeRate(),
    toAddress: SEAL_FEE_ADDRESS,
    amountSats,
    network: INSCRIBE_NET,
  });
  const signed = await signPsbt(connected.id, plan.psbtBase64, {
    address: addrs.payment.address,
    indices: [0],
    network: INSCRIBE_NET,
  });
  const tx = await mod.finalizeCommit(signed);
  await mod.broadcast(tx.hex, INSCRIBE_NET);
  return tx.txid;
}

supportOpen?.addEventListener("click", (event) => {
  event.preventDefault();
  openSupportDialog();
});

document.querySelector("#support-dialog-close")?.addEventListener("click", () => {
  supportDialog.close();
});
supportDialog?.addEventListener("click", (event) => {
  if (event.target === supportDialog) supportDialog.close();
});

supportDialogBody?.addEventListener("click", async (event) => {
  const preset = event.target.closest("[data-support-amount]");
  if (preset) {
    supportAmount = Math.max(SUPPORT_MIN, Number(preset.dataset.supportAmount) || SUPPORT_MIN);
    supportDialogBody.innerHTML = supportDialogHtml();
    return;
  }
  if (event.target.closest("#support-copy")) {
    try { await navigator.clipboard.writeText(SEAL_FEE_ADDRESS); } catch {}
    const btn = event.target.closest("#support-copy");
    if (btn) btn.textContent = "Copied";
    return;
  }
  if (event.target.closest("#support-connect")) {
    supportDialogBody.innerHTML = supportWalletPickerHtml();
    return;
  }
  if (event.target.closest("#support-dialog-cancel")) {
    supportDialogBody.innerHTML = supportDialogHtml();
    return;
  }
  const pick = event.target.closest("[data-support-wallet]");
  if (pick) {
    const id = pick.dataset.supportWallet;
    for (const b of supportDialogBody.querySelectorAll("[data-support-wallet]")) b.disabled = true;
    const failure = await doConnect(id);
    if (connected) {
      supportDialogBody.innerHTML = supportDialogHtml();
    } else {
      supportDialogBody.innerHTML = supportWalletPickerHtml(failure?.message || "Could not connect. Try again.");
    }
    return;
  }
  const pay = event.target.closest("#support-pay");
  if (pay) {
    const status = document.querySelector("#support-status");
    const label = pay.innerHTML;
    pay.disabled = true;
    pay.textContent = "Sending…";
    try {
      const txid = await supportWithWallet(supportAmount);
      supportStatus = `<span class="good">Thank you! Sent.</span> <a class="seal-id" href="${mempoolTxUrl(INSCRIBE_NET, txid)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(txid))}</a>`;
      supportDialogBody.innerHTML = supportDialogHtml();
    } catch (error) {
      if (status) { status.className = "result bad"; status.textContent = error?.message || "Something went wrong."; }
      pay.disabled = false;
      pay.innerHTML = label;
    }
    return;
  }
});

supportDialogBody?.addEventListener("input", (event) => {
  const input = event.target.closest("[data-support-custom]");
  if (!input) return;
  supportAmount = Math.max(SUPPORT_MIN, Math.min(10000000, Number(input.value) || 0));
});
supportDialogBody?.addEventListener("change", (event) => {
  const input = event.target.closest("[data-support-custom]");
  if (!input) return;
  const value = Math.max(SUPPORT_MIN, Math.min(10000000, Number(input.value) || SUPPORT_MIN));
  supportAmount = value;
  input.value = value;
});

// --- Sale helpers: satpoint, PSBT normalization, listing ---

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
function toBase64Psbt(signed) {
  if (typeof signed !== "string") return signed;
  if (/^[0-9a-fA-F]+$/.test(signed) && signed.length % 2 === 0) return b64encode(fromHex(signed));
  return signed;
}

// The inscription's current outpoint (txid:vout:offset) and value, through the
// server-side UniSat proxy (token hidden, same origin).
async function fetchSatpoint(id) {
  const response = await fetch(`/api/unisat/v1/indexer/inscription/info/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`satpoint ${response.status}`);
  const data = await response.json();
  if (data?.code !== 0 || !data?.data) throw new Error("The indexer is busy; wait a few seconds and retry.");
  const utxo = data.data.utxo;
  if (!utxo || utxo.isSpent) throw new Error("The inscription is spent or not found.");
  const offset = Number(utxo.inscriptions?.[0]?.offset || 0);
  return { txid: utxo.txid, vout: Number(utxo.vout), offset, value: Number(utxo.satoshi), address: utxo.address };
}

// Build, sign and post a sale for one inscription. The seller signs the BIP-322
// listing message and the sale PSBT (SIGHASH_SINGLE|ANYONECANPAY).
async function listInscription({ kind, height, inscriptionId, price, address: fallbackAddress, onBusy }) {
  const timestamp = Math.floor(Date.now() / 1000);
  const addrs = await getAddresses(connected.id);
  const address = addrs?.ordinals?.address || fallbackAddress || connected.accounts[0] || "";
  if (!address) throw new Error("The wallet returned no ordinals address.");
  onBusy?.("Signing…");
  const signature = await signMessage(connected.id, address, listMessage(kind, height, price, timestamp));
  onBusy?.("Building the sale…");
  const satpoint = await fetchSatpoint(inscriptionId);
  if (satpoint.address && satpoint.address !== address) throw new Error("The inscription is not held at this address.");
  const sellerPubkey = addrs?.ordinals?.pubkey || "";
  const network = /^(tb|bcrt)/i.test(address) ? "testnet3" : "mainnet";
  const sellPsbt = await buildSellPsbt({ inscription: satpoint, sellerAddress: address, sellerPubkey, price, network });
  onBusy?.("Signing the sale…");
  const signed = await signPsbt(connected.id, sellPsbt, { address, indices: [0], sighashTypes: [0x83], network });
  onBusy?.("Saving…");
  const payload = { kind, height, price, address, seller: address, timestamp, signature, psbt: toBase64Psbt(signed), satpoint: `${satpoint.txid}:${satpoint.vout}:${satpoint.offset}`, id: inscriptionId };
  if (satpoint.value) payload.value = Number(satpoint.value);
  await postJson("/api/list", payload);
  await reloadListings();
  return payload;
}

// --- List dialog (market): list a seal or a bitmap for sale, from "Your wallet" ---

const listDialog = document.querySelector("#list-dialog");
const listDialogBody = document.querySelector("#list-dialog-body");

let listDialogHeight = null;
let listDialogKind = "seal"; // "seal" or "bitmap"
let btcPrice = 0; // live USD price of one bitcoin, for the $ readout

// The BTC value of a sats price for the input, at most 5 decimals (0.00001 BTC).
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
    const picture = bitmapSvgByHeight.has(height)
      ? dataImage(bitmapSvgByHeight.get(height), `${height}.bitmap.svg`)
      : bitmapGlyph(height);
    top = `
      <div class="seal-dialog-top">
        ${picture}
        <div>
          <h3 id="list-dialog-title">${height}.bitmap</h3>
          <p class="facts">${bitmap?.number ? `Inscription ${Number(bitmap.number).toLocaleString("en-US", { useGrouping: false })} · ` : ""}block ${Number(height).toLocaleString("en-US", { useGrouping: false })}</p>
        </div>
      </div>`;
  } else {
    const item = made.find((entry) => entry.height === height);
    const block = item.block;
    top = `
      <div class="seal-dialog-top">
        ${glyphImage(block)}
        <div>
          <h3 id="list-dialog-title">${Number(block.height).toLocaleString("en-US", { useGrouping: false })}.seal</h3>
          <p class="facts">${ringLabel(block.height)} · ${Number(block.tx_count).toLocaleString("en-US", { useGrouping: false })} tx</p>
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
    if (!made.find((entry) => entry.height === height)) return;
  }
  listDialogKind = kind;
  listDialogHeight = height;
  listDialogBody.innerHTML = listDialogHtml(kind, height, listingFor(kind, height));
  if (!listDialog.open) listDialog.showModal();
  document.querySelector("#list-dialog-close").focus();
  updateListUsd();
}

// The readout beside the price input: the live dollar value of the BTC typed.
// Also gates the submit button: it stays disabled until the price is a valid
// BTC amount (>= 0.00001, at most 5 decimals) and, for an existing listing,
// actually different from the current one.
function updateListUsd() {
  const slot = listDialogBody.querySelector("#list-usd");
  if (!slot) return;
  const btc = Number(listDialogBody.querySelector("#list-price")?.value);
  slot.textContent = btc > 0 && btcPrice
    ? `≈ $${(btc * btcPrice).toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 2 })}`
    : "";
  validateListPrice();
}

function validateListPrice() {
  const submit = listDialogBody.querySelector('#list-form button[type="submit"]');
  if (!submit) return;
  const listing = listingFor(listDialogKind, listDialogHeight);
  const btc = Number(listDialogBody.querySelector("#list-price")?.value);
  const price = Math.round(btc * 1e8);
  // At most 5 decimals of BTC means the sats price is a multiple of 1000.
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

// Re-render the dialog body with the current listing state, so "List for sale"
// becomes "Update price" + "Cancel listing" (and back), then show the message.
function repaintListDialog(message, bad) {
  const kind = listDialogKind;
  const height = listDialogHeight;
  const exists = kind === "bitmap"
    ? yourBitmaps.has(height)
    : Boolean(made.find((entry) => entry.height === height));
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

// While the wallet signs and the request travels, disable the dialog buttons
// and show the progress on the active one. repaintListDialog rebuilds the form,
// so the idle state comes back on its own after a success.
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
  updateListUsd(); // re-gate the submit button for the current input
}

listDialogBody.addEventListener("input", (event) => {
  if (event.target.id !== "list-price") return;
  updateListUsd();
});

async function refreshBtcPrice() {
  btcPrice = await loadBtcPrice();
  updateListUsd();
  if (connected) renderYourWallet();
}

listDialog.addEventListener("close", () => {
  listDialogHeight = null;
  listDialogKind = "seal";
});

listDialog.addEventListener("click", (event) => {
  if (event.target === listDialog) listDialog.close();
});

document.querySelector("#list-dialog-close").addEventListener("click", () => {
  listDialog.close();
});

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
  const button = event.target.querySelector('button[type="submit"]');
  note.className = "result";
  note.textContent = "Waiting for the wallet…";
  setListBusy(button, "Signing…");
  try {
    const inscriptionId = kind === "bitmap" ? yourBitmaps.get(height)?.id : lookupSeal(height)?.id;
    if (!inscriptionId) throw new Error("The inscription id is missing.");
    await listInscription({ kind, height, inscriptionId, price, address: connected.accounts[0] || "", onBusy: (label) => setListBusy(button, label) });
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
    await postJson("/api/cancel", { kind, height, address, timestamp, signature });
    await reloadListings();
    repaintListDialog(`Cancelled the listing for ${height}.${kind}.`);
  } catch (error) {
    setListIdle();
    note.className = "result bad";
    note.textContent = `Could not cancel: ${error.message}`;
  }
});

// Mobile fallback: no extension exists on a phone, so instead of a dead "no
// wallet" message we explain how to connect and offer a copy-link. The user
// opens the page inside the wallet's own dapp browser, where the provider is
// injected and the normal connect flow works. Rendered into the wallet menu so
// it drops down right under the Connect button.
function renderWalletMobile() {
  walletMenu.className = "wallet-menu mobile";
  walletMenu.innerHTML = `
    <button type="button" class="wallet-mobile-close" aria-label="Close">×</button>
    <p class="wallet-mobile-note">On a phone, wallets are apps, not browser extensions. Copy the link and open it in your wallet's built-in dapp browser to connect. TAP is desktop-only; on mobile use UniSat, Xverse, or OKX.</p>
    <button type="button" class="chip" id="wallet-copy-link">Copy link</button>
    <div class="wallet-mobile-list">
      ${allWallets().filter((w) => w.id !== "tap").map((w) => `
        <div class="wallet-mobile-item">
          <span class="wallet-logo" style="background:${w.color}"><span class="wallet-mark">${w.mark || ""}</span><img src="${w.logo}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-logo');this.remove()"></span>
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

// Reject if the wallet never answers (e.g. the user closes the unlock popup
// and the provider leaves the promise pending). Keeps the Connect button from
// getting stuck on "Connecting…".
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Connection timed out")), ms)),
  ]);
}

let connectBusy = false;

async function doConnect(id) {
  if (connectBusy) return null;
  connectBusy = true;
  walletConnect.disabled = true;
  walletConnect.textContent = "Connecting…";
  try {
    connected = await withTimeout(connectWallet(id), 60000);
    saveConnection(connected);
    armWalletWatch();
    yourPage = 1;
    paintWallet(false);
    pulseWalletPill();
    import("./inscribe.js?v=30").then((mod) => mod.preload?.()).catch(() => {});
    return null;
  } catch (error) {
    walletConnect.disabled = false;
    walletConnect.textContent = "Connect wallet";
    showWalletNote(`Could not connect: ${error.message}`, true);
    return error;
  } finally {
    connectBusy = false;
  }
}

function closeAccountDialogs() {
  for (const id of ["#inscribe-dialog", "#reclaim-dialog", "#list-dialog", "#buy-dialog"]) {
    const dialog = document.querySelector(id);
    if (dialog?.open) dialog.close();
  }
  if (walletDialog?.open) walletDialog.close();
}

function pulseWalletPill() {
  if (!walletAddress || walletAddress.hidden) return;
  walletAddress.classList.remove("wallet-pulse");
  void walletAddress.offsetWidth;
  walletAddress.classList.add("wallet-pulse");
}

function walletAddressText(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object") return String(entry.address || "").trim();
  return "";
}

function flattenWalletAddresses(payload) {
  if (payload == null || payload === "") return [];
  if (typeof payload === "string" || (payload && typeof payload === "object" && !Array.isArray(payload) && payload.address)) {
    const one = walletAddressText(payload);
    const nested = [];
    if (payload && typeof payload === "object") {
      for (const key of ["accounts", "addresses", "payment", "ordinals"]) {
        if (payload[key] != null) nested.push(...flattenWalletAddresses(payload[key]));
      }
    }
    return [...(one ? [one] : []), ...nested];
  }
  if (Array.isArray(payload)) return payload.flatMap((item) => flattenWalletAddresses(item));
  return [];
}

function knownWalletAddresses(conn) {
  if (!conn) return [];
  return [...flattenWalletAddresses(conn.accounts), ...flattenWalletAddresses(conn.payment), ...flattenWalletAddresses(conn.ordinals)]
    .map((address) => address.toLowerCase())
    .filter(Boolean);
}

function sameWalletAddresses(incoming, known) {
  const got = incoming.map((address) => address.toLowerCase()).filter(Boolean);
  if (!got.length || !known.length) return false;
  const have = new Set(known);
  return got.every((address) => have.has(address));
}

function walletNetworkName(payload) {
  const raw = typeof payload === "string"
    ? payload
    : payload?.network || payload?.name || payload?.chain || "";
  const value = String(raw || "").trim().toLowerCase();
  if (value === "livenet" || value === "mainnet" || value === "bitcoin" || value === "btc") return "mainnet";
  return value;
}

let walletWatchBusy = false;

function armWalletWatch() {
  if (!connected?.id) return;
  watchWallet(connected.id, (kind, payload) => {
    void noteWalletWatch(kind, payload);
  });
}

async function noteWalletWatch(kind, payload) {
  if (!connected?.id || walletWatchBusy) return;
  walletWatchBusy = true;
  try {
    if (kind === "networkChanged") {
      const network = walletNetworkName(payload);
      if (!network || network === "mainnet") return;
    } else if (kind === "accountsChanged") {
      const known = knownWalletAddresses(connected);
      const incoming = flattenWalletAddresses(payload);
      if (sameWalletAddresses(incoming, known)) return;
      if (!incoming.length) {
        try {
          const addrs = await getAddresses(connected.id);
          if (addrs?.payment) connected.payment = addrs.payment;
          if (addrs?.ordinals) connected.ordinals = addrs.ordinals;
          const fresh = [addrs?.payment?.address, addrs?.ordinals?.address].filter(Boolean);
          const baseline = known.length ? known : fresh.map((address) => address.toLowerCase());
          if (!fresh.length || sameWalletAddresses(fresh, baseline)) return;
        } catch {
          return;
        }
      }
    } else {
      return;
    }
    const current = connected?.id;
    connected = null;
    clearConnection();
    watchWallet("", null);
    if (current) disconnectWallet(current);
    setWalletMenu(false);
    closeAccountDialogs();
    paintWallet(false);
    renderTray();
    showWalletNote("The wallet account or network changed. Connect again.", true);
  } finally {
    walletWatchBusy = false;
  }
}

function startWalletConnect() {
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
  if (!walletMenu.hidden) {
    setWalletMenu(false);
    return;
  }
  walletMenu.className = "wallet-menu";
  walletMenu.innerHTML = wallets.map((w) => `<button type="button" class="chip" data-wallet="${w.id}"><span class="wallet-logo" style="background:${w.color}"><span class="wallet-mark">${w.mark || ""}</span><img src="${w.logo}" alt="" loading="lazy" onerror="this.parentNode.classList.add('no-logo');this.remove()"></span>${w.name}</button>`).join("");
  setWalletMenu(true);
}
walletConnect.addEventListener("click", startWalletConnect);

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
    if (!copy.dataset.origLabel) copy.dataset.origLabel = copy.textContent;
    copy.textContent = "Copied ✓";
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copy.textContent = copy.dataset.origLabel;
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

walletDisconnect.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  const id = connected?.id;
  connected = null;
  clearConnection();
  watchWallet("", null);
  setWalletMenu(false);
  closeAccountDialogs();
  paintWallet(false);
  renderTray();
  // UniSat and Xverse disconnect() reopen a wallet popup. Drop only local state.
  if (id && id !== "unisat" && id !== "xverse") void disconnectWallet(id);
});

let copyTimer = 0;

walletAddress.addEventListener("click", () => {
  openWalletDrawer();
});

document.querySelector("#wallet-reclaim")?.addEventListener("click", () => {
  openReclaim();
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("[data-open-reclaim]")) return;
  if (event.target.closest("#inscribe-dialog")) return;
  event.preventDefault();
  openReclaim();
});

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

yourWallet.addEventListener("click", (event) => {
  const cancelButton = event.target.closest("[data-cancel-listing]");
  if (cancelButton) {
    const [kind, height] = cancelButton.dataset.cancelListing.split(":");
    cancelListing(kind, Number(height), cancelButton);
    return;
  }
  const pairInfoButton = event.target.closest("[data-pair-info]");
  if (pairInfoButton) {
    openSeal(Number(pairInfoButton.dataset.pairInfo));
    return;
  }
  const listButton = event.target.closest("[data-list]");
  if (listButton) {
    openListDialog("seal", Number(listButton.dataset.list));
    return;
  }
  const listBitmapButton = event.target.closest("[data-list-bitmap]");
  if (listBitmapButton) {
    openListDialog("bitmap", Number(listBitmapButton.dataset.listBitmap));
    return;
  }
  const freeButton = event.target.closest("[data-free-add]");
  if (freeButton) {
    // Select the height (no modal: the Inscribe tray and section show it) and
    // play the "entropy" entry where the seal picture assembles from codes.
    toggleSealFromCard(Number(freeButton.dataset.freeAdd));
    return;
  }
  if (event.target.closest("a")) return;
  const bitmapSlot = event.target.closest("[data-bitmap-height]");
  if (bitmapSlot) {
    const height = Number(bitmapSlot.dataset.bitmapHeight);
    // Same panel as the seal slot: when the block has a seal, open the pair
    // sheet (seal + bitmap); only a bitmap-only block opens the bitmap dialog.
    if (made.find((entry) => entry.height === height)) openSeal(height);
    else openBitmapDialog(height);
    return;
  }
  const sealSlot = event.target.closest("[data-seal-height]");
  if (sealSlot) openSeal(Number(sealSlot.dataset.sealHeight));
});

yourWallet.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const slot = event.target.closest("[data-seal-height], [data-bitmap-height]");
  if (!slot || event.target !== slot) return;
  event.preventDefault();
  if (slot.dataset.bitmapHeight) {
    const height = Number(slot.dataset.bitmapHeight);
    if (made.find((entry) => entry.height === height)) openSeal(height);
    else openBitmapDialog(height);
  } else if (slot.dataset.sealHeight) openSeal(Number(slot.dataset.sealHeight));
});

yourPages.addEventListener("click", (event) => {
  const button = event.target.closest("[data-your-page]");
  if (!button || button.disabled) return;
  if (button.dataset.yourPage === "prev") yourPage -= 1;
  else if (button.dataset.yourPage === "next") yourPage += 1;
  renderYourWallet();
  scrollWalletDrawerTop();
});

yourFilters?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-your-filter]");
  if (!button || button.dataset.yourFilter === yourFilter) return;
  yourFilter = button.dataset.yourFilter;
  yourPage = 1;
  renderYourWallet();
  scrollWalletDrawerTop();
});

// "Select all" on the Bitmap only filter: add every bitmap-only height to the
// Inscribe selection (up to the cap), so the missing seals can be inscribed in
// one go.
yourSelectAll?.addEventListener("click", () => {
  for (const height of yourSelectable) {
    if (freeSelected.size >= FREE_CAP) break;
    freeSelected.add(height);
  }
  saveFreeSelection();
  renderFree();
  renderYourWallet();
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
// --- Seal map -------------------------------------------------------------
// Every block is a cell, in height order. The map is a canvas: the background
// is the unsealed chain, and each sealed block is a dot. Click a lit cell to
// open its seal; click an empty cell to inscribe it. Drag to pan, wheel or
// pinch to zoom.

const MAP_COLS = 1000;
const MAP_MAX_SCALE = 32;
const MAP_EMPTY = "#12161d";
const MAP_SEALED = "#f7931a";
const MAP_SALE = "#3ecf8e";
const MAP_MINE = "#5aa9ff";
const MAP_RING = "#ffffff";

const sealMapEl = document.querySelector("#seal-map");
const sealMapCanvas = document.querySelector("#seal-map-canvas");
const sealMapCtx = sealMapCanvas.getContext("2d");
const sealMapTip = document.querySelector("#map-tip");
const sealMapStatus = document.querySelector("#map-status");
const sealMapNote = document.querySelector("#map-note");
const mapZoomIn = document.querySelector("#map-in");
const mapZoomOut = document.querySelector("#map-out");
const mapFit = document.querySelector("#map-fit");

let mapSealed = new Map(); // height -> seal item
let mapRows = 1;
let mapTipHeight = 0;
let mapScale = 0;
let mapOffsetX = 0;
let mapOffsetY = 0;
let mapDrag = null;
const mapPointers = new Map();
let mapPinch = null;
let mapFrame = 0;

function mapFitScale() {
  const width = Math.max(sealMapCanvas.clientWidth, 1);
  const height = Math.max(sealMapCanvas.clientHeight, 1);
  return Math.min(width / MAP_COLS, height / mapRows);
}

function mapWidthScale() {
  return Math.max(sealMapCanvas.clientWidth, 1) / MAP_COLS;
}

function mapClampOffsets() {
  if (!mapScale) return;
  const width = Math.max(sealMapCanvas.clientWidth, 1);
  const height = Math.max(sealMapCanvas.clientHeight, 1);
  const viewWidth = width / mapScale;
  const viewHeight = height / mapScale;
  if (viewWidth >= MAP_COLS) mapOffsetX = (MAP_COLS - viewWidth) / 2;
  else mapOffsetX = Math.min(Math.max(mapOffsetX, 0), MAP_COLS - viewWidth);
  if (viewHeight >= mapRows) mapOffsetY = (mapRows - viewHeight) / 2;
  else mapOffsetY = Math.min(Math.max(mapOffsetY, 0), mapRows - viewHeight);
}

function mapColorOf(item) {
  const address = item?.seal?.address;
  if (connected && address && connected.accounts?.includes(address)) return MAP_MINE;
  if (listingFor("seal", item.height)) return MAP_SALE;
  return MAP_SEALED;
}

function mapDraw() {
  mapFrame = 0;
  const width = sealMapCanvas.clientWidth;
  const height = sealMapCanvas.clientHeight;
  if (!width || !height || !mapScale) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (sealMapCanvas.width !== pixelWidth || sealMapCanvas.height !== pixelHeight) {
    sealMapCanvas.width = pixelWidth;
    sealMapCanvas.height = pixelHeight;
  }
  const ctx = sealMapCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = MAP_EMPTY;
  ctx.fillRect(0, 0, width, height);
  const size = Math.max(1, mapScale);
  const left = mapOffsetX;
  const top = mapOffsetY;
  const right = left + width / mapScale;
  const bottom = top + height / mapScale;
  for (const item of mapSealed.values()) {
    const height_ = Number(item.height);
    const cx = height_ % MAP_COLS;
    const cy = Math.floor(height_ / MAP_COLS);
    if (cx + 1 <= left || cx >= right || cy + 1 <= top || cy >= bottom) continue;
    const x = (cx - left) * mapScale;
    const y = (cy - top) * mapScale;
    ctx.fillStyle = mapColorOf(item);
    ctx.fillRect(x, y, size, size);
    // A complete pair (seal and first bitmap on one address) gets a thin ring
    // around its cell, on top of the status colour, so the two never conflict.
    // Only from a zoom where the ring is legible; at fit it would just merge.
    if (mapScale >= 4 && pairHeights.has(height_)) {
      ctx.strokeStyle = MAP_RING;
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
    }
  }
}

function mapScheduleDraw() {
  if (mapFrame) return;
  mapFrame = requestAnimationFrame(mapDraw);
}

function renderSealMap() {
  mapSealed = new Map();
  let maxHeight = 0;
  for (const item of made) {
    const height = Number(item.height);
    if (!Number.isInteger(height) || height < 0) continue;
    mapSealed.set(height, item);
    if (height > maxHeight) maxHeight = height;
  }
  mapTipHeight = Math.max(Number(seenTip) || 0, maxHeight);
  mapRows = Math.max(1, Math.ceil((mapTipHeight + 1) / MAP_COLS));
  if (!mapScale && sealMapCanvas.clientWidth) mapScale = mapWidthScale();
  else if (mapScale && mapScale < mapFitScale()) mapScale = mapFitScale();
  mapClampOffsets();
  mapScheduleDraw();
  mapUpdateStatus();
}

function mapUpdateStatus() {
  let sale = 0;
  for (const item of mapSealed.values()) if (listingFor("seal", item.height)) sale += 1;
  const blocks = (mapTipHeight + 1).toLocaleString("en-US", { useGrouping: false });
  const sealed = mapSealed.size.toLocaleString("en-US", { useGrouping: false });
  const forSale = sale.toLocaleString("en-US", { useGrouping: false });
  sealMapStatus.textContent = `${sealed} sealed · ${forSale} for sale · ${blocks} blocks`;
  sealMapCanvas.setAttribute("aria-label", `Map of ${sealed} sealed blocks out of ${blocks}.`);
}

function mapHeightAt(clientX, clientY) {
  if (!mapScale) return null;
  const rect = sealMapCanvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
  const cx = Math.floor(mapOffsetX + x / mapScale);
  const cy = Math.floor(mapOffsetY + y / mapScale);
  if (cx < 0 || cx >= MAP_COLS || cy < 0 || cy >= mapRows) return null;
  const height = cy * MAP_COLS + cx;
  return height <= mapTipHeight ? height : null;
}

function mapTipText(height) {
  const name = `${Number(height).toLocaleString("en-US", { useGrouping: false })}.seal`;
  const item = mapSealed.get(height);
  if (!item) return `${Number(height).toLocaleString("en-US", { useGrouping: false })} · unsealed`;
  const pair = pairHeights.has(Number(height)) ? " · pair complete" : "";
  const listing = listingFor("seal", height);
  const address = item.seal?.address;
  if (connected && address && connected.accounts?.includes(address)) {
    return listing ? `${name} · yours · for sale${pair}` : `${name} · yours${pair}`;
  }
  if (listing) return `${name} · for sale ${Number(listing.price).toLocaleString("en-US", { useGrouping: false })} sats${pair}`;
  return `${name} · sealed${pair}`;
}

function mapShowTip(height, clientX, clientY) {
  const rect = sealMapEl.getBoundingClientRect();
  sealMapTip.textContent = mapTipText(height);
  sealMapTip.hidden = false;
  const x = Math.min(Math.max(clientX - rect.left + 12, 4), rect.width - sealMapTip.offsetWidth - 4);
  const y = Math.min(Math.max(clientY - rect.top + 12, 4), rect.height - sealMapTip.offsetHeight - 4);
  sealMapTip.style.left = `${x}px`;
  sealMapTip.style.top = `${y}px`;
}

function mapHideTip() {
  sealMapTip.hidden = true;
}

function mapZoomTo(scale, clientX, clientY) {
  if (!mapScale) return;
  const rect = sealMapCanvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const mapX = mapOffsetX + x / mapScale;
  const mapY = mapOffsetY + y / mapScale;
  mapScale = Math.min(Math.max(scale, mapFitScale()), MAP_MAX_SCALE);
  mapOffsetX = mapX - x / mapScale;
  mapOffsetY = mapY - y / mapScale;
  mapClampOffsets();
  mapScheduleDraw();
}

function mapZoomBy(factor) {
  const rect = sealMapCanvas.getBoundingClientRect();
  mapZoomTo(mapScale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function mapResize() {
  if (!mapScale) mapScale = mapWidthScale();
  else if (mapScale < mapFitScale()) mapScale = mapFitScale();
  mapClampOffsets();
  mapScheduleDraw();
}

function mapOpen(height) {
  if (mapSealed.has(height)) {
    sealMapNote.hidden = true;
    openSeal(height);
    return;
  }
  const name = `${Number(height).toLocaleString("en-US", { useGrouping: false })}.seal`;
  sealMapNote.hidden = false;
  sealMapNote.innerHTML = `Block ${Number(height).toLocaleString("en-US", { useGrouping: false })} is not sealed. <button type="button" class="chip" data-map-inscribe="${height}">Inscribe ${name}</button>`;
}

function mapInscribe(height) {
  if (takenHeights().has(height)) {
    sealMapNote.textContent = `Block ${Number(height).toLocaleString("en-US", { useGrouping: false })} is already taken.`;
    return;
  }
  supportEnabled = false;
  inscribeDialogBody.innerHTML = inscribeDialogHtml([height]);
  if (!inscribeDialog.open) inscribeDialog.showModal();
  document.querySelector("#inscribe-dialog-close").focus();
}

sealMapEl.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  sealMapEl.setPointerCapture?.(event.pointerId);
  mapPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (mapPointers.size === 1) {
    mapDrag = { x: event.clientX, y: event.clientY, left: mapOffsetX, top: mapOffsetY, moved: false };
    sealMapEl.classList.add("dragging");
  } else if (mapPointers.size === 2) {
    mapDrag = null;
    const [a, b] = [...mapPointers.values()];
    mapPinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: mapScale };
  }
  mapHideTip();
});

sealMapEl.addEventListener("pointermove", (event) => {
  if (mapPointers.has(event.pointerId)) mapPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (mapPinch && mapPointers.size === 2) {
    const [a, b] = [...mapPointers.values()];
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    if (mapPinch.distance > 0) {
      mapZoomTo(mapPinch.scale * (distance / mapPinch.distance), (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
    return;
  }
  if (mapDrag) {
    const dx = event.clientX - mapDrag.x;
    const dy = event.clientY - mapDrag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) mapDrag.moved = true;
    mapOffsetX = mapDrag.left - dx / mapScale;
    mapOffsetY = mapDrag.top - dy / mapScale;
    mapClampOffsets();
    mapScheduleDraw();
    return;
  }
  const height = mapHeightAt(event.clientX, event.clientY);
  if (height == null) mapHideTip();
  else mapShowTip(height, event.clientX, event.clientY);
});

function mapEndPointer(event) {
  const drag = mapDrag;
  mapPointers.delete(event.pointerId);
  if (mapPointers.size < 2) mapPinch = null;
  if (mapPointers.size === 0) sealMapEl.classList.remove("dragging");
  mapDrag = null;
  if (drag && !drag.moved && mapPointers.size === 0) {
    const height = mapHeightAt(event.clientX, event.clientY);
    if (height != null) mapOpen(height);
  }
}

sealMapEl.addEventListener("pointerup", mapEndPointer);
sealMapEl.addEventListener("pointercancel", (event) => {
  mapPointers.delete(event.pointerId);
  if (mapPointers.size < 2) mapPinch = null;
  if (mapPointers.size === 0) sealMapEl.classList.remove("dragging");
  mapDrag = null;
});

sealMapEl.addEventListener("wheel", (event) => {
  if (!event.ctrlKey && !event.metaKey && mapScale <= mapFitScale() + 0.001) return;
  event.preventDefault();
  mapZoomTo(mapScale * Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY);
}, { passive: false });

mapZoomIn.addEventListener("click", () => mapZoomBy(1.6));
mapZoomOut.addEventListener("click", () => mapZoomBy(1 / 1.6));
mapFit.addEventListener("click", () => {
  mapScale = mapFitScale();
  mapClampOffsets();
  mapScheduleDraw();
  mapUpdateStatus();
});

if ("ResizeObserver" in window) {
  new ResizeObserver(() => mapResize()).observe(sealMapEl);
}

sealMapNote.addEventListener("click", (event) => {
  const button = event.target.closest("[data-map-inscribe]");
  if (!button) return;
  const height = Number(button.dataset.mapInscribe);
  if (Number.isInteger(height)) mapInscribe(height);
});

window.addEventListener("scroll", repositionWalletMenu, true);
document.addEventListener("scroll", repositionWalletMenu, true);

reloadSeals();
loadPairs();
loadPending();
reloadListings();
refreshBtcPrice();
setInterval(refreshBtcPrice, 300000);
paintTip();
renderSealMap();
reloadFees();
connectLive();
paintFilter();
paintSpecialButton();
paintFreeFilter();
connected = loadConnection();
if (connected) armWalletWatch();
paintWallet(false);
setInterval(paintTip, 20000);
setInterval(() => {
  if (shownBlock) paintShown(shownBlock);
}, 20000);
setInterval(refreshFree, 3000);
setInterval(reloadFees, 20000);
setInterval(reloadListings, 30000);
window.addEventListener("resize", () => {
  centerGate();
  mapResize();
});

function phoneSavesPng() {
  return window.matchMedia("(pointer: coarse)").matches;
}

function sealPng(img) {
  const size = 2048;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  canvas.getContext("2d").drawImage(img, 0, 0, size, size);
  const url = canvas.toDataURL("image/png");
  const binary = atob(url.slice(url.indexOf(",") + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const name = (img.alt || "seal.svg").replace(/\.svg$/i, ".png");
  return new File([bytes], name, { type: "image/png" });
}

function downloadSealPng(file) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

let sealPngOffered = 0;

function offerSealPng(img) {
  const now = Date.now();
  if (now - sealPngOffered < 800) return true;
  let file;
  try {
    file = sealPng(img);
  } catch {
    return false;
  }
  sealPngOffered = now;
  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file] }).catch((error) => {
      if (error?.name === "AbortError") return;
      downloadSealPng(file);
    });
  } else {
    downloadSealPng(file);
  }
  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 700);
  return true;
}

document.addEventListener("contextmenu", (event) => {
  const img = event.target.closest?.("img.glyph");
  if (!img || !phoneSavesPng()) return;
  if (!offerSealPng(img)) return;
  event.preventDefault();
});

let sealPress = null;

document.addEventListener("touchstart", (event) => {
  const img = event.target.closest?.("img.glyph");
  if (!img || !phoneSavesPng() || event.touches.length !== 1) return;
  const point = event.touches[0];
  sealPress = { img, x: point.clientX, y: point.clientY, at: Date.now() };
}, { passive: true });

document.addEventListener("touchmove", (event) => {
  if (!sealPress || event.touches.length !== 1) return;
  const point = event.touches[0];
  if (Math.hypot(point.clientX - sealPress.x, point.clientY - sealPress.y) > 12) sealPress = null;
}, { passive: true });

document.addEventListener("touchend", (event) => {
  const held = sealPress;
  sealPress = null;
  if (!held || Date.now() - held.at < 500) return;
  event.preventDefault();
  offerSealPng(held.img);
}, { passive: false });
