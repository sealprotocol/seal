// Reclaim Sats: recover spendable sats from padded UTXOs and consolidate dust.
//
// Loaded on demand from app.js (`import("./reclaim.js?v=2")`). It reuses the
// shared wallet adapter (wallet.js) and the inscription engine (inscribe.js):
// no BTC logic is duplicated here. The scan is fail-closed: any UTXO whose
// inscription status cannot be verified is marked PROTECTED, never clean.

import { getAddresses, getDirtyOutpoints, signPsbt } from "./wallet.js?v=36";
import {
  broadcastFast,
  buildConsolidatePsbt,
  buildSplitPaddingPsbt,
  fetchCleanOutpoints,
  fetchInscribedOutpoints,
  fetchUtxos,
  finalizeCommit,
  inputVsizeForAddress,
  outputVsizeForAddress,
} from "./inscribe.js?v=15";

const POSTAGE = 546;
const DUST = 330;
const CLEAN_MIN = 546;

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

const state = {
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
  splitKey: "",
  includeInscribed: false,
  busy: false,
  status: "",
  statusClass: "",
  statusHtml: "",
  protectedOpen: false,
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

async function verifyBitmapIds(address, ids) {
  try {
    const res = await fetch("/api/bitmaps/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, ids }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return { ok: false, valid: new Set() };
    const data = await res.json();
    if (data.status !== "ready" || !Array.isArray(data.bitmaps)) return { ok: false, valid: new Set() };
    return { ok: true, valid: new Set(data.bitmaps.map((bitmap) => bitmap.id).filter(Boolean)) };
  } catch {
    return { ok: false, valid: new Set() };
  }
}

async function fetchInscriptionMeta(id, sealIds) {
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
    const contentLength = Number(info?.content_length) || 0;
    let preview = "";
    let isSeal = sealIds.has(id);
    const plain = contentType.startsWith("text/plain");
    const json = contentType.startsWith("application/json");
    if ((plain || json) && contentLength > 0 && contentLength <= (plain ? 64 : 4096)) {
      try {
        const bodyRes = await fetch(`https://ordinals.com/content/${encodeURIComponent(id)}`, {
          signal: AbortSignal.timeout(15000),
        });
        if (!bodyRes.ok) {
          if (plain) return { ok: false };
        } else {
          preview = (await bodyRes.text()).slice(0, plain ? 64 : 240);
          if (plain && /^\d+\.seal$/.test(preview.trim())) isSeal = true;
        }
      } catch {
        if (plain) return { ok: false };
      }
    }
    return {
      ok: true,
      id,
      contentType,
      contentLength,
      offset: Number.isFinite(offset) ? offset : null,
      preview,
      isSeal,
      number: info?.number,
      height: info?.height,
      address: info?.address,
      output: info?.output,
      value: info?.value,
    };
  } catch {
    return { ok: false };
  }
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

async function classifyUtxo(u, entry, ctx) {
  const { dirtyKeys, inscribedKeys, canVerify, bsOk, bsClean, sealIds } = ctx;
  const key = `${u.txid}:${u.vout}`;
  const item = {
    key,
    txid: u.txid,
    vout: u.vout,
    value: Number(u.value),
    address: entry.address,
    role: entry.role,
    pubkey: entry.pubkey,
    status: "CLEAN",
    reason: "",
    inscriptions: [],
  };

  if (!canVerify) {
    item.status = "PROTECTED";
    item.reason = "Could not verify inscriptions (wallet and index checks failed).";
    return item;
  }

  const inDirty = dirtyKeys.has(key);
  const inInscribed = inscribedKeys.has(key);
  // blockspace.to is the rune index. On mainnet a failure must not look like
  // "clean": every candidate is checked for runes, or kept protected.
  if (state.network === "mainnet" && !bsOk) {
    const meta = await fetchOutpointMeta(key);
    if (!meta.ok || (meta.runes && Object.keys(meta.runes).length)) {
      item.status = "PROTECTED";
      item.reason = !meta.ok
        ? "Could not verify this UTXO (rune index unavailable)."
        : "This UTXO carries runes.";
      return item;
    }
    if (!meta.inscriptions.length && !inDirty && !inInscribed) return item;
    return classifyInscriptions(item, meta, sealIds);
  }
  const bsCleanKey = bsOk ? bsClean.has(key) : state.network !== "mainnet";
  if (!inDirty && !inInscribed && bsCleanKey) return item;

  // Suspicious or inscribed: verify on ordinals.com (mainnet only).
  if (state.network !== "mainnet") {
    item.status = "PROTECTED";
    item.reason = "Inscription metadata is only available on mainnet.";
    return item;
  }
  const meta = await fetchOutpointMeta(key);
  return classifyInscriptions(item, meta, sealIds);
}

function pureDuplicateDetails(details, bitmapDetails) {
  return bitmapDetails.length > 0
    && details.length === bitmapDetails.length
    && bitmapDetails.every((detail) => detail.duplicateBitmap === true);
}

async function classifyInscriptions(item, meta, sealIds) {
  if (!meta.ok) {
    item.status = "PROTECTED";
    item.reason = "Could not verify this UTXO's inscriptions.";
    return item;
  }
  if (meta.runes && Object.keys(meta.runes).length) {
    item.status = "PROTECTED";
    item.reason = "This UTXO carries runes.";
    return item;
  }
  if (!meta.inscriptions.length) {
    item.status = "PROTECTED";
    item.reason = "Inscription check mismatch; keeping protected.";
    return item;
  }

  const details = await Promise.all(meta.inscriptions.map((id) => fetchInscriptionMeta(id, sealIds)));
  if (details.some((detail) => !detail.ok)) {
    item.status = "PROTECTED";
    item.reason = "Could not read inscription metadata.";
    return item;
  }
  item.inscriptions = details;

  if (details.some((detail) => detail.isSeal)) {
    item.status = "PROTECTED";
    item.reason = "Contains a valid .seal inscription.";
    return item;
  }
  const bitmapDetails = details.filter((detail) => (
    String(detail.contentType || "").startsWith("text/plain")
    && /^\d+\.bitmap$/.test(String(detail.preview || "").trim())
  ));
  if (bitmapDetails.length) {
    const verdict = await verifyBitmapIds(item.address, bitmapDetails.map((detail) => detail.id));
    if (!verdict.ok) {
      item.status = "PROTECTED";
      item.reason = "Could not verify whether this bitmap is the first valid one.";
      return item;
    }
    for (const detail of bitmapDetails) detail.duplicateBitmap = !verdict.valid.has(detail.id);
    if (bitmapDetails.some((detail) => !detail.duplicateBitmap)) {
      item.status = "PROTECTED";
      item.reason = "Contains the first valid bitmap for its block.";
      return item;
    }
    if (pureDuplicateDetails(details, bitmapDetails)) {
      item.duplicateBitmap = true;
      item.status = "INSCRIBED";
      item.reason = "Duplicate bitmap (not the first valid inscription). Selectable to consolidate.";
      return item;
    }
  }
  if (details.length === 1 && details[0].offset === 0 && item.value > 1000 && !bitmapDetails.length) {
    item.status = "PADDING";
    item.reason = "One inscription at offset 0; extra sats can be split off safely.";
    return item;
  }
  item.status = "PROTECTED";
  item.reason = "This inscription cannot be spent (only a clean coin, padding, or a pure duplicate bitmap can).";
  return item;
}

async function scan() {
  if (state.scanning) return;
  state.scanning = true;
  state.scanned = false;
  state.utxos = [];
  state.selected.clear();
  state.splitKey = "";
  state.includeInscribed = false;
  state.status = "Reading your coins…";
  state.statusClass = "";
  state.statusHtml = "";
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
    const tasks = [];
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
        sealIds,
      };
      for (const u of utxosRes.list) tasks.push(() => classifyUtxo(u, entry, ctx));
    }

    const items = await pool(tasks, 6);
    items.sort((a, b) => b.value - a.value);
    state.utxos = items;
    state.scanned = true;
    state.status = errors.length ? `Some addresses could not be read: ${errors.join(" · ")}` : "";
    state.statusClass = errors.length ? "bad" : "";
  } catch (error) {
    state.status = `Could not scan: ${error?.message || String(error)}`;
    state.statusClass = "bad";
  } finally {
    state.scanning = false;
    render();
  }
}

