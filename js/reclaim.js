// Reclaim Sats: recover spendable sats from padded UTXOs and consolidate dust.
//
// Loaded on demand from app.js (`import("./reclaim.js?v=30")`). It reuses the
// shared wallet adapter (wallet.js) and the inscription engine (inscribe.js):
// no BTC logic is duplicated here. The scan is fail-closed: any UTXO whose
// inscription status cannot be verified is marked PROTECTED, never clean.
//
// Sections are separate and each has its own button, count, live total and
// transaction:
//   1. Duplicate bitmaps (proven duplicates only) -> burned in OP_RETURN / fee
//   2. Free BRC-20 mints (strict JSON, op mint)   -> burned in OP_RETURN / fee
//   3. Free sats (no inscriptions, no runes)      -> merged into one clean output
//   4. Extra sats in inscriptions (padding)       -> split, inscription kept
//   5. BRC-20 transfers (locked)                  -> view only
//   6. Protected                                  -> view only, behind a warning

import { getAddresses, getDirtyOutpoints, signPsbt } from "./wallet.js?v=36";
import {
  broadcastReclaim,
  buildBurnReclaimPsbt,
  buildConsolidatePsbt,
  buildPaddingSplitPsbt,
  burnInputVsize,
  dustForAddress,
  fetchCleanOutpoints,
  fetchInscribedOutpoints,
  fetchUtxos,
  finalizeCommit,
  inputVsizeForAddress,
  outputVsizeForAddress,
  spendVsizeForAddress,
} from "./inscribe.js?v=30";

const POSTAGE = 546;
const BURN_OUTPUT_VSIZE = 10;
const BURN_SCRIPT_HEX = "6a";
const BATCH_INPUTS = 150;
const CLASSIFY_BLOCK = 100;
const CACHE_KEY = "seal.reclaim.cache.v1";

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function shortOutpoint(utxo) {
  const txid = String(utxo?.txid || "");
  return `${txid.slice(0, 8)}…${txid.slice(-6)}:${utxo?.vout}`;
}

