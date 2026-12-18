// Commit/reveal inscription engine for .seal.
//
// The site builds the inscription itself (commit + reveal) and only asks the
// wallet to sign a PSBT. This works with every wallet that can sign a PSBT,
// not just the ones with a native "inscribe" method.
//
// Safety model (why this cannot lose funds):
//   1. The commit PSBT is built and signed by the wallet but NOT broadcast.
//   2. The reveal is then built and signed by a temporary key we generate, so
//      it exists before any money moves.
//   3. Both raw transactions are saved locally. Only then are they broadcast,
//      commit first and reveal right after.
//   If the browser closes at any point, the saved reveal can be rebroadcast.
//
// The heavy crypto (@scure/btc-signer + micro-ordinals, ~210 KB) is vendored in
// ./vendor/ordinals.bundle.js and loaded lazily, only when a user inscribes.
//
// NOTE: the wallet-specific signing (getAddresses/signPsbt in wallet.js) must be
// tested with real wallets on testnet before this is trusted with mainnet funds.

const enc = new TextEncoder();

// Value carried by the seal output (the inscription itself). Above P2TR dust.
const INSCRIPTION_VALUE = 546n;
// Change in the reveal, routed back to the user's payment address. It is not
// lost: it returns to the user, and it gives the wallet an output to spend for
// CPFP if the reveal gets stuck. Larger = more headroom for a bigger bump.
const CPFP_CHANGE = 2000n;
// Dust threshold for a P2TR output.
const DUST = 330n;

// Per-network endpoints. mainnet keeps the racing mempools; testnets use the
// matching mempool.space path. `ord` is the JSON indexer used to check whether
// coins carry inscriptions; testnets have no reliable public one, so the check
// is skipped there (testnet coins are free, nothing to protect).
const NETWORKS = {
  mainnet: {
    mempools: ["https://mempool.space/api", "https://mempool.emzy.de/api", "https://mempool.ninja/api", "https://blockstream.info/api"],
    ord: "https://ordinals.com",
  },
  testnet4: { mempools: ["https://mempool.space/testnet4/api"], ord: "" },
  testnet3: { mempools: ["https://mempool.space/testnet/api"], ord: "" },
  signet: { mempools: ["https://mempool.space/signet/api"], ord: "" },
};

function netConfig(network) {
  return NETWORKS[network] || NETWORKS.mainnet;
}

// --- small byte helpers (no Buffer in the browser) ---
function toHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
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
function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
function isHex(str) {
  return typeof str === "string" && /^[0-9a-fA-F]+$/.test(str) && str.length % 2 === 0;
}

// --- lazy engine loader ---
let enginePromise = null;
function engine() {
  if (!enginePromise) enginePromise = import("./vendor/ordinals.bundle.js?v=1");
  return enginePromise;
}

// Warm the vendored crypto bundle while the inscribe dialog is open, so the
// first click on a wallet does not wait for the download and parse.
export async function preload() {
  await engine();
}

function netOf(btc, network) {
  return !network || network === "mainnet" ? btc.NETWORK : btc.TEST_NETWORK;
}

// x-only form of a taproot public key (drops the 0x02/0x03 prefix if present).
function xonly(pubkeyHex) {
  const hex = String(pubkeyHex || "").replace(/^0x/, "");
  if (hex.length === 64) return fromHex(hex);
  if (hex.length === 66) return fromHex(hex.slice(2));
  throw new Error("The wallet did not return a usable public key.");
}

// Conservative commit vsize estimate. Overestimating is safe (the change output
// absorbs the difference); underestimating would underpay the fee.
function estimateCommitVsize(nIn, payType, hasChange, extraOut = 0) {
  const inSize = payType === "tr" ? 58 : 68;
  const commitOut = 43; // P2TR output to the reveal address
  const changeOut = payType === "tr" ? 43 : 31;
  const base = 11 + nIn * inSize + commitOut + (hasChange ? changeOut : 0) + extraOut;
  return Math.ceil(base) + 10; // +10 vB safety margin
}