// --- estimates ---
function isUneconomic(utxo) {
  return utxo.value <= inputVsizeForAddress(utxo.address) * state.feeRate;
}

function splitEstimate(utxo) {
  const ordAddr = state.addrs?.ordinals?.address || "";
  const payAddr = state.addrs?.payment?.address || "";
  const vsize = 11 + inputVsizeForAddress(utxo.address) + outputVsizeForAddress(ordAddr) + outputVsizeForAddress(payAddr);
  const fee = Math.ceil(vsize * state.feeRate);
  const recovered = utxo.value - POSTAGE - fee;
  return { vsize, fee, recovered };
}

function selectedSpendable() {
  return state.utxos.filter((u) => {
    if (u.status === "PROTECTED") return false;
    if (!state.selected.has(u.key)) return false;
    if (u.status === "CLEAN") return !isUneconomic(u);
    if (u.status === "INSCRIBED") return state.includeInscribed && !isUneconomic(u);
    return false;
  });
}

// The largest run of sats with no inscription is the one we peel off. It may
// sit before the first inscription, between two of them, or after the last.
function cleanGaps(offsets, total) {
  const gaps = [];
  if (!offsets.length || total <= 0) return gaps;
  if (offsets[0] > 0) gaps.push({ kind: "before", start: 0, end: offsets[0] - 1, left: -1, right: offsets[0] });
  for (let i = 0; i < offsets.length - 1; i += 1) {
    const left = offsets[i];
    const right = offsets[i + 1];
    if (right > left + 1) gaps.push({ kind: "middle", start: left + 1, end: right - 1, left, right });
  }
  const last = offsets[offsets.length - 1];
  if (last < total - 1) gaps.push({ kind: "after", start: last + 1, end: total - 1, left: last, right: total });
  const rank = { after: 0, middle: 1, before: 2 };
  gaps.sort((a, b) => (b.end - b.start) - (a.end - a.start) || rank[a.kind] - rank[b.kind]);
  return gaps;
}