function shortAddress(address) {
  const value = String(address || "");
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

function shortId(id) {
  const value = String(id || "");
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export const state = {
  walletId: "",
  walletName: "",
  network: "mainnet",
  addrs: null,
  feeRate: 1,
  feeLoaded: false,
  scanning: false,
  scanned: false,
  utxos: [],
  selected: new Set(),
  openSections: new Set(),
  openDetails: new Set(),
  busy: false,
  status: "",
  statusClass: "",
  statusHtml: "",
  copyText: "",
  progress: "",
  brc20Warned: false,
  showBrc20Warn: false,
  protectedOpen: false,
  showProtectedWarn: false,
  confirm: { duplicates: false, mints: false },
  confirmOpen: { duplicates: false, mints: false },
};

let bound = false;

// --- fee rate (economy prefill, editable) ---
async function loadFeeRate() {
  const urls = [
    "https://mempool.space/api/v1/fees/recommended",
    "https://mempool.emzy.de/api/v1/fees/recommended",
    "https://mempool.ninja/api/v1/fees/recommended",
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const data = await res.json();
      const economy = Number(data.economyFee ?? data.hourFee ?? 0);
      if (Number.isFinite(economy) && economy > 0) return Math.max(1, Math.min(10000, economy));
    } catch {
      // Try the next source.
    }
  }
  return 1;
}

// --- inscription metadata (ordinals.com, mainnet only) ---
async function loadSealIds() {
  try {
    const res = await fetch("/seals.json", { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return new Set();
    const list = await res.json();
    return new Set((Array.isArray(list) ? list : []).map((entry) => entry?.id).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function fetchOutpointMeta(key) {
  try {
    const res = await fetch(`https://ordinals.com/r/utxo/${encodeURIComponent(key)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    return {
      ok: true,
      inscriptions: Array.isArray(data?.inscriptions) ? data.inscriptions : [],
      runes: data?.runes && typeof data.runes === "object" ? data.runes : {},
    };
  } catch {
    return { ok: false };
  }
}

async function fetchInscriptionMeta(id) {
  try {
    const res = await fetch(`https://ordinals.com/r/inscription/${encodeURIComponent(id)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false };
    const info = await res.json();
    const satpoint = String(info?.satpoint || "");
    const parts = satpoint.split(":");
    const offset = parts.length >= 3 ? Number(parts[2]) : null;
    const contentType = String(info?.content_type || "");
    if (!contentType) return { ok: false };
    return {
      ok: true,
      id,
      contentType,
      offset: Number.isFinite(offset) ? offset : null,
      number: info?.number,
      height: info?.height,
    };
  } catch {
    return { ok: false };
  }
}

// --- server: classification and bitmap verdicts ---
async function classifyIds(ids) {
  const out = {};
  for (const block of chunk(ids, CLASSIFY_BLOCK)) {
    const res = await fetch("/api/reclaim/classify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: block }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`classify HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data.results !== "object") throw new Error("classify invalid response");
    Object.assign(out, data.results);
  }
  return out;
}

async function verifyBitmapIds(address, ids) {
  const res = await fetch("/api/bitmaps/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, ids }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`verify HTTP ${res.status}`);
  const data = await res.json();
  if (data.status !== "ready") throw new Error("verify not ready");
  // The new frontend trusts only `verdicts`. If it is missing, everything is unknown.
  return data.verdicts && typeof data.verdicts === "object" ? data.verdicts : {};
}

// --- browser cache: only immutable, confirmed content and verdicts ---
function loadBrowserCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      classify: parsed.classify && typeof parsed.classify === "object" ? parsed.classify : {},
      verdicts: parsed.verdicts && typeof parsed.verdicts === "object" ? parsed.verdicts : {},
    };
  } catch {
    return { classify: {}, verdicts: {} };
  }
}

function saveBrowserCache(cache) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage may be unavailable; the scan still works.
  }
}

// --- pure planners (exported for offline tests) ---

// Burn reclaim: each extracted coin gets an OP_RETURN (1 sat) that takes its
// inscribed sat, then a clean output (value - 1). Tail coins have no output:
// their sats pay the fee. The optimizer tries how many coins to extract and
// which small ones to exclude, counting the future cost of spending each clean
// output, and picks the highest net.
export function planBurn(coins, { paymentAddress, feeRate }) {
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const dust = dustForAddress(paymentAddress);
  const spend = spendVsizeForAddress(paymentAddress);
  const outVsize = outputVsizeForAddress(paymentAddress);
  const sorted = [...coins].sort((a, b) => b.value - a.value || String(a.key).localeCompare(String(b.key)));
  const n = sorted.length;
  if (!n) return { ok: false, error: "No coins selected." };
  const prefixVal = [0];
  const prefixIn = [0];
  for (let i = 0; i < n; i += 1) {
    prefixVal.push(prefixVal[i] + sorted[i].value);
    prefixIn.push(prefixIn[i] + burnInputVsize(sorted[i].address));
  }
  let kMax = 0;
  while (kMax < n && sorted[kMax].value - 1 >= dust) kMax += 1;
  let best = null;
  for (let k = 1; k <= kMax; k += 1) {
    for (let x = 0; x <= n - k; x += 1) {
      const included = n - x;
      const vsize = 11 + prefixIn[included] + k * (BURN_OUTPUT_VSIZE + outVsize);
      if (vsize > 100000 || vsize * 4 > 400000) continue;
      const minFee = Math.ceil(vsize * rate);
      const tailSum = prefixVal[included] - prefixVal[k];
      let fee;
      let delta;
      if (tailSum >= minFee) {
        fee = tailSum;
        delta = 0;
      } else {
        fee = minFee;
        delta = minFee - tailSum;
      }
      if (delta > 0 && sorted[k - 1].value - 1 - delta < dust) continue;
      const cleanTotal = (prefixVal[k] - k) - delta;
      const numClean = k;
      const net = cleanTotal - numClean * spend * rate;
      if (!best || net > best.net) {
        const E = sorted.slice(0, k);
        const T = sorted.slice(k, included);
        const X = sorted.slice(included);
        const ordered = [...E, ...T];
        const outputs = [];
        for (let i = 0; i < k; i += 1) {
          outputs.push({ kind: "burn", value: 1 });
          let clean = sorted[i].value - 1;
          if (i === k - 1) clean -= delta;
          outputs.push({ kind: "clean", value: clean });
        }
        best = {
          ok: true,
          ordered,
          extracted: E,
          tail: T,
          excluded: X,
          outputs,
          fee,
          vsize,
          minFee,
          cleanTotal,
          numClean,
          net,
          total: prefixVal[included],
          burned: ordered.length,
          delta,
        };
      }
    }
  }
  if (!best) return { ok: false, error: "No economical plan at this fee rate." };
  return best;
}

export function planBurnBatches(coins, opts) {
  const sorted = [...coins].sort((a, b) => b.value - a.value || String(a.key).localeCompare(String(b.key)));
  const plans = [];
  const skipped = [];
  let fee = 0;
  let cleanTotal = 0;
  let numClean = 0;
  let net = 0;
  let total = 0;
  let burned = 0;
  for (const batch of chunk(sorted, BATCH_INPUTS)) {
    const plan = planBurn(batch, opts);
    if (!plan.ok) {
      skipped.push(...batch);
      continue;
    }
    plans.push(plan);
    fee += plan.fee;
    cleanTotal += plan.cleanTotal;
    numClean += plan.numClean;
    net += plan.net;
    total += plan.total;
    burned += plan.burned;
    skipped.push(...plan.excluded);
  }
  if (!plans.length) return { ok: false, error: "No economical plan at this fee rate." };
  return { ok: true, plans, fee, cleanTotal, numClean, net, total, burned, skipped };
}

export function planFreeSats(coins, { paymentAddress, feeRate }) {
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const dust = dustForAddress(paymentAddress);
  const sorted = [...coins].sort((a, b) => b.value - a.value || String(a.key).localeCompare(String(b.key)));
  if (!sorted.length) return { ok: false, error: "No coins selected." };
  let inVsize = 0;
  let total = 0;
  for (const c of sorted) {
    inVsize += inputVsizeForAddress(c.address);
    total += c.value;
  }
  const vsize = 11 + inVsize + outputVsizeForAddress(paymentAddress);
  const fee = Math.ceil(vsize * rate);
  const output = total - fee;
  if (output < dust) return { ok: false, error: "The consolidated output would be dust after the fee." };
  return {
    ok: true,
    ordered: sorted,
    outputs: [{ kind: "clean", value: output }],
    fee,
    vsize,
    total,
    output,
    net: output - spendVsizeForAddress(paymentAddress) * rate,
  };
}

export function planPadding(coins, { ordinalsAddress, paymentAddress, feeRate }) {
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const payDust = dustForAddress(paymentAddress);
  const ordDust = dustForAddress(ordinalsAddress);
  if (POSTAGE < ordDust) return { ok: false, error: "The postage is below the dust limit of the ordinals address." };
  const skipped = coins.filter((c) => c.value - POSTAGE < payDust);
  let list = coins.filter((c) => c.value - POSTAGE >= payDust);
  if (!list.length) return { ok: false, error: "No padding can be split at this fee rate.", skipped };
  // Ascending so the largest clean output is last and absorbs the fee.
  list = [...list].sort((a, b) => a.value - b.value || String(a.key).localeCompare(String(b.key)));
  const quote = (items) => {
    let inVsize = 0;
    let total = 0;
    for (const c of items) {
      inVsize += inputVsizeForAddress(c.address);
      total += c.value;
    }
    const vsize = 11 + inVsize + items.length * (outputVsizeForAddress(ordinalsAddress) + outputVsizeForAddress(paymentAddress));
    return { vsize, fee: Math.ceil(vsize * rate), total };
  };
  let q = quote(list);
  while (list.length && list[list.length - 1].value - POSTAGE - q.fee < payDust) {
    skipped.push(list[0]);
    list = list.slice(1);
    q = quote(list);
  }
  if (!list.length) return { ok: false, error: "No padding can be split at this fee rate.", skipped };
  const outputs = [];
  let cleanTotal = 0;
  for (let i = 0; i < list.length; i += 1) {
    outputs.push({ kind: "keep", value: POSTAGE });
    let clean = list[i].value - POSTAGE;
    if (i === list.length - 1) clean -= q.fee;
    outputs.push({ kind: "clean", value: clean });
    cleanTotal += clean;
  }
  return {
    ok: true,
    ordered: list,
    outputs,
    fee: q.fee,
    vsize: q.vsize,
    total: q.total,
    cleanTotal,
    net: cleanTotal - list.length * spendVsizeForAddress(paymentAddress) * rate,
    skipped,
  };
}

// Verify the sat flow: every inscribed sat (offset 0 of each coin) must land in
// a 1-sat burn output or in the fee, never in a clean output.
export function verifyBurnSatFlow(ordered, outputs) {
  let totalOut = 0;
  const ranges = [];
  for (const out of outputs) {
    ranges.push({ kind: out.kind, start: totalOut, end: totalOut + out.value });
    totalOut += out.value;
  }
  let prefix = 0;
  for (const coin of ordered) {
    const offset = Number(coin.offset ?? 0);
    if (offset !== 0) return false;
    const sat = prefix + offset;
    if (sat < totalOut) {
      const range = ranges.find((r) => sat >= r.start && sat < r.end);
      if (!range || range.kind !== "burn") return false;
      if (range.end - range.start !== 1) return false;
    }
    prefix += coin.value;
  }
  return true;
}

// --- scan (fail-closed) ---
async function pool(tasks, size) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < tasks.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await tasks[index]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, run));
  return results;
}

export function assignSection(item, network = state.network) {
  const ins = item.inscriptions;
  const hasRunes = item.runes && Object.keys(item.runes).length > 0;
  if (hasRunes) {
    item.status = "PROTECTED";
    item.reason = "This UTXO carries runes.";
    return item;
  }
  if (!item.confirmed) {
    item.status = "PROTECTED";
    item.reason = "Unconfirmed UTXO.";
    return item;
  }
  if (network !== "mainnet") {
    if (item.inDirty || item.inInscribed) {
      item.status = "PROTECTED";
      item.reason = "Inscription metadata is only available on mainnet.";
      return item;
    }
    item.status = "FREE";
    item.reason = "";
    return item;
  }
  if (!item.canVerify) {
    item.status = "PROTECTED";
    item.reason = "Could not verify. Scan again.";
    return item;
  }
  if (!ins.length) {
    const cleanByUnisat = !item.inInscribed;
    const cleanByWallet = !item.inDirty;
    const cleanByBlockspace = item.bsClean === null ? true : item.bsClean === true;
    if (cleanByUnisat && cleanByWallet && cleanByBlockspace) {
      item.status = "FREE";
      item.reason = "";
      return item;
    }
    item.status = "PROTECTED";
    item.reason = "Could not verify. Scan again.";
    return item;
  }
  if (ins.some((d) => d.isSeal)) {
    item.status = "PROTECTED";
    item.reason = "Contains a valid .seal inscription.";
    return item;
  }
  if (ins.some((d) => d.kind === "unknown")) {
    item.status = "PROTECTED";
    item.reason = "Could not verify. Scan again.";
    return item;
  }
  if (ins.some((d) => d.offset === null || d.offset === undefined)) {
    item.status = "PROTECTED";
    item.reason = "Could not verify. Scan again.";
    return item;
  }
  const bitmaps = ins.filter((d) => d.kind === "bitmap");
  if (bitmaps.length) {
    if (bitmaps.some((d) => d.verdict === "valid")) {
      item.status = "PROTECTED";
      item.reason = "Contains the first valid bitmap for its block.";
      return item;
    }
    if (bitmaps.some((d) => d.verdict !== "duplicate")) {
      item.status = "PROTECTED";
      item.reason = "Could not verify. Scan again.";
      return item;
    }
    if (ins.length === 1 && ins[0].offset === 0) {
      item.status = "DUPLICATE";
      item.reason = "Duplicate bitmap (not the first valid inscription).";
      return item;
    }
    item.status = "PROTECTED";
    item.reason = "Contains a duplicate bitmap with other inscriptions or a non-zero offset.";
    return item;
  }
  const transfers = ins.filter((d) => d.kind === "brc20_transfer");
  if (transfers.length) {
    if (ins.length === 1) {
      item.status = "TRANSFER";
      item.reason = "BRC-20 transfer; state unknown.";
      return item;
    }
    item.status = "PROTECTED";
    item.reason = "Contains a BRC-20 transfer with other inscriptions.";
    return item;
  }
  if (ins.length === 1 && ins[0].kind === "brc20_mint") {
    if (ins[0].offset === 0) {
      item.status = "MINT";
      item.reason = "BRC-20 mint inscription.";
      return item;
    }
    item.status = "PROTECTED";
    item.reason = "BRC-20 mint with a non-zero offset.";
    return item;
  }
  if (ins.length === 1 && ins[0].kind === "other" && ins[0].offset === 0 && item.value > 1000) {
    item.status = "PADDING";
    item.reason = "One inscription at offset 0; extra sats can be split off safely.";
    return item;
  }
  item.status = "PROTECTED";
  item.reason = "This inscription cannot be spent safely.";
  return item;
}

async function scan() {
  if (state.scanning) return;
  state.scanning = true;
  state.scanned = false;
  state.utxos = [];
  state.selected.clear();
  state.openDetails.clear();
  state.status = "Reading your coins…";
  state.statusClass = "";
  state.statusHtml = "";
  state.copyText = "";
  state.progress = "";
  render();
  try {
    const addrs = await getAddresses(state.walletId);
    state.addrs = addrs;
    const addresses = [];
    const pay = addrs?.payment?.address || "";
    const ord = addrs?.ordinals?.address || "";
    if (pay) addresses.push({ role: "payment", address: pay, pubkey: addrs.payment.pubkey || "" });
    if (ord && ord !== pay) addresses.push({ role: "ordinals", address: ord, pubkey: addrs.ordinals.pubkey || "" });
    if (!addresses.length) throw new Error("The wallet returned no address.");

    const sealIds = state.network === "mainnet" ? await loadSealIds() : new Set();
    const dirtyRes = await Promise.race([
      getDirtyOutpoints(state.walletId, { strict: true })
        .then((set) => ({ ok: true, set }))
        .catch(() => ({ ok: false, set: new Set() })),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, set: new Set() }), 15000)),
    ]);

    const perAddress = await Promise.all(addresses.map(async (entry) => {
      const [utxosRes, inscribedRes, bsClean] = await Promise.all([
        fetchUtxos(entry.address, state.network, { limit: 0 })
          .then((list) => ({ ok: true, list }))
          .catch((error) => ({ ok: false, error })),
        state.network === "mainnet"
          ? fetchInscribedOutpoints(entry.address, { strict: true })
            .then((set) => ({ ok: true, set }))
            .catch(() => ({ ok: false, set: new Set() }))
          : Promise.resolve({ ok: false, set: new Set() }),
        state.network === "mainnet" ? fetchCleanOutpoints(entry.address) : Promise.resolve(null),
      ]);
      return { entry, utxosRes, inscribedRes, bsClean };
    }));

    const dirtyKeys = dirtyRes.ok ? dirtyRes.set : new Set();
    const errors = [];
    const rawItems = [];
    for (const { entry, utxosRes, inscribedRes, bsClean } of perAddress) {
      if (!utxosRes.ok) {
        errors.push(`${entry.role} address: ${utxosRes.error?.message || "could not read coins"}`);
        continue;
      }
      const ctx = {
        dirtyKeys,
        inscribedKeys: inscribedRes.ok ? inscribedRes.set : new Set(),
        canVerify: dirtyRes.ok || inscribedRes.ok,
        bsOk: bsClean instanceof Set,
        bsClean,
      };
      for (const u of utxosRes.list) rawItems.push({ u, entry, ctx });
    }

    // Phase A: read inscriptions and runes for every UTXO (mainnet). Fail-closed.
    const total = rawItems.length;
    let done = 0;
    const metaResults = await pool(rawItems.map(({ u }) => async () => {
      if (state.network !== "mainnet") return { ok: true, inscriptions: [], runes: {} };
      const meta = await fetchOutpointMeta(`${u.txid}:${u.vout}`);
      done += 1;
      if (done % 25 === 0 || done === total) {
        state.progress = `Reading coins… ${done} / ${total}`;
        render();
      }
      return meta;
    }), 8);

    const items = rawItems.map(({ u, entry, ctx }, index) => {
      const meta = metaResults[index];
      const key = `${u.txid}:${u.vout}`;
      return {
        key,
        txid: u.txid,
        vout: u.vout,
        value: Number(u.value),
        address: entry.address,
        role: entry.role,
        pubkey: entry.pubkey,
        confirmed: !!u.confirmed,
        inscriptions: [],
        runes: meta.ok && meta.runes && typeof meta.runes === "object" ? meta.runes : {},
        metaOk: meta.ok,
        inscriptionIds: meta.ok && Array.isArray(meta.inscriptions) ? meta.inscriptions : [],
        inDirty: ctx.dirtyKeys.has(key),
        inInscribed: ctx.inscribedKeys.has(key),
        bsClean: ctx.bsOk ? ctx.bsClean.has(key) : null,
        canVerify: ctx.canVerify,
        status: "PROTECTED",
        reason: "",
      };
    });

    // Phase B: read /r/inscription for every inscription id (offset, number, height).
    const idSet = new Set();
    for (const item of items) {
      if (!item.metaOk) continue;
      for (const id of item.inscriptionIds) idSet.add(id);
    }
    const allIds = [...idSet];
    const insMeta = {};
    let insDone = 0;
    await pool(allIds.map((id) => async () => {
      insMeta[id] = await fetchInscriptionMeta(id);
      insDone += 1;
      if (insDone % 25 === 0 || insDone === allIds.length) {
        state.progress = `Reading inscriptions… ${insDone} / ${allIds.length}`;
        render();
      }
    }), 8);

    // Phase C: classify every inscription server-side (blocks of 100).
    const cache = loadBrowserCache();
    const classify = { ...cache.classify };
    const toClassify = allIds.filter((id) => !classify[id] || classify[id].kind === "unknown");
    let classDone = allIds.length - toClassify.length;
    for (const block of chunk(toClassify, CLASSIFY_BLOCK)) {
      try {
        const results = await classifyIds(block);
        for (const id of block) {
          const r = results[id];
          if (r && r.kind && r.kind !== "unknown") {
            classify[id] = r;
            cache.classify[id] = r;
          } else {
            classify[id] = { kind: "unknown", content_type: "" };
          }
        }
      } catch {
        for (const id of block) classify[id] = { kind: "unknown", content_type: "" };
      }
      classDone += block.length;
      state.progress = `Checking inscriptions… ${classDone} / ${allIds.length}`;
      render();
    }
    saveBrowserCache(cache);

    // Phase D: verify bitmap verdicts server-side.
    const bitmapIds = allIds.filter((id) => classify[id]?.kind === "bitmap");
    const toVerify = bitmapIds.filter((id) => !cache.verdicts[id] || cache.verdicts[id].verdict === "unknown");
    const verdicts = { ...cache.verdicts };
    const idAddress = {};
    for (const item of items) {
      for (const id of item.inscriptionIds) idAddress[id] = item.address;
    }
    const byAddress = {};
    for (const id of toVerify) {
      const addr = idAddress[id] || "";
      (byAddress[addr] = byAddress[addr] || []).push(id);
    }
    let verifyDone = bitmapIds.length - toVerify.length;
    for (const [addr, ids] of Object.entries(byAddress)) {
      for (const block of chunk(ids, CLASSIFY_BLOCK)) {
        try {
          const results = await verifyBitmapIds(addr, block);
          for (const id of block) {
            const v = results[id];
            if (v && v.verdict && v.verdict !== "unknown") {
              verdicts[id] = v;
              cache.verdicts[id] = v;
            } else {
              verdicts[id] = { verdict: "unknown", reason: v?.reason || "not_verified" };
            }
          }
        } catch {
          for (const id of block) verdicts[id] = { verdict: "unknown", reason: "verify_failed" };
        }
        verifyDone += block.length;
        state.progress = `Verifying bitmaps… ${verifyDone} / ${bitmapIds.length}`;
        render();
      }
    }
    saveBrowserCache(cache);

    // Build inscription details and assign sections.
    for (const item of items) {
      if (!item.metaOk) {
        item.status = "PROTECTED";
        item.reason = "Could not verify. Scan again.";
        continue;
      }
      let insOk = true;
      item.inscriptions = item.inscriptionIds.map((id) => {
        const meta = insMeta[id];
        const cls = classify[id] || { kind: "unknown", content_type: "" };
        const verdict = verdicts[id] || null;
        if (!meta || !meta.ok) insOk = false;
        return {
          id,
          offset: meta?.ok ? meta.offset : null,
          number: meta?.number,
          height: meta?.height,
          contentType: cls.content_type || meta?.contentType || "",
          kind: cls.kind || "unknown",
          tick: cls.tick,
          amt: cls.amt,
          transfer_state: cls.transfer_state,
          verdict: verdict?.verdict || (cls.kind === "bitmap" ? "unknown" : undefined),
          bitmapNumber: verdict?.height,
          reason: verdict?.reason,
          first_id: verdict?.first_id,
          first_number: verdict?.first_number,
          first_height: verdict?.first_height,
          isSeal: cls.kind === "seal" || sealIds.has(id),
        };
      });
      if (!insOk) {
        item.status = "PROTECTED";
        item.reason = "Could not verify. Scan again.";
        continue;
      }
      assignSection(item, state.network);
    }

    items.sort((a, b) => b.value - a.value);
    state.utxos = items;
    state.scanned = true;
    state.progress = "";
    state.status = errors.length ? `Some addresses could not be read: ${errors.join(" · ")}` : "";
    state.statusClass = errors.length ? "bad" : "";
    state.copyText = errors.length ? state.status : "";
  } catch (error) {
    state.status = `Could not scan: ${error?.message || String(error)}`;
    state.statusClass = "bad";
    state.copyText = state.status;
  } finally {
    state.scanning = false;
    render();
  }
}