// Select UTXOs until they cover the commit value plus the commit fee. When
// `cpfp` is given (the commit spends an unconfirmed coin), the commit fee is
// raised so the parent+commit package reaches the target fee rate.
function selectCoins(utxos, commitValue, rate, payType, extraOut = 0, cpfp = null) {
  const sorted = [...utxos].sort((a, b) => b.value - a.value);
  const selected = [];
  let total = 0n;
  for (const utxo of sorted) {
    selected.push(utxo);
    total += BigInt(utxo.value);
    const vsize = estimateCommitVsize(selected.length, payType, true, extraOut);
    let fee = BigInt(Math.ceil(vsize * rate));
    if (cpfp) {
      const packageFee = BigInt(Math.ceil(cpfp.targetRate * (cpfp.parentVsize + vsize)));
      const needed = packageFee - cpfp.parentFee;
      if (needed > fee) fee = needed;
    }
    if (total >= commitValue + fee + DUST) return { selected, total, fee };
  }
  throw new Error("Not enough balance to inscribe.");
}

// Build and sign the reveal transaction (signed by the temp key, not the wallet).
// Output 0 is the seal; output 1 is change back to the user's payment address,
// which the wallet can spend later for CPFP (funds never leave the user).
function buildRevealTx({ btc, customScripts, revealPayment, tempPriv, commitTxid, commitValue, inscriptionValue, inscriptionCount = 1, cpfpChange, changeAddress, ordinalsAddress, net }) {
  const tx = new btc.Transaction({ customScripts });
  tx.addInput({
    ...revealPayment,
    txid: commitTxid,
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: revealPayment.script, amount: commitValue },
  });
  // One postage output per inscription, in envelope order. The pointer tag on
  // each inscription points at the first sat of its output (index * postage).
  const count = Math.max(1, Number(inscriptionCount) || 1);
  for (let index = 0; index < count; index += 1) {
    tx.addOutputAddress(ordinalsAddress, inscriptionValue, net);
  }
  tx.addOutputAddress(changeAddress, cpfpChange, net);
  tx.sign(tempPriv, undefined, new Uint8Array(32));
  tx.finalize();
  return tx;
}