function planFee(ordered, kinds, pay, junkAddr) {
  const inVsize = ordered.reduce((sum, utxo) => sum + inputVsizeForAddress(utxo.address), 0);
  const outVsize = kinds.reduce((sum, kind) => sum + outputVsizeForAddress(kind === "junk" ? junkAddr : pay), 0);
  const vsize = 11 + inVsize + outVsize;
  return { vsize, fee: Math.ceil(vsize * state.feeRate) };
}

function layoutGap(gap, total, ordered, pay, junkAddr) {
  const push = (kinds, values, fee, absorbed) => {
    if (values.some((value) => value < DUST)) return null;
    const clean = values.reduce((sum, value, index) => sum + (kinds[index] === "clean" ? value : 0), 0);
    if (clean < CLEAN_MIN) return null;
    return {
      outputs: kinds.map((kind, index) => ({ kind, value: values[index] })),
      fee,
      vsize: planFee(ordered, kinds, pay, junkAddr).vsize,
      output: clean,
      junk: values.reduce((sum, value, index) => sum + (kinds[index] === "junk" ? value : 0), 0),
      extract: true,
      absorbed,
    };
  };
  if (gap.kind === "after") {
    const junk = Math.max(DUST, gap.left + 1);
    const quote = planFee(ordered, ["junk", "clean"], pay, junkAddr);
    const clean = total - junk - quote.fee;
    if (clean < CLEAN_MIN) return null;
    return push(["junk", "clean"], [junk, clean], quote.fee, false);
  }
  if (gap.kind === "before") {
    const clean = gap.end - gap.start + 1;
    if (clean < CLEAN_MIN) return null;
    const quote = planFee(ordered, ["clean", "junk"], pay, junkAddr);
    const junk = total - clean - quote.fee;
    if (junk >= DUST) return push(["clean", "junk"], [clean, junk], quote.fee, false);
    const one = planFee(ordered, ["clean"], pay, junkAddr);
    const tail = total - clean;
    if (tail >= one.fee && tailInscriptionsArePureDuplicates(ordered, clean)) {
      return push(["clean"], [clean], tail, true);
    }
    return null;
  }
  const junkLeft = Math.max(DUST, gap.left + 1);
  const clean = gap.right - junkLeft;
  if (clean < CLEAN_MIN) return null;
  const tail = total - junkLeft - clean;
  const three = planFee(ordered, ["junk", "clean", "junk"], pay, junkAddr);
  const junkRight = tail - three.fee;
  if (junkRight >= DUST) return push(["junk", "clean", "junk"], [junkLeft, clean, junkRight], three.fee, false);
  const two = planFee(ordered, ["junk", "clean"], pay, junkAddr);
  if (tail >= two.fee && tailInscriptionsArePureDuplicates(ordered, junkLeft + clean)) {
    return push(["junk", "clean"], [junkLeft, clean], tail, true);
  }
  return null;
}

function tailInscriptionsArePureDuplicates(ordered, fromOffset) {
  let prefix = 0;
  for (const utxo of ordered) {
    const inscriptions = utxo.inscriptions || [];
    const pure = utxo.duplicateBitmap === true
      && inscriptions.length > 0
      && inscriptions.every((detail) => detail.duplicateBitmap === true);
    for (const ins of inscriptions) {
      const offset = prefix + Number(ins.offset);
      if (offset >= fromOffset && !pure) return false;
    }
    prefix += Number(utxo.value);
  }
  return true;
}

function planConsolidate(selected) {
  const pay = state.addrs?.payment?.address || "";
  const junkAddr = state.addrs?.ordinals?.address || pay;
  if (!pay) return { ok: false, error: "The payment address is missing." };
  if (selected.some((u) => u.status === "PROTECTED")) {
    return { ok: false, error: "A protected UTXO is selected. Nothing was built." };
  }
  const inscribed = selected.filter((u) => (u.inscriptions || []).length > 0);
  const cleanOnes = selected.filter((u) => !(u.inscriptions || []).length);
  inscribed.sort((a, b) => a.value - b.value || String(a.key).localeCompare(String(b.key)));
  const ordered = [...inscribed, ...cleanOnes];
  const offsets = [];
  let prefix = 0;
  for (const utxo of ordered) {
    for (const ins of utxo.inscriptions || []) {
      const offset = Number(ins.offset);
      if (!Number.isInteger(offset) || offset < 0 || offset >= utxo.value) {
        return { ok: false, error: "An inscription offset could not be read. Nothing was built." };
      }
      offsets.push(prefix + offset);
    }
    prefix += utxo.value;
  }
  const total = prefix;
  offsets.sort((a, b) => a - b);
  if (!offsets.length) {
    const quote = planFee(ordered, ["clean"], pay, junkAddr);
    const output = total - quote.fee;
    if (output < DUST) return { ok: false, error: "The consolidated output would be dust after the fee." };
    return {
      ok: true,
      ordered,
      total,
      vsize: quote.vsize,
      fee: quote.fee,
      junk: 0,
      output,
      extract: false,
      absorbed: false,
      outputs: [{ kind: "clean", value: output }],
      junkAddress: junkAddr,
      paymentAddress: pay,
      inscribed,
    };
  }
  for (const gap of cleanGaps(offsets, total)) {
    const layout = layoutGap(gap, total, ordered, pay, junkAddr);
    if (!layout) continue;
    return {
      ok: true,
      ordered,
      total,
      ...layout,
      junkAddress: junkAddr,
      paymentAddress: pay,
      inscribed,
      gap: `${gap.start}–${gap.end}`,
    };
  }
  return { ok: false, error: "No clean gap is large enough for 546 sats after the junk quarantine and the fee." };
}