// --- economics and selection ---
function isUneconomic(u) {
  if (u.status === "DUPLICATE" || u.status === "MINT") return u.value <= burnInputVsize(u.address) * state.feeRate;
  if (u.status === "FREE") return u.value <= inputVsizeForAddress(u.address) * state.feeRate;
  if (u.status === "PADDING") return u.value - POSTAGE < dustForAddress(state.addrs?.payment?.address || "");
  return false;
}

function sectionItems(status) {
  return state.utxos.filter((u) => u.status === status);
}

function selectedIn(status) {
  return state.utxos.filter((u) => u.status === status && state.selected.has(u.key) && !isUneconomic(u));
}

function sectionPlan(status) {
  const coins = selectedIn(status);
  if (!coins.length) return null;
  const pay = state.addrs?.payment?.address || "";
  const ord = state.addrs?.ordinals?.address || "";
  if (status === "DUPLICATE" || status === "MINT") return planBurnBatches(coins, { paymentAddress: pay, feeRate: state.feeRate });
  if (status === "FREE") return planFreeSats(coins, { paymentAddress: pay, feeRate: state.feeRate });
  if (status === "PADDING") return planPadding(coins, { ordinalsAddress: ord, paymentAddress: pay, feeRate: state.feeRate });
  return null;
}