// Phase 1: build the unsigned commit PSBT and the plan needed to build the
// reveal later. Returns a JSON-serializable plan (safe to save in localStorage).
export async function planInscription({
  content,
  contents,
  contentType = "text/plain;charset=utf-8",
  paymentAddress,
  paymentPubkey,
  ordinalsAddress,
  feeRate,
  feeSats = 0,
  feeAddress = "",
  utxos,
  network = "mainnet",
  cpfp = null,
}) {
  const { btc, p2tr_ord_reveal, OutOrdinalReveal } = await engine();
  const net = netOf(btc, network);
  const customScripts = [OutOrdinalReveal];

  // One commit/reveal for one or many seals. Each inscription gets its own
  // postage output and a pointer to that output's first sat.
  const list = Array.isArray(contents) && contents.length ? contents.map(String) : [String(content)];
  const count = list.length;
  const inscriptionValue = INSCRIPTION_VALUE;
  const cpfpChange = CPFP_CHANGE;
  const inscriptions = list.map((text, index) => ({
    tags: { contentType, pointer: BigInt(index) * inscriptionValue },
    body: enc.encode(text),
  }));
  const tempPriv = btc.utils.randomPrivateKeyBytes();
  const tempPub = btc.utils.pubSchnorr(tempPriv);
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);

  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));

  // Dry-run the reveal to measure its vsize (independent of the amounts).
  const dry = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid: "00".repeat(32), commitValue: 10000n,
    inscriptionValue, inscriptionCount: count, cpfpChange, changeAddress: paymentAddress,
    ordinalsAddress, net,
  });
  const revealVsize = dry.vsize;
  const revealFee = BigInt(Math.ceil(revealVsize * rate));
  const inscriptionTotal = inscriptionValue * BigInt(count);
  const commitValue = inscriptionTotal + cpfpChange + revealFee;

  // Optional protocol fee, paid in the commit (visible in the wallet).
  const projectFee = BigInt(Math.max(0, Math.round(Number(feeSats) || 0)));
  let feeScript = null;
  if (projectFee > 0n) {
    if (!feeAddress) throw new Error("A protocol fee needs a fee address.");
    feeScript = btc.OutScript.encode(btc.Address(net).decode(feeAddress));
  }
  const extraOut = feeScript ? feeScript.length + 9 : 0;

  // Payment input script/type.
  const payDec = btc.Address(net).decode(paymentAddress);
  const payScript = btc.OutScript.encode(payDec);
  const payType = payDec.type;
  const tapInternalKey = payType === "tr" ? xonly(paymentPubkey) : undefined;

  const { selected, total, fee: commitFee } = selectCoins(utxos, commitValue + projectFee, rate, payType, extraOut, cpfp);

  const commit = new btc.Transaction({ customScripts });
  for (const utxo of selected) {
    commit.addInput({
      txid: utxo.txid,
      index: utxo.vout,
      sequence: 0xfffffffd,
      witnessUtxo: { script: payScript, amount: BigInt(utxo.value) },
      ...(tapInternalKey ? { tapInternalKey } : {}),
    });
  }
  commit.addOutputAddress(revealPayment.address, commitValue, net);
  if (projectFee > 0n) commit.addOutputAddress(feeAddress, projectFee, net);
  let change = total - commitValue - projectFee - commitFee;
  if (change >= DUST) commit.addOutputAddress(paymentAddress, change, net);
  else change = 0n;

  return {
    content: list[0],
    contents: list,
    contentType,
    network,
    tempPrivHex: toHex(tempPriv),
    tempPubHex: toHex(tempPub),
    commitValue: commitValue.toString(),
    feeSats: projectFee.toString(),
    feeAddress: projectFee > 0n ? feeAddress : "",
    inscriptionValue: inscriptionValue.toString(),
    inscriptionCount: count,
    inscriptionValueTotal: inscriptionTotal.toString(),
    cpfpChange: cpfpChange.toString(),
    revealFee: revealFee.toString(),
    revealVsize,
    inputCount: selected.length,
    utxos: selected.map((utxo) => ({ txid: utxo.txid, vout: utxo.vout, value: utxo.value })),
    ordinalsAddress,
    paymentAddress,
    paymentPubkey: paymentPubkey || "",
    commitAddress: revealPayment.address,
    commitPsbtBase64: b64encode(commit.toPSBT(0)),
    createdAt: Date.now(),
  };
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// Phase 2: after the wallet signs the commit PSBT, finalize it and read its txid.
// Some wallets (e.g. Leather mobile) return the finalized raw transaction
// instead of a PSBT, so fall back to computing the txid from the raw tx.
export async function finalizeCommit(signedPsbt) {
  const { btc } = await engine();
  const bytes = typeof signedPsbt === "string"
    ? (isHex(signedPsbt) ? fromHex(signedPsbt) : b64decode(signedPsbt))
    : signedPsbt;
  try {
    const tx = btc.Transaction.fromPSBT(bytes, { allowUnknownInputs: true, allowUnknownOutputs: true });
    try {
      tx.finalize();
    } catch {
      // Already finalized by the wallet; extract() below will still work.
    }
    return { hex: toHex(tx.extract()), txid: tx.id };
  } catch {
    // Raw transaction fallback: txid = sha256d(non-witness serialization).
    const decoded = btc.RawTx.decode(bytes);
    const nonWitness = btc.RawTx.encode({ ...decoded, segwitFlag: false, witnesses: [] });
    const h1 = await sha256(nonWitness);
    const h2 = await sha256(h1);
    return { hex: toHex(bytes), txid: toHex(h2.reverse()) };
  }
}