function consolidatePreview() {
  const selected = selectedSpendable();
  if (!selected.length) return null;
  const plan = planConsolidate(selected);
  if (!plan.ok) return { ...plan, selected };
  return { ...plan, selected };
}

// --- actions ---
function checkedSplitKey() {
  const radio = document.querySelector('#reclaim-dialog-body input[name="reclaim-split"]:checked');
  if (radio?.value) state.splitKey = radio.value;
  return state.splitKey;
}

function refuseSplit(message) {
  console.error("[reclaim]", message);
  state.statusHtml = "";
  state.status = message;
  state.statusClass = "bad";
  render();
}

async function runSplit() {
  if (state.busy) return;
  const utxo = state.utxos.find((u) => u.key === checkedSplitKey());
  if (!state.addrs) {
    refuseSplit("Wallet addresses are not loaded. Scan again, then retry the split.");
    return;
  }
  if (!utxo || utxo.status !== "PADDING") {
    refuseSplit("Select one padded UTXO, then retry the split.");
    return;
  }
  state.busy = true;
  state.status = "Building the split transaction…";
  state.statusClass = "";
  render();
  try {
    const plan = await buildSplitPaddingPsbt({
      utxo: { txid: utxo.txid, vout: utxo.vout, value: utxo.value },
      ownerAddress: utxo.address,
      ownerPubkey: utxo.pubkey,
      ordinalsAddress: state.addrs.ordinals.address,
      paymentAddress: state.addrs.payment.address,
      feeRate: state.feeRate,
      network: state.network,
    });
    state.status = "Sign the split transaction in your wallet…";
    render();
    const signed = await signPsbt(state.walletId, plan.psbtBase64, {
      inputs: [{ index: 0, address: utxo.address }],
      network: state.network,
    });
    const final = await finalizeCommit(signed, { network: state.network, commitOutputs: plan.outputs });
    state.status = "Broadcasting…";
    render();
    await broadcastFast(final.hex, state.network);
    state.busy = false;
    state.splitKey = "";
    state.status = "";
    state.statusClass = "ok";
    const banner = `<a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a><span>Sent! Recovered sats confirm in 1 block.</span>`;
    await scan();
    state.status = "";
    state.statusClass = "ok";
    state.statusHtml = banner;
    render();
  } catch (error) {
    console.error("[reclaim]", error);
    state.busy = false;
    state.statusHtml = "";
    state.status = `Could not split: ${error?.message || String(error)}`;
    state.statusClass = "bad";
    render();
  }
}

async function runConsolidate() {
  if (state.busy) return;
  const selected = selectedSpendable();
  if (!state.addrs) {
    console.error("[reclaim]", "Wallet addresses are not loaded.");
    state.status = "Wallet addresses are not loaded. Scan again, then retry.";
    state.statusClass = "bad";
    state.statusHtml = "";
    render();
    return;
  }
  if (!selected.length) {
    console.error("[reclaim]", "No spendable UTXO is selected.");
    state.status = "Select spendable UTXOs, then retry.";
    state.statusClass = "bad";
    state.statusHtml = "";
    render();
    return;
  }
  const preview = planConsolidate(selected);
  if (!preview.ok) {
    state.status = preview.error;
    state.statusClass = "bad";
    render();
    return;
  }
  state.busy = true;
  state.status = preview.extract ? "Building the extract transaction…" : "Building the consolidation transaction…";
  state.statusClass = "";
  render();
  try {
    const inputs = preview.ordered.map((u) => ({
      txid: u.txid,
      vout: u.vout,
      value: u.value,
      address: u.address,
      pubkey: u.pubkey,
    }));
    const plan = await buildConsolidatePsbt({
      inputs,
      paymentAddress: preview.paymentAddress,
      junkAddress: preview.junkAddress,
      outputs: preview.outputs,
      feeRate: state.feeRate,
      network: state.network,
    });
    state.status = "Sign the consolidation transaction in your wallet…";
    render();
    const signed = await signPsbt(state.walletId, plan.psbtBase64, {
      inputs: inputs.map((input, index) => ({ index, address: input.address })),
      network: state.network,
    });
    const final = await finalizeCommit(signed, { network: state.network, commitOutputs: plan.outputs });
    state.status = "Broadcasting…";
    render();
    await broadcastFast(final.hex, state.network);
    state.busy = false;
    state.status = "";
    state.statusClass = "ok";
    const banner = `<a href="https://mempool.space/tx/${encodeURIComponent(final.txid)}" target="_blank" rel="noopener noreferrer">${escapeText(final.txid)}</a><span>Sent! Recovered sats confirm in 1 block.</span>`;
    await scan();
    state.status = "";
    state.statusClass = "ok";
    state.statusHtml = banner;
    render();
  } catch (error) {
    console.error("[reclaim]", error);
    state.busy = false;
    state.statusHtml = "";
    state.status = `Could not consolidate: ${error?.message || String(error)}`;
    state.statusClass = "bad";
    render();
  }
}