function resetConfirm() {
  state.confirm = { duplicates: false, mints: false };
  state.confirmOpen = { duplicates: false, mints: false };
}

function selectedStatus() {
  for (const u of state.utxos) {
    if (state.selected.has(u.key) && !isUneconomic(u)) return u.status;
  }
  return "";
}

function clearOtherSections(status) {
  for (const u of state.utxos) {
    if (u.status !== status) state.selected.delete(u.key);
  }
}

function selectSection(status) {
  state.selected.clear();
  for (const u of state.utxos) {
    if (u.status !== status) continue;
    if (isUneconomic(u)) continue;
    state.selected.add(u.key);
  }
  resetConfirm();
}

function clearSection(status) {
  for (const u of state.utxos) {
    if (u.status === status) state.selected.delete(u.key);
  }
  resetConfirm();
}

function setStatus(message, cls = "") {
  state.status = message;
  state.statusClass = cls;
  state.statusHtml = "";
  state.copyText = cls === "bad" ? message : "";
  render();
}

// --- revalidation before building ---
async function liveUtxos(coins) {
  const addresses = [...new Set(coins.map((c) => c.address))];
  const live = new Map();
  for (const addr of addresses) {
    const list = await fetchUtxos(addr, state.network, { limit: 0 });
    for (const u of list) live.set(`${u.txid}:${u.vout}`, u);
  }
  for (const c of coins) {
    const u = live.get(c.key);
    if (!u || Number(u.value) !== Number(c.value)) {
      throw new Error("A selected UTXO changed or was spent. Nothing was built.");
    }
  }
}

async function revalidateBurn(coins, status) {
  await liveUtxos(coins);
  const metas = await pool(coins.map((c) => async () => fetchOutpointMeta(c.key)), 6);
  const ids = [];
  for (const meta of metas) {
    if (!meta.ok) throw new Error("Could not re-verify a selected UTXO. Nothing was built.");
    if (meta.runes && Object.keys(meta.runes).length) throw new Error("A selected UTXO now carries runes. Nothing was built.");
    const list = Array.isArray(meta.inscriptions) ? meta.inscriptions : [];
    if (list.length !== 1) throw new Error("A selected UTXO no longer has exactly one inscription. Nothing was built.");
    ids.push(list[0]);
  }
  const insMetas = await pool(ids.map((id) => async () => fetchInscriptionMeta(id)), 6);
  for (const m of insMetas) {
    if (!m.ok || m.offset !== 0) throw new Error("A selected inscription moved or is not at offset 0. Nothing was built.");
  }
  if (status === "DUPLICATE") {
    const byAddr = {};
    for (let i = 0; i < coins.length; i += 1) (byAddr[coins[i].address] = byAddr[coins[i].address] || []).push(ids[i]);
    for (const [addr, list] of Object.entries(byAddr)) {
      const verdicts = await verifyBitmapIds(addr, list);
      for (const id of list) {
        const v = verdicts[id];
        if (!v || v.verdict !== "duplicate") throw new Error("A duplicate bitmap verdict changed. Nothing was built.");
      }
    }
  } else if (status === "MINT") {
    const results = await classifyIds(ids);
    for (const id of ids) {
      const r = results[id];
      if (!r || r.kind !== "brc20_mint") throw new Error("A BRC-20 mint classification changed. Nothing was built.");
    }
  }
}

async function revalidateFreeSats(coins) {
  await liveUtxos(coins);
  const metas = await pool(coins.map((c) => async () => fetchOutpointMeta(c.key)), 6);
  for (const meta of metas) {
    if (!meta.ok) throw new Error("Could not re-verify a selected UTXO. Nothing was built.");
    if (meta.runes && Object.keys(meta.runes).length) throw new Error("A selected UTXO now carries runes. Nothing was built.");
    if (Array.isArray(meta.inscriptions) && meta.inscriptions.length) throw new Error("A selected UTXO now carries an inscription. Nothing was built.");
  }
}

async function revalidatePadding(coins) {
  await liveUtxos(coins);
  const metas = await pool(coins.map((c) => async () => fetchOutpointMeta(c.key)), 6);
  const ids = [];
  for (const meta of metas) {
    if (!meta.ok) throw new Error("Could not re-verify a selected UTXO. Nothing was built.");
    if (meta.runes && Object.keys(meta.runes).length) throw new Error("A selected UTXO now carries runes. Nothing was built.");
    const list = Array.isArray(meta.inscriptions) ? meta.inscriptions : [];
    if (list.length !== 1) throw new Error("A selected UTXO no longer has exactly one inscription. Nothing was built.");
    ids.push(list[0]);
  }
  const insMetas = await pool(ids.map((id) => async () => fetchInscriptionMeta(id)), 6);
  for (const m of insMetas) {
    if (!m.ok || m.offset !== 0) throw new Error("A selected inscription moved or is not at offset 0. Nothing was built.");
  }
  const results = await classifyIds(ids);
  for (const id of ids) {
    const r = results[id];
    if (!r || r.kind !== "other") throw new Error("A selected inscription is no longer a plain inscription. Nothing was built.");
  }
}

// --- actions ---
async function runBurn(status) {
  if (state.busy) return;
  if (status === "DUPLICATE" || status === "MINT") {
    const confirmKey = status === "DUPLICATE" ? "duplicates" : "mints";
    if (!state.confirm[confirmKey]) {
      setStatus("Confirm the burn first.", "bad");
      return;
    }
  }
  const coins = selectedIn(status);
  if (!coins.length) {
    setStatus("Select coins first.", "bad");
    return;
  }
  const pay = state.addrs?.payment?.address || "";
  if (!pay) {
    setStatus("The payment address is missing.", "bad");
    return;
  }
  const plan = planBurnBatches(coins, { paymentAddress: pay, feeRate: state.feeRate });
  if (!plan.ok) {
    setStatus(plan.error, "bad");
    return;
  }
  state.busy = true;
  state.status = "Checking the selected coins…";
  state.statusClass = "";
  state.statusHtml = "";
  state.copyText = "";
  render();
  const txids = [];
  const spentKeys = new Set();
  try {
    await revalidateBurn(coins, status);
    const totalBatches = plan.plans.length;
    for (let b = 0; b < plan.plans.length; b += 1) {
      const batchPlan = plan.plans[b];
      if (!verifyBurnSatFlow(batchPlan.ordered.map((c) => ({ value: c.value, offset: 0 })), batchPlan.outputs)) {
        throw new Error("The sat flow check failed. Nothing was built.");
      }
      state.status = `Batch ${b + 1} of ${totalBatches}: building…`;
      render();
      const inputs = batchPlan.ordered.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, address: u.address, pubkey: u.pubkey }));
      const built = await buildBurnReclaimPsbt({ inputs, paymentAddress: pay, outputs: batchPlan.outputs, feeRate: state.feeRate, network: state.network });
      state.status = `Batch ${b + 1} of ${totalBatches}: sign in your wallet…`;
      render();
      const signed = await signPsbt(state.walletId, built.psbtBase64, {
        inputs: inputs.map((input, index) => ({ index, address: input.address })),
        network: state.network,
      });
      const commitOutputs = batchPlan.outputs.map((o) => (
        o.kind === "burn"
          ? { kind: "burn", script: BURN_SCRIPT_HEX, value: "1" }
          : { kind: "clean", address: pay, value: String(o.value) }
      ));
      const final = await finalizeCommit(signed, {
        network: state.network,
        commitOutputs,
        expectedInputs: batchPlan.ordered.map((u) => ({ txid: u.txid, vout: u.vout })),
        inputValues: batchPlan.ordered.map((u) => u.value),
        expectedFee: batchPlan.fee,
      });
      state.status = `Batch ${b + 1} of ${totalBatches}: broadcasting…`;
      render();
      const result = await broadcastReclaim(final.hex, state.network, final.txid, { burn: true });
      if (!result.accepted) {
        if (result.uncertain) {
          for (const key of spentKeys) state.selected.delete(key);
          state.busy = false;
          state.status = "";
          state.statusClass = "bad";
          const sent = txids.length ? `${txLinks(txids)}<span>Already sent.</span>` : "";
          const current = `<a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a>`;
          state.statusHtml = `${sent}<span>Broadcast outcome uncertain. Check this transaction before retrying:</span> ${current}`;
          state.copyText = `Broadcast outcome uncertain. Check these transactions before retrying: ${[...txids, final.txid].join(" ")}`;
          render();
          return;
        }
        const nothing = b === 0 ? " Nothing was spent." : "";
        throw new Error(`Broadcast rejected: ${result.errors.join(" · ")}${nothing}`);
      }
      txids.push(final.txid);
      for (const u of batchPlan.ordered) spentKeys.add(u.key);
    }
    state.busy = false;
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    const links = txLinks(txids);
    await scan();
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    state.statusHtml = `${links}<span>Sent! Recovered sats confirm in 1 block.</span>`;
    render();
  } catch (error) {
    console.error("[reclaim]", error);
    for (const key of spentKeys) state.selected.delete(key);
    state.busy = false;
    const message = `Could not burn: ${error?.message || String(error)}`;
    state.status = "";
    state.statusClass = "bad";
    const sent = txids.length ? `${txLinks(txids)}<span>Already sent.</span>` : "";
    state.statusHtml = `${sent}<span>${escapeText(message)}</span>`;
    state.copyText = txids.length ? `${message} Already sent: ${txids.join(" ")}` : message;
    render();
  }
}