// Phase 3: build and sign the reveal, now that the commit txid is known.
export async function buildReveal(plan, commitTxid) {
  const { btc, p2tr_ord_reveal, OutOrdinalReveal } = await engine();
  const net = netOf(btc, plan.network);
  const customScripts = [OutOrdinalReveal];
  const tempPub = fromHex(plan.tempPubHex);
  const tempPriv = fromHex(plan.tempPrivHex);
  const list = Array.isArray(plan.contents) && plan.contents.length ? plan.contents : [plan.content];
  const inscriptionValue = BigInt(plan.inscriptionValue);
  const inscriptions = list.map((text, index) => ({
    tags: { contentType: plan.contentType, pointer: BigInt(index) * inscriptionValue },
    body: enc.encode(text),
  }));
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);
  const commitValue = BigInt(plan.commitValue);
  const cpfpChange = BigInt(plan.cpfpChange);

  const tx = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitValue, inscriptionValue, inscriptionCount: list.length, cpfpChange,
    changeAddress: plan.paymentAddress, ordinalsAddress: plan.ordinalsAddress, net,
  });
  return {
    hex: toHex(tx.extract()),
    txid: tx.id,
    vsize: tx.vsize,
    fee: (commitValue - inscriptionValue * BigInt(list.length) - cpfpChange).toString(),
  };
}

// Rebuild the reveal at a higher fee using the same confirmed commit. The fee
// is taken from the CPFP change output, so no wallet signature is needed (the
// reveal is signed by the temporary key). Returns the replacement raw tx.
export async function bumpReveal(plan, commitTxid, feeRate) {
  const { btc, p2tr_ord_reveal, OutOrdinalReveal } = await engine();
  const net = netOf(btc, plan.network);
  const customScripts = [OutOrdinalReveal];
  const tempPub = fromHex(plan.tempPubHex);
  const tempPriv = fromHex(plan.tempPrivHex);
  const list = Array.isArray(plan.contents) && plan.contents.length ? plan.contents : [plan.content];
  const inscriptionValue = BigInt(plan.inscriptionValue);
  const inscriptions = list.map((text, index) => ({
    tags: { contentType: plan.contentType, pointer: BigInt(index) * inscriptionValue },
    body: enc.encode(text),
  }));
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);
  const commitValue = BigInt(plan.commitValue);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const probe = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitValue, inscriptionValue, inscriptionCount: list.length,
    cpfpChange: CPFP_CHANGE, changeAddress: plan.paymentAddress,
    ordinalsAddress: plan.ordinalsAddress, net,
  });
  const revealFee = BigInt(Math.ceil(probe.vsize * rate));
  const cpfp = commitValue - inscriptionValue * BigInt(list.length) - revealFee;
  if (cpfp < DUST) throw new Error("The commit output is too small for this fee; use CPFP instead.");
  const tx = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitValue, inscriptionValue, inscriptionCount: list.length,
    cpfpChange: cpfp, changeAddress: plan.paymentAddress,
    ordinalsAddress: plan.ordinalsAddress, net,
  });
  return { hex: toHex(tx.extract()), txid: tx.id, vsize: tx.vsize, fee: revealFee.toString() };
}

// Build a CPFP child PSBT that bumps a stuck reveal. It spends the reveal's
// change (output index 1, the user's payment address), so the wallet signs it
// and the funds stay with the user.
export async function buildCpfpPsbt(plan, revealTxid, feeRate) {
  const { btc } = await engine();
  const net = netOf(btc, plan.network);
  const cpfpChange = BigInt(plan.cpfpChange);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));

  const payDec = btc.Address(net).decode(plan.paymentAddress);
  const payScript = btc.OutScript.encode(payDec);
  const payType = payDec.type;
  const tapInternalKey = payType === "tr" ? xonly(plan.paymentPubkey) : undefined;

  const inSize = payType === "tr" ? 58 : 68;
  const outSize = payType === "tr" ? 43 : 31;
  const childVsize = 11 + inSize + outSize;
  const revealVsize = Number(plan.revealVsize) || 0;
  const revealFee = BigInt(plan.revealFee || 0);
  // Package fee rate must reach `rate`: (revealFee + childFee) / (revealVsize + childVsize) >= rate.
  const targetFee = BigInt(Math.ceil(rate * (revealVsize + childVsize)));
  const childFee = targetFee - revealFee;
  const out = cpfpChange - childFee;
  if (childFee <= 0n) throw new Error("The reveal fee is already at or above the target rate.");
  if (out < DUST) throw new Error("Not enough change to bump the fee; raise the fee rate.");

  const tx = new btc.Transaction();
  tx.addInput({
    txid: revealTxid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: payScript, amount: cpfpChange },
    ...(tapInternalKey ? { tapInternalKey } : {}),
  });
  tx.addOutputAddress(plan.paymentAddress, out, net);
  return { psbtBase64: b64encode(tx.toPSBT(0)), fee: childFee.toString(), vsize: childVsize };
}