// --- rendering ---
function inscriptionBadge(ins) {
  const text = String(ins?.preview || "").trim();
  const type = String(ins?.contentType || "");
  if (ins?.isSeal || /^\d+\.seal$/.test(text)) return ".seal";
  if (/^\d+\.bitmap$/.test(text)) {
    if (ins?.duplicateBitmap === true) return "DUPLICATE BITMAP";
    if (ins?.duplicateBitmap === false) return "VALID BITMAP";
    return "BITMAP";
  }
  if (type.startsWith("application/json")) return "JSON";
  if (type.startsWith("text/plain")) return "TEXT";
  return "";
}

function inscriptionPage(id) {
  return `https://ordinals.com/inscription/${encodeURIComponent(id)}`;
}

function mimeBox(ins) {
  const id = String(ins?.id || "");
  const type = ins?.contentType || "unknown";
  const link = state.network === "mainnet" && id
    ? `<a class="reclaim-mini-open" href="${inscriptionPage(id)}" target="_blank" rel="noopener noreferrer" title="Open inscription">↗</a>`
    : "";
  return `<div class="reclaim-mini other"><span>${escapeText(type)}</span>${link}</div>`;
}

function inscriptionThumb(ins) {
  if (!ins || !ins.id) return "";
  const id = String(ins.id);
  const type = String(ins.contentType || "");
  const badge = inscriptionBadge(ins);
  const badgeHtml = badge ? `<span class="reclaim-mini-badge">${escapeText(badge)}</span>` : "";
  if (type.startsWith("text/plain") || type.startsWith("application/json")) {
    const raw = String(ins.preview || "").trim().replace(/\s+/g, " ");
    const snippet = raw ? raw.slice(0, 40) : "Preview unavailable";
    return `<div class="reclaim-mini text" title="${escapeText(badge ? `${badge}: ${snippet}` : snippet)}">${badgeHtml}<span class="reclaim-mini-text">${escapeText(snippet)}</span></div>`;
  }
  if (type.startsWith("image/") && state.network === "mainnet") {
    const content = `/content/${encodeURIComponent(id)}`;
    return `<div class="reclaim-mini media" data-reclaim-mime="${escapeText(type)}" data-reclaim-id="${escapeText(id)}"><img src="${content}" data-reclaim-thumb alt="" width="72" height="72" loading="lazy">${badgeHtml}</div>`;
  }
  return mimeBox(ins);
}

function inscriptionLine(ins) {
  if (!ins || !ins.id) return "";
  const id = String(ins.id);
  const link = state.network === "mainnet"
    ? `<a href="${inscriptionPage(id)}" target="_blank" rel="noopener noreferrer">${escapeText(shortId(id))}</a>`
    : escapeText(shortId(id));
  const type = ins.contentType || "unknown";
  const offset = ins.offset != null ? `offset ${ins.offset}` : "offset ?";
  return `<div class="reclaim-ins-row"><div class="reclaim-utxo-meta">${link} · ${escapeText(type)} · ${escapeText(offset)}</div>${inscriptionThumb(ins)}</div>`;
}

function uneconomicNote(utxo) {
  if (!isUneconomic(utxo)) return "";
  const selected = state.selected.has(utxo.key) ? " Selected UTXO is uneconomical at the current fee." : "";
  return `<div class="reclaim-uneconomic">Uneconomical at current fee.${selected}</div>`;
}

function selectableForConsolidate() {
  return state.utxos.filter((u) => {
    if (u.status === "PROTECTED" || isUneconomic(u)) return false;
    return u.status === "CLEAN" || u.status === "INSCRIBED";
  });
}

function isPureDuplicateUtxo(utxo) {
  const inscriptions = utxo?.inscriptions || [];
  return utxo?.duplicateBitmap === true
    && utxo.status === "INSCRIBED"
    && inscriptions.length > 0
    && inscriptions.every((detail) => detail.duplicateBitmap === true);
}