async function runFreeSats() {
  if (state.busy) return;
  const coins = selectedIn("FREE");
  if (!coins.length) {
    setStatus("Select free sats first.", "bad");
    return;
  }
  const pay = state.addrs?.payment?.address || "";
  if (!pay) {
    setStatus("The payment address is missing.", "bad");
    return;
  }
  const plan = planFreeSats(coins, { paymentAddress: pay, feeRate: state.feeRate });
  if (!plan.ok) {
    setStatus(plan.error, "bad");
    return;
  }
  state.busy = true;
  state.status = "Checking the selected coins…";
  state.statusClass = "";
  state.statusHtml = "";
  state.copyText = "";
  render();
  try {
    await revalidateFreeSats(coins);
    const inputs = plan.ordered.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, address: u.address, pubkey: u.pubkey }));
    const built = await buildConsolidatePsbt({ inputs, paymentAddress: pay, outputs: plan.outputs, feeRate: state.feeRate, network: state.network });
    state.status = "Sign the consolidation transaction in your wallet…";
    render();
    const signed = await signPsbt(state.walletId, built.psbtBase64, {
      inputs: inputs.map((input, index) => ({ index, address: input.address })),
      network: state.network,
    });
    const final = await finalizeCommit(signed, {
      network: state.network,
      commitOutputs: [{ address: pay, value: String(plan.output) }],
      expectedInputs: plan.ordered.map((u) => ({ txid: u.txid, vout: u.vout })),
      inputValues: plan.ordered.map((u) => u.value),
      expectedFee: plan.fee,
    });
    state.status = "Broadcasting…";
    render();
    const result = await broadcastReclaim(final.hex, state.network, final.txid);
    if (!result.accepted) {
      if (result.uncertain) {
        state.busy = false;
        state.status = "";
        state.statusClass = "bad";
        state.copyText = `Broadcast outcome uncertain. Check this transaction before retrying: ${final.txid}`;
        state.statusHtml = `Broadcast outcome uncertain. Check this transaction before retrying: <a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a>`;
        render();
        return;
      }
      throw new Error(`Broadcast rejected: ${result.errors.join(" · ")} Nothing was spent.`);
    }
    state.busy = false;
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    const banner = `<a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a><span>Sent! Recovered sats confirm in 1 block.</span>`;
    await scan();
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    state.statusHtml = banner;
    render();
  } catch (error) {
    console.error("[reclaim]", error);
    state.busy = false;
    state.statusHtml = "";
    state.status = `Could not consolidate: ${error?.message || String(error)}`;
    state.statusClass = "bad";
    state.copyText = state.status;
    render();
  }
}

async function runPadding() {
  if (state.busy) return;
  const coins = selectedIn("PADDING");
  if (!coins.length) {
    setStatus("Select padded UTXOs first.", "bad");
    return;
  }
  const pay = state.addrs?.payment?.address || "";
  const ord = state.addrs?.ordinals?.address || "";
  if (!pay || !ord) {
    setStatus("Wallet addresses are missing.", "bad");
    return;
  }
  const plan = planPadding(coins, { ordinalsAddress: ord, paymentAddress: pay, feeRate: state.feeRate });
  if (!plan.ok) {
    setStatus(plan.error, "bad");
    return;
  }
  state.busy = true;
  state.status = "Checking the selected coins…";
  state.statusClass = "";
  state.statusHtml = "";
  state.copyText = "";
  render();
  try {
    await revalidatePadding(plan.ordered);
    const inputs = plan.ordered.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, address: u.address, pubkey: u.pubkey }));
    const built = await buildPaddingSplitPsbt({ inputs, ordinalsAddress: ord, paymentAddress: pay, outputs: plan.outputs, feeRate: state.feeRate, network: state.network });
    state.status = "Sign the split transaction in your wallet…";
    render();
    const signed = await signPsbt(state.walletId, built.psbtBase64, {
      inputs: inputs.map((input, index) => ({ index, address: input.address })),
      network: state.network,
    });
    const commitOutputs = plan.outputs.map((o) => ({ address: o.kind === "keep" ? ord : pay, value: String(o.value) }));
    const final = await finalizeCommit(signed, {
      network: state.network,
      commitOutputs,
      expectedInputs: plan.ordered.map((u) => ({ txid: u.txid, vout: u.vout })),
      inputValues: plan.ordered.map((u) => u.value),
      expectedFee: plan.fee,
    });
    state.status = "Broadcasting…";
    render();
    const result = await broadcastReclaim(final.hex, state.network, final.txid);
    if (!result.accepted) {
      if (result.uncertain) {
        state.busy = false;
        state.status = "";
        state.statusClass = "bad";
        state.copyText = `Broadcast outcome uncertain. Check this transaction before retrying: ${final.txid}`;
        state.statusHtml = `Broadcast outcome uncertain. Check this transaction before retrying: <a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a>`;
        render();
        return;
      }
      throw new Error(`Broadcast rejected: ${result.errors.join(" · ")} Nothing was spent.`);
    }
    state.busy = false;
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    const banner = `<a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a><span>Sent! Recovered sats confirm in 1 block.</span>`;
    await scan();
    state.status = "";
    state.statusClass = "ok";
    state.copyText = "";
    state.statusHtml = banner;
    render();
  } catch (error) {
    console.error("[reclaim]", error);
    state.busy = false;
    state.statusHtml = "";
    state.status = `Could not split: ${error?.message || String(error)}`;
    state.statusClass = "bad";
    state.copyText = state.status;
    render();
  }
}

// --- rendering ---
function inscriptionPage(id) {
  return `https://ordinals.com/inscription/${encodeURIComponent(id)}`;
}

function inscriptionLine(ins) {
  if (!ins || !ins.id) return "";
  const id = String(ins.id);
  const link = state.network === "mainnet"
    ? `<a href="${inscriptionPage(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`
    : escapeText(shortId(id));
  const type = ins.contentType || "unknown";
  const offset = ins.offset != null ? `offset ${ins.offset}` : "offset ?";
  const kind = ins.kind && ins.kind !== "other" ? ` · ${ins.kind}` : "";
  const tick = ins.tick ? ` · ${ins.tick}${ins.amt ? ` ${ins.amt}` : ""}` : "";
  let extra = "";
  if (ins.kind === "bitmap" && ins.verdict === "duplicate") {
    const first = ins.first_id
      ? ` · first valid: <a href="${inscriptionPage(ins.first_id)}" target="_blank" rel="noopener noreferrer">#${escapeText(String(ins.first_number ?? "?"))}</a>`
      : "";
    extra = `<div class="reclaim-utxo-meta">Duplicate (${escapeText(ins.reason || "not_first")})${first}</div>`;
  }
  return `<div class="reclaim-ins-row"><div class="reclaim-utxo-meta">${link} · ${escapeText(type)} · ${escapeText(offset)}${escapeText(kind)}${escapeText(tick)}</div></div>${extra}`;
}

function uneconomicNote(u) {
  if (!isUneconomic(u)) return "";
  return `<div class="reclaim-uneconomic">Uneconomical at current fee.</div>`;
}

function bitmapName(ins) {
  if (ins && ins.bitmapNumber !== undefined && ins.bitmapNumber !== null && ins.bitmapNumber !== "") return `${ins.bitmapNumber}.bitmap`;
  return shortId(ins?.id || "");
}

function insLink(id, text) {
  if (!id) return escapeText(text);
  if (state.network === "mainnet") return `<a href="${inscriptionPage(id)}" target="_blank" rel="noopener noreferrer">${escapeText(text)}</a>`;
  return escapeText(text);
}