// Finalize the wallet-signed CPFP child.
export async function finalizeCpfp(signedPsbt) {
  return finalizeCommit(signedPsbt);
}

// Build a throwaway PSBT that spends one UTXO back to the same address. Used by
// the adapter test page to check that a wallet signs a PSBT, without ever
// broadcasting anything.
export async function buildSelfTestPsbt({ paymentAddress, paymentPubkey, utxos, feeRate, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const payDec = btc.Address(net).decode(paymentAddress);
  const payScript = btc.OutScript.encode(payDec);
  const payType = payDec.type;
  const tapInternalKey = payType === "tr" ? xonly(paymentPubkey) : undefined;
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));

  const utxo = [...utxos].sort((a, b) => b.value - a.value)[0];
  if (!utxo) throw new Error("No coins to test with.");
  const vsize = 11 + (payType === "tr" ? 58 : 68) + (payType === "tr" ? 43 : 31);
  const fee = BigInt(Math.ceil(vsize * rate));
  const out = BigInt(utxo.value) - fee;
  if (out < DUST) throw new Error("The coin is too small to test with.");

  const tx = new btc.Transaction();
  tx.addInput({
    txid: utxo.txid,
    index: utxo.vout,
    witnessUtxo: { script: payScript, amount: BigInt(utxo.value) },
    ...(tapInternalKey ? { tapInternalKey } : {}),
  });
  tx.addOutputAddress(paymentAddress, out, net);
  return { psbtBase64: b64encode(tx.toPSBT(0)), inputCount: 1 };
}