function selectAllSpendable() {
  state.selected.clear();
  let anyDuplicate = false;
  for (const utxo of state.utxos) {
    if (utxo.status === "PROTECTED" || isUneconomic(utxo)) continue;
    if (utxo.status === "CLEAN") {
      state.selected.add(utxo.key);
      continue;
    }
    if (isPureDuplicateUtxo(utxo)) {
      state.selected.add(utxo.key);
      anyDuplicate = true;
    }
  }
  state.includeInscribed = anyDuplicate;
}

function clearSelection() {
  state.selected.clear();
}

function render() {
  const body = document.querySelector("#reclaim-dialog-body");
  if (!body) return;
  const openDetails = body.querySelector("details.reclaim-protected");
  if (openDetails) state.protectedOpen = openDetails.open;

  if (state.scanning && !state.scanned) {
    body.innerHTML = `
      <div class="reclaim-head">
        <div>
          <h3 id="reclaim-dialog-title">Reclaim Sats</h3>
          <p>Recover spendable sats from padded UTXOs and consolidate dust. Non-custodial: your wallet signs every transaction.</p>
        </div>
      </div>
      <p class="result reclaim-status">Reading your coins…</p>
    `;
    return;
  }

  const utxos = state.utxos;
  const clean = utxos.filter((u) => u.status === "CLEAN");
  const padding = utxos.filter((u) => u.status === "PADDING");
  const inscribed = utxos.filter((u) => u.status === "INSCRIBED");
  const protectedList = utxos.filter((u) => u.status === "PROTECTED");
  const totalSats = utxos.reduce((sum, u) => sum + u.value, 0);
  const fee = state.feeRate;
  const ordAddr = state.addrs?.ordinals?.address || "";
  const payAddr = state.addrs?.payment?.address || "";
  const splitUtxo = padding.find((u) => u.key === state.splitKey) || null;
  const splitEst = splitUtxo ? splitEstimate(splitUtxo) : null;
  const cons = consolidatePreview();
  const selectable = selectableForConsolidate();

  const head = `
    <div class="reclaim-head">
      <div>
        <h3 id="reclaim-dialog-title">Reclaim Sats</h3>
        <p>Recover spendable sats from padded UTXOs and consolidate dust. Non-custodial: your wallet signs every transaction.</p>
      </div>
      <div class="reclaim-tools">
        <label class="reclaim-fee-label">Fee rate <input type="number" id="reclaim-fee" min="1" max="10000" step="0.1" value="${escapeText(String(fee))}"> sat/vB</label>
        <button type="button" class="chip" id="reclaim-scan"${state.scanning ? " disabled" : ""}>Scan again</button>
      </div>
    </div>
  `;

  const summary = `
    <div class="reclaim-summary">
      ${state.walletName ? `<span class="reclaim-chip">${escapeText(state.walletName)}</span>` : ""}
      <span class="reclaim-chip">${utxos.length} UTXO${utxos.length === 1 ? "" : "s"}</span>
      <span class="reclaim-chip">${clean.length} clean</span>
      <span class="reclaim-chip">${padding.length} padding</span>
      <span class="reclaim-chip">${inscribed.length} inscribed</span>
      <span class="reclaim-chip">${protectedList.length} protected</span>
      <span class="reclaim-chip">${totalSats.toLocaleString("en-US")} sats</span>
    </div>
  `;

  const status = state.statusHtml
    ? `<div class="reclaim-sent ${state.statusClass}">${state.statusHtml}</div>`
    : `<p class="result reclaim-status ${state.statusClass}">${escapeText(state.status)}</p>`;
  const previewStatus = state.status || state.statusHtml ? status : "";

  const splitRows = padding.map((u) => {
    const est = splitEstimate(u);
    const ins = u.inscriptions[0] || {};
    const checked = state.splitKey === u.key;
    const disabled = est.recovered < DUST;
    return `<label class="reclaim-utxo${checked ? " selected" : ""}${disabled ? " disabled" : ""}">
      <input type="radio" name="reclaim-split" value="${escapeText(u.key)}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
      <div class="reclaim-utxo-main">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge padding">PADDING</span>
          <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        ${inscriptionLine(ins)}
        <div class="reclaim-utxo-meta">Recoverable now: <b>${est.recovered >= DUST ? `${est.recovered.toLocaleString("en-US")} sats` : "too small at this fee rate"}</b> · fee ${est.fee.toLocaleString("en-US")} sats (${est.vsize} vB)</div>
      </div>
    </label>`;
  }).join("");

  const splitPreview = splitUtxo && splitEst ? `
    <div class="reclaim-preview">
      <div class="reclaim-row"><span>Input</span><b>${escapeText(shortOutpoint(splitUtxo))} · ${splitUtxo.value.toLocaleString("en-US")} sats</b></div>
      <div class="reclaim-row"><span>Output 0 · inscription</span><b title="${escapeText(ordAddr)}">${POSTAGE} sats → ${escapeText(shortAddress(ordAddr))}</b></div>
      <div class="reclaim-row"><span>Output 1 · recovered</span><b title="${escapeText(payAddr)}">${Math.max(0, splitEst.recovered).toLocaleString("en-US")} sats → ${escapeText(shortAddress(payAddr))}</b></div>
      <div class="reclaim-row"><span>Fee</span><b>${splitEst.fee.toLocaleString("en-US")} sats (${splitEst.vsize} vB @ ${escapeText(String(fee))} sat/vB)</b></div>
      <div class="reclaim-actions">
        <button type="button" class="inscribe" id="reclaim-split-run"${state.busy || splitEst.recovered < DUST ? " disabled" : ""}>Split padding (safe)</button>
        ${splitEst.recovered < DUST ? `<span class="reclaim-empty">Not enough sats to split after the fee. Lower the fee rate.</span>` : ""}
      </div>
      ${previewStatus}
    </div>
  ` : "";

  const splitSection = padding.length === 0 ? "" : `
    <div class="reclaim-section">
      <h4>Split Padding (Safe)</h4>
      <p>One UTXO at a time. The inscription stays on ${POSTAGE} sats at your ordinals address; the extra sats go to your payment address. No FIFO risk.</p>
      ${padding.length ? `<div class="reclaim-list">${splitRows}</div>${splitPreview || `<p class="reclaim-empty">Select one padded UTXO to preview the split.</p>`}` : `<p class="reclaim-empty">No padded UTXO found. A padded UTXO has exactly one inscription at offset 0 and more than 1000 sats.</p>`}
    </div>
  `;

  const cleanRows = clean.map((u) => {
    const uneconomic = isUneconomic(u);
    const checked = state.selected.has(u.key) && !uneconomic;
    return `<label class="reclaim-utxo${checked ? " selected" : ""}${uneconomic ? " disabled" : ""}">
      <input type="checkbox" data-reclaim-select="${escapeText(u.key)}"${checked ? " checked" : ""}${uneconomic ? " disabled" : ""}>
      <div class="reclaim-utxo-main">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge clean">CLEAN</span>
          <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        <div class="reclaim-utxo-meta">${escapeText(u.role)} address · ${escapeText(shortAddress(u.address))}</div>
        ${uneconomicNote(u)}
      </div>
    </label>`;
  }).join("");

  const inscribedRows = inscribed.map((u) => {
    const uneconomic = isUneconomic(u);
    const disabled = !state.includeInscribed || uneconomic;
    const checked = state.selected.has(u.key) && state.includeInscribed && !uneconomic;
    return `<label class="reclaim-utxo${checked ? " selected" : ""}${disabled ? " disabled" : ""}">
      <input type="checkbox" data-reclaim-select="${escapeText(u.key)}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
      <div class="reclaim-utxo-main">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge inscribed">${u.duplicateBitmap ? "DUPLICATE BITMAP" : "INSCRIBED (OPTIONAL)"}</span>
          <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        ${u.inscriptions.map(inscriptionLine).join("")}
        <div class="reclaim-utxo-meta">${escapeText(u.reason)}</div>
        ${uneconomicNote(u)}
      </div>
    </label>`;
  }).join("");

  const protectedRows = protectedList.map((u) => `
    <div class="reclaim-utxo disabled">
      <div class="reclaim-utxo-main">
        <div class="reclaim-utxo-top">
          <span class="reclaim-badge protected">PROTECTED</span>
          <span class="reclaim-utxo-value">${u.value.toLocaleString("en-US")} sats</span>
          <span class="reclaim-utxo-out">${escapeText(shortOutpoint(u))}</span>
        </div>
        ${u.inscriptions.map(inscriptionLine).join("")}
        <div class="reclaim-utxo-meta">${escapeText(u.reason)}</div>
      </div>
    </div>
  `).join("");

  const consPreview = cons && cons.ok ? `
    <div class="reclaim-preview">
      <div class="reclaim-row"><span>Inputs</span><b>${cons.selected.length} UTXO${cons.selected.length === 1 ? "" : "s"} · ${cons.total.toLocaleString("en-US")} sats</b></div>
      ${(cons.outputs || []).map((output, index) => {
        const addr = output.kind === "clean" ? payAddr : cons.junkAddress;
        return `<div class="reclaim-row"><span>Output ${index} (${output.kind === "clean" ? "Clean" : "Junk"})</span><b title="${escapeText(addr)}">${output.value.toLocaleString("en-US")} sats → ${escapeText(shortAddress(addr))}</b></div>`;
      }).join("")}
      <div class="reclaim-row"><span>Fee</span><b>${cons.fee.toLocaleString("en-US")} sats (${cons.vsize} vB @ ${escapeText(String(fee))} sat/vB)</b></div>
      ${cons.extract ? `<div class="reclaim-warn">${cons.absorbed ? "The trailing duplicate sats are paid as fee (under 330 sats). " : ""}Clean sats come from the gap ${escapeText(cons.gap || "")}. That output holds no inscription.</div>` : ""}
      <div class="reclaim-actions">
        <button type="button" class="inscribe" id="reclaim-consolidate-run"${state.busy ? " disabled" : ""}>${cons.extract ? "Extract clean sats" : "Consolidate sats"}</button>
      </div>
      ${previewStatus}
    </div>
  ` : (cons && !cons.ok ? `<p class="reclaim-empty">${escapeText(cons.error)}</p>` : "");

  const consolidateSection = `
    <div class="reclaim-section">
      <h4>Consolidate Sats</h4>
      <p>Merge selected UTXOs into one clean output at your payment address. Uneconomic inputs (value ≤ input cost at this fee rate) are excluded.</p>
      ${inscribed.length ? `<div class="reclaim-warn">
        <button type="button" class="chip" id="reclaim-include-inscribed" aria-pressed="${state.includeInscribed ? "true" : "false"}">Include inscriptions</button>
        <span class="reclaim-warn-note">Inscriptions go to a junk output. The clean output has none.</span>
      </div>` : ""}
      <span class="reclaim-warn-actions">
        <button type="button" class="chip" id="reclaim-select-all" aria-pressed="${selectable.length > 0 && selectable.every((u) => state.selected.has(u.key)) ? "true" : "false"}"${selectable.length ? "" : " disabled"}>Select All</button>
        <button type="button" class="chip" id="reclaim-clear"${state.selected.size ? "" : " disabled"}>Clear</button>
      </span>
      ${clean.length ? `<div class="reclaim-list">${cleanRows}</div>` : `<p class="reclaim-empty">No clean UTXOs to consolidate.</p>`}
      ${inscribed.length ? `<div class="reclaim-list" style="margin-top:8px">${inscribedRows}</div>` : ""}
      ${protectedList.length ? `<details class="reclaim-protected"${state.protectedOpen ? " open" : ""}><summary>Protected UTXOs (${protectedList.length})</summary><div class="reclaim-list" style="margin-top:8px">${protectedRows}</div></details>` : ""}
      ${consPreview || `<p class="reclaim-empty">Select clean UTXOs to preview the consolidation.</p>`}
    </div>
  `;

  body.innerHTML = `${head}${summary}${status}${splitSection}${consolidateSection}`;
  body.querySelector("#reclaim-split-run")?.addEventListener("click", (event) => {
    event.preventDefault();
    runSplit();
  });
  body.querySelector("#reclaim-consolidate-run")?.addEventListener("click", (event) => {
    event.preventDefault();
    runConsolidate();
  });
}