function txLink(txid, text) {
  if (!txid) return escapeText(text);
  if (state.network === "mainnet") return `<a href="https://mempool.space/tx/${encodeURIComponent(txid)}" target="_blank" rel="noopener noreferrer">${escapeText(text)}</a>`;
  return escapeText(text);
}

function txLinks(txids) {
  return txids.map((txid) => `<a href="https://mempool.space/tx/${encodeURIComponent(txid)}" target="_blank" rel="noopener noreferrer">${escapeText(txid)}</a>`).join("");
}

function compactRowHtml(u, { checked, badge, badgeClass, disabled, nameHtml, detailsHtml }) {
  const key = escapeText(u.key);
  const open = state.openDetails.has(u.key);
  return `<div class="reclaim-row-compact${checked ? " selected" : ""}${disabled ? " disabled" : ""}">
    <input type="checkbox" data-reclaim-select="${key}"${checked ? " checked" : ""}${disabled || state.busy ? " disabled" : ""} aria-label="Select ${escapeText(shortOutpoint(u))}">
    <span class="reclaim-row-name">${nameHtml}</span>
    <span class="reclaim-row-sats">· ${u.value.toLocaleString("en-US")} sats</span>
    <details class="reclaim-details" data-reclaim-details="${key}"${open ? " open" : ""}>
      <summary>Details</summary>
      <div class="reclaim-details-body">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge ${badgeClass}">${escapeText(badge)}</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        ${detailsHtml}
      </div>
    </details>
  </div>`;
}

function sectionReceive(status) {
  const coins = sectionItems(status).filter((u) => !isUneconomic(u));
  if (!coins.length) return { amount: 0, ok: false, count: 0 };
  const pay = state.addrs?.payment?.address || "";
  const ord = state.addrs?.ordinals?.address || "";
  if (!pay) return { amount: 0, ok: false, count: coins.length };
  let plan;
  if (status === "DUPLICATE" || status === "MINT") plan = planBurnBatches(coins, { paymentAddress: pay, feeRate: state.feeRate });
  else if (status === "FREE") plan = planFreeSats(coins, { paymentAddress: pay, feeRate: state.feeRate });
  else if (status === "PADDING") {
    if (!ord) return { amount: 0, ok: false, count: coins.length };
    plan = planPadding(coins, { ordinalsAddress: ord, paymentAddress: pay, feeRate: state.feeRate });
  } else return { amount: 0, ok: false, count: coins.length };
  const amount = plan.ok ? (status === "FREE" ? plan.output : plan.cleanTotal) : 0;
  return { amount, ok: plan.ok, count: coins.length };
}

function summaryButton(status, label, info) {
  if (!info.count) return "";
  const amount = info.ok ? `${info.amount.toLocaleString("en-US")} sats` : "not economical";
  return `<button type="button" class="chip reclaim-total-btn" data-reclaim-select-section="${status}"${info.ok && !state.busy ? "" : " disabled"}>${escapeText(label)} · ${escapeText(amount)}</button>`;
}

function burnSectionHtml(status, title, description, selectLabel, clearLabel, warnHtml) {
  const rows = sectionItems(status);
  if (!rows.length) return "";
  const skipped = rows.filter(isUneconomic).length;
  const selected = selectedIn(status);
  const open = state.openSections.has(status);
  const badge = status === "DUPLICATE" ? "DUPLICATE BITMAP" : "BRC-20 MINT";
  const badgeClass = status === "DUPLICATE" ? "inscribed" : "padding";
  const rowsHtml = rows.map((u) => {
    const uneconomic = isUneconomic(u);
    const checked = state.selected.has(u.key) && !uneconomic;
    const ins = u.inscriptions[0] || {};
    const name = status === "DUPLICATE"
      ? bitmapName(ins)
      : (ins.tick ? `${ins.tick}${ins.amt ? ` ${ins.amt}` : ""}` : shortId(ins.id || ""));
    const nameHtml = insLink(ins.id, name);
    const detailsHtml = `${u.inscriptions.map(inscriptionLine).join("")}<div class="reclaim-utxo-meta">${escapeText(u.reason)}</div>${uneconomicNote(u)}`;
    return compactRowHtml(u, { checked, badge, badgeClass, disabled: uneconomic, nameHtml, detailsHtml });
  }).join("");
  return `<div class="reclaim-section">
    <h4>${escapeText(title)} (${rows.length})</h4>
    <p>${escapeText(description)}</p>
    ${warnHtml || ""}
    <span class="reclaim-warn-actions">
      <button type="button" class="chip" data-reclaim-toggle-section="${status}">${open ? "Hide list" : "Choose manually"}</button>
      ${open ? `<button type="button" class="chip" data-reclaim-select-section="${status}"${state.busy ? " disabled" : ""}>${escapeText(selectLabel)}</button>` : ""}
      ${open ? `<button type="button" class="chip" data-reclaim-clear-section="${status}"${selected.length && !state.busy ? "" : " disabled"}>${escapeText(clearLabel)}</button>` : ""}
      ${skipped ? `<span class="reclaim-empty">${skipped} skipped: not economical at this fee</span>` : ""}
    </span>
    ${open ? `<div class="reclaim-list">${rowsHtml}</div>` : ""}
  </div>`;
}

function freeSectionHtml() {
  const rows = sectionItems("FREE");
  if (!rows.length) return "";
  const skipped = rows.filter(isUneconomic).length;
  const selected = selectedIn("FREE");
  const open = state.openSections.has("FREE");
  const rowsHtml = rows.map((u) => {
    const uneconomic = isUneconomic(u);
    const checked = state.selected.has(u.key) && !uneconomic;
    const nameHtml = txLink(u.txid, shortOutpoint(u));
    const detailsHtml = `<div class="reclaim-utxo-meta">${escapeText(u.role)} address · ${escapeText(shortAddress(u.address))}</div>${uneconomicNote(u)}`;
    return compactRowHtml(u, { checked, badge: "FREE", badgeClass: "clean", disabled: uneconomic, nameHtml, detailsHtml });
  }).join("");
  return `<div class="reclaim-section">
    <h4>Free sats (${rows.length})</h4>
    <p>UTXOs with no inscriptions and no runes, confirmed by every available index. They are merged into one clean output.</p>
    <span class="reclaim-warn-actions">
      <button type="button" class="chip" data-reclaim-toggle-section="FREE">${open ? "Hide list" : "Choose manually"}</button>
      ${open ? `<button type="button" class="chip" data-reclaim-select-section="FREE"${state.busy ? " disabled" : ""}>Select all free sats</button>` : ""}
      ${open ? `<button type="button" class="chip" data-reclaim-clear-section="FREE"${selected.length && !state.busy ? "" : " disabled"}>Clear free sats</button>` : ""}
      ${skipped ? `<span class="reclaim-empty">${skipped} skipped: not economical at this fee</span>` : ""}
    </span>
    ${open ? `<div class="reclaim-list">${rowsHtml}</div>` : ""}
  </div>`;
}

function paddingSectionHtml() {
  const rows = sectionItems("PADDING");
  if (!rows.length) return "";
  const skipped = rows.filter(isUneconomic).length;
  const selected = selectedIn("PADDING");
  const open = state.openSections.has("PADDING");
  const rowsHtml = rows.map((u) => {
    const uneconomic = isUneconomic(u);
    const checked = state.selected.has(u.key) && !uneconomic;
    const ins = u.inscriptions[0] || {};
    const nameHtml = insLink(ins.id, shortId(ins.id || ""));
    const detailsHtml = `${u.inscriptions.map(inscriptionLine).join("")}<div class="reclaim-utxo-meta">${escapeText(u.reason)}</div>${uneconomicNote(u)}`;
    return compactRowHtml(u, { checked, badge: "PADDING", badgeClass: "padding", disabled: uneconomic, nameHtml, detailsHtml });
  }).join("");
  return `<div class="reclaim-section">
    <h4>Extra sats in inscriptions (${rows.length})</h4>
    <p>Each inscription stays on ${POSTAGE} sats at your ordinals address; the extra sats go to your payment address. The fee is taken from the last clean output.</p>
    <span class="reclaim-warn-actions">
      <button type="button" class="chip" data-reclaim-toggle-section="PADDING">${open ? "Hide list" : "Choose manually"}</button>
      ${open ? `<button type="button" class="chip" data-reclaim-select-section="PADDING"${state.busy ? " disabled" : ""}>Select all</button>` : ""}
      ${open ? `<button type="button" class="chip" data-reclaim-clear-section="PADDING"${selected.length && !state.busy ? "" : " disabled"}>Clear</button>` : ""}
      ${skipped ? `<span class="reclaim-empty">${skipped} skipped: not economical at this fee</span>` : ""}
    </span>
    ${open ? `<div class="reclaim-list">${rowsHtml}</div>` : ""}
  </div>`;
}