// Build a plain payment PSBT: send `amountSats` to `toAddress` from the wallet's
// payment address, with the change back to the same address. Used by the
// "Support Seal Protocol" flow (a voluntary donation, not an inscription).
export async function buildDonationPsbt({ paymentAddress, paymentPubkey, utxos, feeRate, toAddress, amountSats, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const payDec = btc.Address(net).decode(paymentAddress);
  const payScript = btc.OutScript.encode(payDec);
  const payType = payDec.type;
  const tapInternalKey = payType === "tr" ? xonly(paymentPubkey) : undefined;
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const toDec = btc.Address(net).decode(toAddress);
  const toType = toDec.type;
  const amount = BigInt(Math.max(0, Math.floor(Number(amountSats) || 0)));
  if (amount < DUST) throw new Error("The amount is below the dust threshold.");
  const inSize = payType === "tr" ? 58 : 68;
  const outSize = (type) => type === "tr" ? 43 : 31;
  const vsize = 11 + inSize + outSize(payType) + outSize(toType);
  const fee = BigInt(Math.ceil(vsize * rate));
  // Pick the smallest confirmed coin that covers the amount plus the fee.
  const utxo = [...utxos].sort((a, b) => a.value - b.value).find((u) => BigInt(u.value) >= amount + fee);
  if (!utxo) throw new Error("Not enough confirmed coins for this amount.");
  const change = BigInt(utxo.value) - amount - fee;
  if (change > 0n && change < DUST) throw new Error("The change would be dust; adjust the amount.");
  const tx = new btc.Transaction();
  tx.addInput({
    txid: utxo.txid,
    index: utxo.vout,
    sequence: 0xfffffffd,
    witnessUtxo: { script: payScript, amount: BigInt(utxo.value) },
    ...(tapInternalKey ? { tapInternalKey } : {}),
  });
  tx.addOutputAddress(toAddress, amount, net);
  if (change >= DUST) tx.addOutputAddress(paymentAddress, change, net);
  return { psbtBase64: b64encode(tx.toPSBT(0)), inputCount: 1, fee: fee.toString(), amount: amount.toString() };
}

// --- network helpers ---

// Read a pending transaction's fee and vsize, for CPFP when the commit spends
// an unconfirmed coin.
export async function fetchTxInfo(txid, network = "mainnet") {
  const { mempools } = netConfig(network);
  let lastError;
  for (const base of mempools) {
    try {
      const res = await fetch(`${base}/tx/${encodeURIComponent(txid)}`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const weight = Number(data?.weight);
      const fee = Number(data?.fee);
      if (!Number.isFinite(weight) || !Number.isFinite(fee)) throw new Error("Missing fee/weight");
      return { fee: BigInt(Math.round(fee)), vsize: Math.ceil(weight / 4) };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Could not read the pending transaction (${network}, ${txid}): ${lastError?.message || "network error"}`);
}

// Fetch UTXOs for an address from the first reachable mempool. By default only
// confirmed coins are returned; pass { includeUnconfirmed: true } to also see
// pending ones (used by the adapter test page).
export async function fetchUtxos(address, network = "mainnet", { includeUnconfirmed = false } = {}) {
  const { mempools } = netConfig(network);
  let lastError;
  for (const base of mempools) {
    try {
      const res = await fetch(`${base}/address/${encodeURIComponent(address)}/utxo`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = await res.json();
      return (Array.isArray(list) ? list : [])
        .filter((u) => includeUnconfirmed || u?.status?.confirmed)
        .map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: !!u?.status?.confirmed }))
        // An address can hold thousands of coins (e.g. an ordinals address).
        // Keep the largest ones: enough to fund the commit, and few enough that
        // the inscription check stays quick.
        .sort((a, b) => b.value - a.value)
        .slice(0, 200);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Could not read the wallet's coins (${network}, ${address}): ${lastError?.message || "network error"}`);
}

// Server-side cross-check: the outpoints of an address that carry inscriptions,
// read from the UniSat index through our own proxy (/api/unisat/...). Mainnet
// only. Best-effort: if the proxy is unreachable it returns an empty set and the
// caller falls back to the local wallet filter.
export async function fetchInscribedOutpoints(address) {
  const out = new Set();
  const base = `/api/unisat/v1/indexer/address/${encodeURIComponent(address)}/inscription-utxo-data`;
  let cursor = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    let data;
    try {
      const res = await fetch(`${base}?cursor=${cursor}&size=100`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) break;
      data = await res.json();
    } catch {
      break;
    }
    const list = Array.isArray(data?.data?.utxo) ? data.data.utxo : [];
    for (const u of list) {
      const txid = u?.txid;
      const vout = u?.vout;
      if (txid && Number.isInteger(vout)) out.add(`${txid}:${vout}`);
    }
    const total = Number(data?.data?.total) || 0;
    if (list.length < 100 || out.size >= total) break;
    cursor += list.length;
  }
  return out;
}

// Second independent index (blockspace.to, an `ord` server) via our proxy: the
// outpoints of an address that are clean (no inscriptions, no runes). Mainnet
// only. Returns null if the proxy is unreachable, so the caller can fall back to
// the UniSat-only check instead of blocking the inscription. A failure is cached
// for a few minutes: the check is optional and must not add a long wait.
let blockspaceDownUntil = 0;

export async function fetchCleanOutpoints(address) {
  if (Date.now() < blockspaceDownUntil) return null;
  const url = `/api/blockspace/outputs/${encodeURIComponent(address)}?type=cardinal`;
  let data;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      blockspaceDownUntil = Date.now() + 5 * 60 * 1000;
      return null;
    }
    data = await res.json();
  } catch {
    blockspaceDownUntil = Date.now() + 5 * 60 * 1000;
    return null;
  }
  if (!Array.isArray(data)) {
    blockspaceDownUntil = Date.now() + 5 * 60 * 1000;
    return null;
  }
  const out = new Set();
  for (const u of data) {
    const op = u?.outpoint;
    if (typeof op === "string" && op.includes(":")) out.add(op);
  }
  return out;
}