// --- events ---
function onChange(event) {
  const feeInput = event.target.closest("#reclaim-fee");
  if (feeInput) {
    const value = Math.max(1, Math.min(10000, Number(feeInput.value) || 1));
    state.feeRate = value;
    render();
    return;
  }
  const splitRadio = event.target.closest('input[name="reclaim-split"]');
  if (splitRadio) {
    state.splitKey = splitRadio.value;
    render();
    return;
  }
  const selectBox = event.target.closest("[data-reclaim-select]");
  if (selectBox) {
    const key = selectBox.dataset.reclaimSelect;
    if (selectBox.checked) state.selected.add(key);
    else state.selected.delete(key);
    render();
    return;
  }
}

function onClick(event) {
  if (event.target.closest("#reclaim-scan")) {
    scan();
    return;
  }
  if (event.target.closest("#reclaim-split-run")) {
    runSplit();
    return;
  }
  if (event.target.closest("#reclaim-consolidate-run")) {
    runConsolidate();
    return;
  }
  if (event.target.closest("#reclaim-select-all")) {
    selectAllSpendable();
    render();
    return;
  }
  if (event.target.closest("#reclaim-clear")) {
    clearSelection();
    render();
    return;
  }
  const includeBtn = event.target.closest("#reclaim-include-inscribed");
  if (includeBtn) {
    state.includeInscribed = includeBtn.getAttribute("aria-pressed") !== "true";
    if (!state.includeInscribed) {
      for (const u of state.utxos) {
        if (u.status === "INSCRIBED") state.selected.delete(u.key);
      }
    }
    render();
  }
}

function onThumbError(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.hasAttribute("data-reclaim-thumb")) return;
  const fallback = img.dataset.fallback;
  if (fallback && img.src !== fallback && !img.dataset.tried) {
    img.dataset.tried = "1";
    img.src = fallback;
    return;
  }
  const box = img.closest(".reclaim-mini");
  if (!box) return;
  const type = box.dataset.reclaimMime || "image";
  const id = box.dataset.reclaimId || "";
  box.outerHTML = mimeBox({ contentType: type, id });
}

function bind() {
  if (bound) return;
  bound = true;
  const dialog = document.querySelector("#reclaim-dialog");
  const body = document.querySelector("#reclaim-dialog-body");
  document.querySelector("#reclaim-dialog-close")?.addEventListener("click", () => dialog?.close());
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  body?.addEventListener("change", onChange);
  body?.addEventListener("click", onClick);
  body?.addEventListener("error", onThumbError, true);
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
  state.splitKey = "";
  state.includeInscribed = false;
  state.scanned = false;
  state.status = "";
  state.statusClass = "";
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