function transferSectionHtml() {
  const rows = sectionItems("TRANSFER");
  if (!rows.length) return "";
  const open = state.openSections.has("TRANSFER");
  const rowsHtml = rows.map((u) => {
    const ins = u.inscriptions[0] || {};
    const tick = ins.tick ? `${escapeText(ins.tick)}${ins.amt ? ` ${escapeText(ins.amt)}` : ""}` : "unknown ticker";
    return `<div class="reclaim-utxo disabled">
      <div class="reclaim-utxo-main">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge protected">BRC-20 TRANSFER</span>
          <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        ${u.inscriptions.map(inscriptionLine).join("")}
        <div class="reclaim-utxo-meta">${tick} · ${escapeText(u.reason)}</div>
      </div>
    </div>`;
  }).join("");
  return `<div class="reclaim-section">
    <h4>BRC-20 transfers (locked) (${rows.length})</h4>
    <p>These may still hold tokens. They are shown for reference only and can never be selected.</p>
    <span class="reclaim-warn-actions">
      <button type="button" class="chip" data-reclaim-toggle-section="TRANSFER">${open ? "Hide list" : "Show list"}</button>
    </span>
    ${open ? `<div class="reclaim-list">${rowsHtml}</div>` : ""}
  </div>`;
}

function protectedSectionHtml() {
  const rows = sectionItems("PROTECTED");
  if (!rows.length) return "";
  const rowsHtml = rows.map((u) => `<div class="reclaim-utxo disabled">
    <div class="reclaim-utxo-main">
      <div class="reclaim-utxo-top">
        <span class="reclaim-badge protected">PROTECTED</span>
        <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
        <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
      </div>
      ${u.inscriptions.map(inscriptionLine).join("")}
      <div class="reclaim-utxo-meta">${escapeText(u.reason)}</div>
    </div>
  </div>`).join("");
  let body = "";
  if (state.showProtectedWarn) {
    body = `<div class="reclaim-warn">
      <span>These coins hold valid bitmaps, .seal, runes or other inscriptions. Spending them can destroy them forever.</span>
      <span class="reclaim-warn-actions">
        <button type="button" class="chip" data-reclaim-protected-cancel>Cancel</button>
        <button type="button" class="chip" data-reclaim-protected-show>Show</button>
      </span>
    </div>`;
  } else if (state.protectedOpen) {
    body = `<div class="reclaim-list">${rowsHtml}</div>`;
  } else {
    body = `<button type="button" class="chip" data-reclaim-protected-open>Show protected</button>`;
  }
  return `<div class="reclaim-section">
    <h4>Protected (${rows.length})</h4>
    <p>These coins are never selectable and never enter a transaction.</p>
    ${body}
  </div>`;
}