// Fast source for the payment address's spendable UTXOs, from the UniSat index
// via our proxy. Keeps only coins with no inscriptions (inscriptionsCount 0).
// Mainnet only. Returns null if the proxy is unreachable, so the caller can fall
// back to the mempool fetch.
export async function fetchAvailableUtxos(address) {
  const out = [];
  let cursor = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    let data;
    try {
      const res = await fetch(`/api/unisat/v1/indexer/address/${encodeURIComponent(address)}/available-utxo-data?cursor=${cursor}&size=100`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      data = await res.json();
    } catch {
      return null;
    }
    const list = Array.isArray(data?.data?.utxo) ? data.data.utxo : [];
    for (const u of list) {
      if (Number(u?.inscriptionsCount) > 0 || u?.isSpent) continue;
      const txid = u?.txid;
      const vout = u?.vout;
      const value = Number(u?.satoshi);
      if (txid && Number.isInteger(vout) && Number.isFinite(value)) {
        out.push({ txid, vout, value, confirmed: true });
      }
    }
    const total = Number(data?.data?.total) || 0;
    if (list.length < 100 || cursor + list.length >= total) break;
    cursor += list.length;
  }
  return out;
}

// Best-effort check that UTXOs carry no inscriptions or runes. Returns the dirty
// ones and the ones that could not be verified (indexer unreachable). Uses the
// same /r/ JSON API the site already reads inscriptions from.
export async function checkUtxos(utxos, network = "mainnet") {
  const { ord } = netConfig(network);
  if (!ord) return { dirty: [], unverified: [] };
  const dirty = [];
  const unverified = [];
  for (const utxo of utxos) {
    try {
      const res = await fetch(`${ord}/r/output/${utxo.txid}:${utxo.vout}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        unverified.push(utxo);
        continue;
      }
      const info = await res.json();
      const hasInscriptions = Array.isArray(info.inscriptions) && info.inscriptions.length > 0;
      const hasRunes = info.runes && typeof info.runes === "object" && Object.keys(info.runes).length > 0;
      if (hasInscriptions || hasRunes) dirty.push(utxo);
    } catch {
      unverified.push(utxo);
    }
  }
  return { dirty, unverified };
}

// Broadcast a raw transaction, trying each mempool in turn.
export async function broadcast(rawHex, network = "mainnet") {
  const { mempools } = netConfig(network);
  let lastError;
  for (const base of mempools) {
    try {
      const res = await fetch(`${base}/tx`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: rawHex,
      });
      const text = (await res.text()).trim();
      if (res.ok) return text;
      // "already in mempool" is not a failure for our purposes.
      if (/already|txn-already-known|already in block chain/i.test(text)) return text;
      lastError = new Error(text || `HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Broadcast failed: ${lastError?.message || "network error"}`);
}

// --- local persistence (survives a page reload; not device loss) ---

const PENDING_KEY = "seal.inscribe.pending";

export function loadPending() {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function savePending(record) {
  try {
    const all = loadPending();
    all[record.commitTxid] = record;
    localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch {
    // Storage may be unavailable (private mode); the flow still works in-session.
  }
}

export function clearPending(commitTxid) {
  try {
    const all = loadPending();
    delete all[commitTxid];
    localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch {
    // Nothing to clear.
  }
}

// A local log of inscriptions this browser has sent, so the details survive
// closing the dialog and reloading the page. Newest first, capped at 50.
const HISTORY_KEY = "seal.inscribe.history";

export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function addHistory(record) {
  try {
    const list = loadHistory();
    list.unshift(record);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    // Storage may be unavailable; the inscription itself is unaffected.
  }
}

export function saveHistory(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify((Array.isArray(list) ? list : []).slice(0, 50)));
  } catch {
    // Storage may be unavailable; nothing to save.
  }
}

export function clearHistory() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Nothing to clear.
  }
}