function renderBar() {
  const bar = document.querySelector("#reclaim-bar");
  if (!bar) return;
  const status = selectedStatus();
  const coins = status ? selectedIn(status) : [];
  const plan = status ? sectionPlan(status) : null;
  const hasStatus = !!(state.status || state.statusHtml);
  if (!coins.length && !hasStatus && !state.showBrc20Warn) {
    bar.innerHTML = "";
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  let html = "";
  if (state.showBrc20Warn) {
    html += `<div class="reclaim-warn reclaim-bar-warn">
      <span>These are BRC-20 mint inscriptions. Moving a mint does not change your BRC-20 balance. The inscription itself will be burned. Continue?</span>
      <span class="reclaim-warn-actions">
        <button type="button" class="chip" data-reclaim-brc20-cancel${state.busy ? " disabled" : ""}>Cancel</button>
        <button type="button" class="chip" data-reclaim-brc20-continue${state.busy ? " disabled" : ""}>Continue</button>
      </span>
    </div>`;
  }
  if (coins.length) {
    html += `<div class="reclaim-bar-info">`;
    html += `<span class="reclaim-bar-count">${coins.length} selected</span>`;
    if (plan && plan.ok) {
      const receive = status === "FREE" ? plan.output : plan.cleanTotal;
      html += `<span class="reclaim-bar-fee">Fee ${plan.fee.toLocaleString("en-US")} sats</span>`;
      html += `<span class="reclaim-bar-receive">You receive ${receive.toLocaleString("en-US")} sats</span>`;
      if (status === "PADDING") {
        html += `<span class="reclaim-bar-kept">Inscriptions kept: ${coins.length} on ${POSTAGE} sats each at your ordinals address</span>`;
      }
    } else if (plan && !plan.ok) {
      html += `<span class="reclaim-bar-error">${escapeText(plan.error)}</span>`;
    }
    html += `</div>`;
    if (status === "DUPLICATE" || status === "MINT") {
      const key = status === "DUPLICATE" ? "duplicates" : "mints";
      const what = status === "DUPLICATE" ? "duplicate bitmaps" : "BRC-20 mint inscriptions";
      const burned = plan && plan.ok ? plan.burned : coins.length;
      if (!state.confirmOpen[key]) {
        html += `<div class="reclaim-bar-actions"><button type="button" class="inscribe" data-reclaim-burn-open="${status}"${state.busy || !plan?.ok ? " disabled" : ""}>Burn ${burned} ${what}</button></div>`;
      } else {
        const confirmed = state.confirm[key];
        const label = status === "DUPLICATE"
          ? "I understand these duplicate inscriptions will be burned forever."
          : "I understand these BRC-20 mint inscriptions will be burned forever.";
        html += `<div class="reclaim-bar-confirm">
          <div class="reclaim-warn"><span>These inscriptions will be burned forever.</span></div>
          <label class="reclaim-bar-check"><input type="checkbox" data-reclaim-confirm="${key}"${confirmed ? " checked" : ""}${state.busy ? " disabled" : ""}> ${escapeText(label)}</label>
          <button type="button" class="inscribe" data-reclaim-burn="${status}"${state.busy || !confirmed || !plan?.ok ? " disabled" : ""}>Burn ${burned} ${what}</button>
        </div>`;
      }
    } else if (status === "FREE") {
      html += `<div class="reclaim-bar-actions"><button type="button" class="inscribe" data-reclaim-free${state.busy || !plan?.ok ? " disabled" : ""}>Consolidate free sats</button></div>`;
    } else if (status === "PADDING") {
      html += `<div class="reclaim-bar-actions"><button type="button" class="inscribe" data-reclaim-padding${state.busy || !plan?.ok ? " disabled" : ""}>Split ${coins.length} padded UTXO${coins.length === 1 ? "" : "s"}</button></div>`;
    }
  }
  if (hasStatus) {
    const copyText = state.copyText || state.status || (state.statusHtml ? state.statusHtml.replace(/<[^>]+>/g, "") : "");
    const copyBtn = state.statusClass === "bad" && copyText
      ? `<button type="button" class="chip reclaim-copy" data-reclaim-copy>Copy</button>`
      : "";
    if (state.statusHtml) {
      html += `<div class="reclaim-bar-status reclaim-sent ${state.statusClass}">${state.statusHtml}${copyBtn}</div>`;
    } else {
      html += `<div class="reclaim-bar-status reclaim-status ${state.statusClass}">${escapeText(state.status)}${copyBtn}</div>`;
    }
  }
  bar.innerHTML = html;
}

export function render() {
  const body = document.querySelector("#reclaim-dialog-body");
  if (!body) return;
  const scrollTop = body.scrollTop;
  const dialog = document.querySelector("#reclaim-dialog");
  const dialogScroll = dialog?.scrollTop || 0;
  if (state.scanning && !state.scanned) {
    body.innerHTML = `
      <div class="reclaim-head">
        <div>
          <h3 id="reclaim-dialog-title">Reclaim Sats</h3>
          <p>Recover spendable sats from padded UTXOs and consolidate dust. Non-custodial: your wallet signs every transaction.</p>
        </div>
      </div>
      <p class="result reclaim-status">${escapeText(state.progress || "Reading your coins…")}</p>
    `;
    body.scrollTop = scrollTop;
    if (dialog) dialog.scrollTop = dialogScroll;
    renderBar();
    return;
  }

  const utxos = state.utxos;
  const counts = {
    DUPLICATE: sectionItems("DUPLICATE").length,
    MINT: sectionItems("MINT").length,
    FREE: sectionItems("FREE").length,
    PADDING: sectionItems("PADDING").length,
    TRANSFER: sectionItems("TRANSFER").length,
    PROTECTED: sectionItems("PROTECTED").length,
  };
  const totalSats = utxos.reduce((sum, u) => sum + u.value, 0);
  const fee = state.feeRate;

  const head = `
    <div class="reclaim-head">
      <div>
        <h3 id="reclaim-dialog-title">Reclaim Sats</h3>
        <p>Recover spendable sats from padded UTXOs and consolidate dust. Non-custodial: your wallet signs every transaction.</p>
      </div>
      <div class="reclaim-tools">
        <label class="reclaim-fee-label">Fee rate <input type="number" id="reclaim-fee" min="1" max="10000" step="0.1" value="${escapeText(String(fee))}"${state.busy ? " disabled" : ""}> sat/vB</label>
        <button type="button" class="chip" id="reclaim-scan"${state.scanning || state.busy ? " disabled" : ""}>Scan again</button>
      </div>
    </div>
  `;

  const nets = {
    DUPLICATE: sectionReceive("DUPLICATE"),
    MINT: sectionReceive("MINT"),
    FREE: sectionReceive("FREE"),
    PADDING: sectionReceive("PADDING"),
  };
  const totalReceive = Object.values(nets).reduce((sum, info) => sum + (info.ok ? info.amount : 0), 0);
  const total = `
    <div class="reclaim-total">
      <span>You can reclaim</span>
      <b>${totalReceive.toLocaleString("en-US")} sats</b>
    </div>
    <div class="reclaim-total-actions">
      ${summaryButton("DUPLICATE", "Duplicate bitmaps", nets.DUPLICATE)}
      ${summaryButton("MINT", "Free BRC-20", nets.MINT)}
      ${summaryButton("FREE", "Free sats", nets.FREE)}
      ${summaryButton("PADDING", "Extra sats", nets.PADDING)}
    </div>
  `;

  const summary = `
    <div class="reclaim-summary">
      ${state.walletName ? `<span class="reclaim-chip">${escapeText(state.walletName)}</span>` : ""}
      <span class="reclaim-chip">${utxos.length} UTXO${utxos.length === 1 ? "" : "s"}</span>
      <span class="reclaim-chip">${counts.DUPLICATE} duplicate</span>
      <span class="reclaim-chip">${counts.MINT} mint</span>
      <span class="reclaim-chip">${counts.FREE} free</span>
      <span class="reclaim-chip">${counts.PADDING} padding</span>
      <span class="reclaim-chip">${counts.TRANSFER} transfer</span>
      <span class="reclaim-chip">${counts.PROTECTED} protected</span>
      <span class="reclaim-chip">${totalSats.toLocaleString("en-US")} sats</span>
    </div>
  `;

  const sections = [
    burnSectionHtml(
      "DUPLICATE",
      "Duplicate bitmaps",
      "Proven duplicate bitmaps only: one inscription, offset 0, no runes, confirmed. Each duplicate is burned in a 1-sat OP_RETURN or in the fee.",
      "Select all duplicates",
      "Clear duplicates",
      "",
    ),
    burnSectionHtml(
      "MINT",
      "Free BRC-20",
      "BRC-20 mint inscriptions only: strict JSON, op mint, one inscription, offset 0, no runes, confirmed. Moving a mint does not change your BRC-20 balance; the inscription is burned.",
      "Select all free BRC-20",
      "Clear free BRC-20",
      "",
    ),
    freeSectionHtml(),
    paddingSectionHtml(),
    transferSectionHtml(),
    protectedSectionHtml(),
  ].join("");

  body.innerHTML = `${head}${total}${summary}${sections}`;
  body.scrollTop = scrollTop;
  if (dialog) dialog.scrollTop = dialogScroll;
  renderBar();
}

// --- events ---
function onChange(event) {
  const feeInput = event.target.closest("#reclaim-fee");
  if (feeInput) {
    const value = Math.max(1, Math.min(10000, Number(feeInput.value) || 1));
    state.feeRate = value;
    resetConfirm();
    render();
    return;
  }
  const confirmBox = event.target.closest("[data-reclaim-confirm]");
  if (confirmBox) {
    state.confirm[confirmBox.dataset.reclaimConfirm] = confirmBox.checked;
    render();
    return;
  }
  const selectBox = event.target.closest("[data-reclaim-select]");
  if (selectBox) {
    const key = selectBox.dataset.reclaimSelect;
    if (selectBox.checked) {
      const item = state.utxos.find((u) => u.key === key);
      if (item) clearOtherSections(item.status);
      state.selected.add(key);
    } else {
      state.selected.delete(key);
    }
    resetConfirm();
    render();
  }
}

function onClick(event) {
  if (event.target.closest("#reclaim-scan")) {
    scan();
    return;
  }
  const selectBtn = event.target.closest("[data-reclaim-select-section]");
  if (selectBtn) {
    const status = selectBtn.dataset.reclaimSelectSection;
    if (status === "MINT" && !state.brc20Warned) {
      state.showBrc20Warn = true;
      render();
      return;
    }
    selectSection(status);
    render();
    return;
  }
  const clearBtn = event.target.closest("[data-reclaim-clear-section]");
  if (clearBtn) {
    clearSection(clearBtn.dataset.reclaimClearSection);
    render();
    return;
  }
  const toggleBtn = event.target.closest("[data-reclaim-toggle-section]");
  if (toggleBtn) {
    const status = toggleBtn.dataset.reclaimToggleSection;
    if (state.openSections.has(status)) state.openSections.delete(status);
    else state.openSections.add(status);
    render();
    return;
  }
  const burnOpen = event.target.closest("[data-reclaim-burn-open]");
  if (burnOpen) {
    const status = burnOpen.dataset.reclaimBurnOpen;
    const key = status === "DUPLICATE" ? "duplicates" : "mints";
    state.confirmOpen[key] = true;
    render();
    return;
  }
  if (event.target.closest("[data-reclaim-copy]")) {
    const text = state.copyText || state.status || (state.statusHtml ? state.statusHtml.replace(/<[^>]+>/g, "") : "");
    if (text && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        const btn = event.target.closest("[data-reclaim-copy]");
        if (btn) btn.textContent = "Copied";
      }).catch(() => {});
    }
    return;
  }
  if (event.target.closest("[data-reclaim-brc20-cancel]")) {
    state.showBrc20Warn = false;
    render();
    return;
  }
  if (event.target.closest("[data-reclaim-brc20-continue]")) {
    state.brc20Warned = true;
    state.showBrc20Warn = false;
    selectSection("MINT");
    render();
    return;
  }
  const burnBtn = event.target.closest("[data-reclaim-burn]");
  if (burnBtn) {
    runBurn(burnBtn.dataset.reclaimBurn);
    return;
  }
  if (event.target.closest("[data-reclaim-free]")) {
    runFreeSats();
    return;
  }
  if (event.target.closest("[data-reclaim-padding]")) {
    runPadding();
    return;
  }
  if (event.target.closest("[data-reclaim-protected-open]")) {
    state.showProtectedWarn = true;
    render();
    return;
  }
  if (event.target.closest("[data-reclaim-protected-cancel]")) {
    state.showProtectedWarn = false;
    render();
    return;
  }
  if (event.target.closest("[data-reclaim-protected-show]")) {
    state.protectedOpen = true;
    state.showProtectedWarn = false;
    render();
  }
}

export function bind() {
  if (bound) return;
  bound = true;
  const dialog = document.querySelector("#reclaim-dialog");
  document.querySelector("#reclaim-dialog-close")?.addEventListener("click", () => dialog?.close());
  let backdropDown = false;
  dialog?.addEventListener("pointerdown", (event) => {
    backdropDown = event.target === dialog;
  });
  dialog?.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const fromBackdrop = backdropDown;
    backdropDown = false;
    if (!fromBackdrop) return;
    if (state.busy) return;
    dialog.close();
  });
  dialog?.addEventListener("change", onChange);
  dialog?.addEventListener("click", onClick);
  dialog?.addEventListener("toggle", (event) => {
    const details = event.target;
    if (!details || !details.dataset || !details.dataset.reclaimDetails) return;
    const key = details.dataset.reclaimDetails;
    if (details.open) state.openDetails.add(key);
    else state.openDetails.delete(key);
  }, true);
}

export async function openReclaimDialog({ walletId, walletName, network = "mainnet" } = {}) {
  const dialog = document.querySelector("#reclaim-dialog");
  const body = document.querySelector("#reclaim-dialog-body");
  if (!dialog || !body) return;
  bind();
  state.walletId = walletId || "";
  state.walletName = walletName || "";
  state.network = network || "mainnet";
  state.addrs = null;
  state.utxos = [];
  state.selected.clear();
  state.openSections.clear();
  state.openDetails.clear();
  state.scanned = false;
  state.status = "";
  state.statusClass = "";
  state.statusHtml = "";
  state.copyText = "";
  state.progress = "";
  state.brc20Warned = false;
  state.showBrc20Warn = false;
  state.protectedOpen = false;
  state.showProtectedWarn = false;
  resetConfirm();
  if (!dialog.open) dialog.showModal();
  if (!state.walletId) {
    state.status = "Connect a wallet first.";
    state.statusClass = "bad";
    render();
    return;
  }
  if (state.scanning) {
    render();
    return;
  }
  state.scanning = true;
  state.scanned = false;
  render();
  if (!state.feeLoaded) {
    state.feeRate = await loadFeeRate();
    state.feeLoaded = true;
  }
  state.scanning = false;
  await scan();
}
