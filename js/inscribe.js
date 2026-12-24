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
  testnet3: { mempools: ["https://mempool.space/testnet/api", "https://blockstream.info/testnet/api"], ord: "" },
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

// Nested SegWit (P2SH-P2WPKH, addresses starting with 3). The PSBT needs the
// witness-program redeem script or the wallet cannot sign the input.
function p2shRedeemScript(btc, pubkeyHex, net) {
  const hex = String(pubkeyHex || "").replace(/^0x/, "");
  if (hex.length !== 66) throw new Error("A compressed public key is required to spend a P2SH address.");
  return btc.p2wpkh(fromHex(hex), net).script;
}

// Conservative commit vsize estimate. Overestimating is safe (the change output
// absorbs the difference); underestimating would underpay the fee.
function estimateCommitVsize(nIn, payType, hasChange, extraOut = 0) {
  const inSize = payType === "tr" ? 58 : payType === "wpkh" ? 68 : payType === "sh" ? 91 : payType === "pkh" ? 148 : 68;
  const commitOut = 43; // P2TR output to the reveal address
  const changeOut = payType === "tr" ? 43 : 31;
  const base = 11 + nIn * inSize + commitOut + (hasChange ? changeOut : 0) + extraOut;
  return Math.ceil(base) + 10; // +10 vB safety margin
}

// Select UTXOs until they cover the commit value plus the commit fee. When
// `cpfp` is given (the commit spends an unconfirmed coin), the commit fee is
// raised so the parent+commit package reaches the target fee rate.
function selectCoins(utxos, commitValue, rate, payType, extraOut = 0, cpfp = null) {
  const sorted = [...utxos].filter((u) => Number(u.value) > 1000).sort((a, b) => b.value - a.value);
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
function buildRevealTx({ btc, customScripts, revealPayment, tempPriv, commitTxid, commitVout = 0, commitValue, inscriptionValue, inscriptionCount = 1, cpfpChange, changeAddress, ordinalsAddress, net, lockTime = 0, nextCommit = null }) {
  const tx = new btc.Transaction({ customScripts, lockTime: Number(lockTime) || 0 });
  tx.addInput({
    ...revealPayment,
    txid: commitTxid,
    index: Number(commitVout) || 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: revealPayment.script, amount: commitValue },
  });
  // One postage output per inscription, in envelope order. The pointer tag on
  // each inscription points at the first sat of its output (index * postage).
  const count = Math.max(1, Number(inscriptionCount) || 1);
  for (let index = 0; index < count; index += 1) {
    tx.addOutputAddress(ordinalsAddress, inscriptionValue, net);
  }
  if (nextCommit) {
    tx.addOutput({ script: nextCommit.script, amount: nextCommit.value });
  } else if (cpfpChange >= DUST) {
    tx.addOutputAddress(changeAddress, cpfpChange, net);
  }
  tx.sign(tempPriv, undefined, new Uint8Array(32));
  tx.finalize();
  return tx;
}

// Normalize a plan's contents into [{ body, encoding, contentType }]. Supports
// a single text, a text array, a single binary (contentBase64), or a binary
// array (contentsBase64) with optional per-item encodings/types.
function planItems(plan) {
  const encodings = Array.isArray(plan.contentEncodings) ? plan.contentEncodings : null;
  const types = Array.isArray(plan.contentTypes) ? plan.contentTypes : null;
  const singleEncoding = plan.contentEncoding || "";
  const singleType = plan.contentType || "text/plain;charset=utf-8";
  if (Array.isArray(plan.contentsBase64) && plan.contentsBase64.length) {
    return plan.contentsBase64.map((b64, i) => ({
      body: b64decode(b64),
      encoding: encodings ? (encodings[i] || "") : singleEncoding,
      contentType: types ? (types[i] || singleType) : singleType,
    }));
  }
  if (typeof plan.contentBase64 === "string" && plan.contentBase64.length) {
    return [{ body: b64decode(plan.contentBase64), encoding: singleEncoding, contentType: singleType }];
  }
  const list = Array.isArray(plan.contents) && plan.contents.length ? plan.contents.map(String) : [String(plan.content ?? "")];
  return list.map((text) => ({ body: enc.encode(text), encoding: singleEncoding, contentType: singleType }));
}

// Phase 1: build the unsigned commit PSBT and the plan needed to build the
// reveal later. Returns a JSON-serializable plan (safe to save in localStorage).
export async function planInscription({
  content,
  contents,
  contentBase64 = "",
  contentsBase64 = null,
  contentEncodings = null,
  contentTypes = null,
  contentEncoding = "",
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
  lockTime = 0,
}) {
  const { btc, p2tr_ord_reveal, OutOrdinalReveal } = await engine();
  const net = netOf(btc, network);
  const customScripts = [OutOrdinalReveal];

  // One commit/reveal for one or many inscriptions. Each inscription gets its
  // own postage output and a pointer to that output's first sat.
  const binary = typeof contentBase64 === "string" && contentBase64.length > 0;
  const binaryBatch = Array.isArray(contentsBase64) && contentsBase64.length > 0;
  const list = binary || binaryBatch
    ? []
    : Array.isArray(contents) && contents.length ? contents.map(String) : [String(content)];
  const items = binaryBatch
    ? contentsBase64.map((b64, i) => ({
        body: b64decode(b64),
        encoding: Array.isArray(contentEncodings) ? (contentEncodings[i] || "") : contentEncoding,
        contentType: Array.isArray(contentTypes) ? (contentTypes[i] || contentType) : contentType,
      }))
    : binary
      ? [{ body: b64decode(contentBase64), encoding: contentEncoding, contentType }]
      : list.map((text) => ({ body: enc.encode(text), encoding: contentEncoding, contentType }));
  const count = items.length;
  const inscriptionValue = INSCRIPTION_VALUE;
  const cpfpChange = CPFP_CHANGE;
  const inscriptions = items.map((item, index) => ({
    tags: {
      contentType: item.contentType,
      ...(item.encoding ? { contentEncoding: item.encoding } : {}),
      pointer: BigInt(index) * inscriptionValue,
    },
    body: item.body,
  }));
  const tempPriv = btc.utils.randomPrivateKeyBytes();
  const tempPub = btc.utils.pubSchnorr(tempPriv);
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);

  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));

  // Dry-run the reveal to measure its vsize (independent of the amounts).
  const dry = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid: "00".repeat(32), commitValue: inscriptionValue * BigInt(count) + cpfpChange + 10000n,
    inscriptionValue, inscriptionCount: count, cpfpChange, changeAddress: paymentAddress,
    ordinalsAddress, net, lockTime,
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
  const redeemScript = payType === "sh" ? p2shRedeemScript(btc, paymentPubkey, net) : undefined;

  const { selected, total, fee: commitFee } = selectCoins(utxos, commitValue + projectFee, rate, payType, extraOut, cpfp);

  const commit = new btc.Transaction({ customScripts });
  for (const utxo of selected) {
    commit.addInput({
      txid: utxo.txid,
      index: utxo.vout,
      sequence: 0xfffffffd,
      witnessUtxo: { script: payScript, amount: BigInt(utxo.value) },
      ...(tapInternalKey ? { tapInternalKey } : {}),
      ...(redeemScript ? { redeemScript } : {}),
    });
  }
  commit.addOutputAddress(revealPayment.address, commitValue, net);
  if (projectFee > 0n) commit.addOutputAddress(feeAddress, projectFee, net);
  let change = total - commitValue - projectFee - commitFee;
  const changeDust = BigInt(dustForAddress(paymentAddress));
  if (change >= changeDust) commit.addOutputAddress(paymentAddress, change, net);
  else change = 0n;

  // The exact outputs the wallet is asked to sign. finalizeCommit compares the
  // signed transaction against this list so a wallet cannot add a hidden output.
  const commitOutputs = [
    { address: revealPayment.address, value: commitValue.toString() },
    ...(projectFee > 0n ? [{ address: feeAddress, value: projectFee.toString() }] : []),
    ...(change > 0n ? [{ address: paymentAddress, value: change.toString() }] : []),
  ];

  return {
    content: binary || binaryBatch ? "" : list[0],
    contents: binary || binaryBatch ? [] : list,
    ...(binaryBatch
      ? {
          contentsBase64,
          ...(Array.isArray(contentEncodings) ? { contentEncodings } : {}),
          ...(Array.isArray(contentTypes) ? { contentTypes } : {}),
        }
      : binary ? { contentBase64 } : {}),
    ...(contentEncoding ? { contentEncoding } : {}),
    contentType,
    network,
    feeRate: rate,
    tempPrivHex: toHex(tempPriv),
    tempPubHex: toHex(tempPub),
    commitValue: commitValue.toString(),
    feeSats: projectFee.toString(),
    feeAddress: projectFee > 0n ? feeAddress : "",
    inscriptionValue: inscriptionValue.toString(),
    inscriptionCount: count,
    inscriptionValueTotal: inscriptionTotal.toString(),
    cpfpChange: cpfpChange.toString(),
    lockTime: Number(lockTime) || 0,
    revealFee: revealFee.toString(),
    revealVsize,
    inputCount: selected.length,
    utxos: selected.map((utxo) => ({ txid: utxo.txid, vout: utxo.vout, value: utxo.value })),
    ordinalsAddress,
    paymentAddress,
    paymentPubkey: paymentPubkey || "",
    commitAddress: revealPayment.address,
    commitOutputs,
    commitPsbtBase64: b64encode(commit.toPSBT(0)),
    createdAt: Date.now(),
  };
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// Compare the signed transaction outputs with the planned commit outputs. A
// wallet that adds or changes an output (e.g. a hidden fee) is rejected before
// anything is broadcast.
function verifyOutputs(list, plan, btc, net, tx = null) {
  if (!plan || !Array.isArray(plan.commitOutputs) || !plan.commitOutputs.length) return;
  const actual = (list || []).map((out) => {
    let address = "";
    const script = toHex(out.script || new Uint8Array());
    try {
      address = btc.Address(net).encode(btc.OutScript.decode(out.script));
    } catch {
      address = "";
    }
    return { address, script, value: String(out.value ?? out.amount ?? "") };
  });
  const expected = plan.commitOutputs.map((out) => ({
    address: out.address || "",
    script: out.script ? String(out.script).toLowerCase() : "",
    value: String(out.value),
  }));
  const mismatch = () => new Error("The signed transaction outputs do not match the plan. Aborting to avoid a hidden fee.");
  if (actual.length !== expected.length) throw mismatch();
  for (let index = 0; index < expected.length; index += 1) {
    const got = actual[index];
    const want = expected[index];
    if (want.script) {
      if (got.script !== want.script || got.value !== want.value) throw mismatch();
    } else if (got.address !== want.address || got.value !== want.value) {
      throw mismatch();
    }
  }
  if (Array.isArray(plan.expectedInputs) && tx) {
    const inputs = tx.inputs || [];
    if (inputs.length !== plan.expectedInputs.length) {
      throw new Error("The signed transaction inputs do not match the plan. Aborting.");
    }
    for (let index = 0; index < inputs.length; index += 1) {
      const got = inputs[index];
      const want = plan.expectedInputs[index];
      if (toHex(got.txid || new Uint8Array()) !== String(want.txid).toLowerCase() || Number(got.index) !== Number(want.vout)) {
        throw new Error("The signed transaction inputs do not match the plan. Aborting.");
      }
    }
  }
  if (plan.expectedFee != null && Array.isArray(plan.inputValues)) {
    const totalIn = plan.inputValues.reduce((sum, value) => sum + BigInt(value), 0n);
    const totalOut = (list || []).reduce((sum, out) => sum + BigInt(out.value ?? out.amount ?? 0), 0n);
    if (totalIn - totalOut !== BigInt(plan.expectedFee)) {
      throw new Error("The signed transaction fee does not match the plan. Aborting.");
    }
  }
}

// Phase 2: after the wallet signs the commit PSBT, finalize it and read its txid.
// Some wallets (e.g. Leather mobile) return the finalized raw transaction
// instead of a PSBT, so fall back to computing the txid from the raw tx.
export async function finalizeCommit(signedPsbt, plan = null) {
  const { btc } = await engine();
  const bytes = typeof signedPsbt === "string"
    ? (isHex(signedPsbt) ? fromHex(signedPsbt) : b64decode(signedPsbt))
    : signedPsbt;
  const net = netOf(btc, plan?.network || "mainnet");
  let tx = null;
  try {
    tx = btc.Transaction.fromPSBT(bytes, { allowUnknownInputs: true, allowUnknownOutputs: true });
    try {
      tx.finalize();
    } catch {
      // Already finalized by the wallet; extract() below will still work.
    }
  } catch {
    tx = null;
  }
  if (tx) {
    verifyOutputs(tx.outputs, plan, btc, net, tx);
    return { hex: toHex(tx.extract()), txid: tx.id };
  }
  // Raw transaction fallback: txid = sha256d(non-witness serialization).
  const decoded = btc.RawTx.decode(bytes);
  verifyOutputs(decoded.vout || [], plan, btc, net, decoded);
  const nonWitness = btc.RawTx.encode({ ...decoded, segwitFlag: false, witnesses: [] });
  const h1 = await sha256(nonWitness);
  const h2 = await sha256(h1);
  return { hex: toHex(bytes), txid: toHex(h2.reverse()) };
}

// Phase 3: build and sign the reveal, now that the commit txid is known.
export async function buildReveal(plan, commitTxid) {
  const { btc, p2tr_ord_reveal, OutOrdinalReveal } = await engine();
  const net = netOf(btc, plan.network);
  const customScripts = [OutOrdinalReveal];
  const tempPub = fromHex(plan.tempPubHex);
  const tempPriv = fromHex(plan.tempPrivHex);
  const items = planItems(plan);
  const inscriptionValue = BigInt(plan.inscriptionValue);
  const inscriptions = items.map((item, index) => ({
    tags: {
      contentType: item.contentType,
      ...(item.encoding ? { contentEncoding: item.encoding } : {}),
      pointer: BigInt(index) * inscriptionValue,
    },
    body: item.body,
  }));
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);
  const commitValue = BigInt(plan.commitValue);
  const cpfpChange = BigInt(plan.cpfpChange);
  const tx = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitVout: plan.commitVout || 0, commitValue, inscriptionValue, inscriptionCount: items.length, cpfpChange,
    changeAddress: plan.paymentAddress, ordinalsAddress: plan.ordinalsAddress, net,
    lockTime: plan.lockTime || 0,
  });
  return {
    hex: toHex(tx.extract()),
    txid: tx.id,
    vsize: tx.vsize,
    fee: (commitValue - inscriptionValue * BigInt(items.length) - cpfpChange).toString(),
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
  const items = planItems(plan);
  const inscriptionValue = BigInt(plan.inscriptionValue);
  const inscriptions = items.map((item, index) => ({
    tags: {
      contentType: item.contentType,
      ...(item.encoding ? { contentEncoding: item.encoding } : {}),
      pointer: BigInt(index) * inscriptionValue,
    },
    body: item.body,
  }));
  const revealPayment = btc.p2tr(undefined, p2tr_ord_reveal(tempPub, inscriptions), net, false, customScripts);
  const commitValue = BigInt(plan.commitValue);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const probe = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitValue, inscriptionValue, inscriptionCount: items.length,
    cpfpChange: CPFP_CHANGE, changeAddress: plan.paymentAddress,
    ordinalsAddress: plan.ordinalsAddress, net, lockTime: plan.lockTime || 0,
  });
  const revealFee = BigInt(Math.ceil(probe.vsize * rate));
  const cpfp = commitValue - inscriptionValue * BigInt(items.length) - revealFee;
  if (cpfp < DUST) throw new Error("The commit output is too small for this fee; use CPFP instead.");
  const tx = buildRevealTx({
    btc, customScripts, revealPayment, tempPriv,
    commitTxid, commitVout: plan.commitVout || 0, commitValue, inscriptionValue, inscriptionCount: items.length,
    cpfpChange: cpfp, changeAddress: plan.paymentAddress,
    ordinalsAddress: plan.ordinalsAddress, net, lockTime: plan.lockTime || 0,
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

// Conservative input/output vsize estimates for the reclaim flows. They match
// the sizes used by the inscription builders (P2TR keypath, P2WPKH, P2SH-P2WPKH,
// P2PKH). Used both for the UI preview and for the fee calculation.
export function inputVsizeForAddress(address) {
  if (/^(bc|tb)1p/i.test(address)) return 58;
  if (/^(bc|tb)1q/i.test(address)) return 68;
  if (/^[23]/i.test(address)) return 91;
  return 148;
}

export function outputVsizeForAddress(address) {
  if (/^(bc|tb)1p/i.test(address)) return 43;
  if (/^(bc|tb)1q/i.test(address)) return 31;
  if (/^[23]/i.test(address)) return 32;
  return 34;
}

// Dust limits by output script (sats). P2TR 330, P2WPKH 294, P2SH 540, P2PKH 546.
export function dustForAddress(address) {
  const value = String(address || "");
  if (/^(bc|tb|bcrt)1p/i.test(value)) return 330;
  if (/^(bc|tb|bcrt)1q/i.test(value)) return 294;
  if (/^[32mn]/.test(value)) return /^[32]/.test(value) ? 540 : 546;
  return 546;
}

// Reclaim: split a padded UTXO that carries one inscription at offset 0.
// Output 0 keeps the inscription on 546 sats at the ordinals address (FIFO);
// output 1 returns the clean sats to the payment address.
export async function buildSplitPaddingPsbt({ utxo, ownerAddress, ownerPubkey, ordinalsAddress, paymentAddress, feeRate, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  const value = BigInt(utxo.value);
  if (value <= INSCRIPTION_VALUE) throw new Error("This UTXO has no sats to split off.");
  const ownerDec = btc.Address(net).decode(ownerAddress);
  const ownerScript = btc.OutScript.encode(ownerDec);
  const tapInternalKey = ownerDec.type === "tr" ? xonly(ownerPubkey) : undefined;
  const redeemScript = ownerDec.type === "sh" ? p2shRedeemScript(btc, ownerPubkey, net) : undefined;
  const vsize = 11 + inputVsizeForAddress(ownerAddress) + outputVsizeForAddress(ordinalsAddress) + outputVsizeForAddress(paymentAddress);
  const fee = BigInt(Math.ceil(vsize * rate));
  const recovered = value - INSCRIPTION_VALUE - fee;
  const recoveredDust = BigInt(dustForAddress(paymentAddress));
  const postageDust = BigInt(dustForAddress(ordinalsAddress));
  if (INSCRIPTION_VALUE < postageDust) throw new Error("The postage is below the dust limit of the ordinals address.");
  if (recovered < recoveredDust) throw new Error("Not enough sats to split after the fee. Lower the fee rate or use a larger UTXO.");
  const tx = new btc.Transaction();
  tx.addInput({
    txid: utxo.txid,
    index: Number(utxo.vout),
    sequence: 0xfffffffd,
    witnessUtxo: { script: ownerScript, amount: value },
    ...(tapInternalKey ? { tapInternalKey } : {}),
    ...(redeemScript ? { redeemScript } : {}),
  });
  tx.addOutputAddress(ordinalsAddress, INSCRIPTION_VALUE, net);
  tx.addOutputAddress(paymentAddress, recovered, net);
  const outputs = [
    { address: ordinalsAddress, value: INSCRIPTION_VALUE.toString() },
    { address: paymentAddress, value: recovered.toString() },
  ];
  return {
    psbtBase64: b64encode(tx.toPSBT(0)),
    inputCount: 1,
    vsize,
    fee: fee.toString(),
    postage: INSCRIPTION_VALUE.toString(),
    recovered: recovered.toString(),
    value: value.toString(),
    outputs,
    network,
  };
}

// Reclaim: consolidate many UTXOs into one clean output at the payment address.
// Each input carries its own address/pubkey so a PSBT can mix payment and
// ordinals coins; the wallet signs every input.
export async function buildConsolidatePsbt({ inputs, paymentAddress, feeRate, network = "mainnet", junkAddress = "", outputs: planned = null }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  if (!Array.isArray(inputs) || !inputs.length) throw new Error("Select at least one UTXO to consolidate.");
  if (!Array.isArray(planned) || !planned.length) throw new Error("Missing output plan.");
  let total = 0n;
  let inVsize = 0;
  const prepared = [];
  for (const input of inputs) {
    const value = BigInt(input.value);
    if (value <= 0n) throw new Error("Invalid UTXO value.");
    const dec = btc.Address(net).decode(input.address);
    const script = btc.OutScript.encode(dec);
    const tapInternalKey = dec.type === "tr" ? xonly(input.pubkey) : undefined;
    const redeemScript = dec.type === "sh" ? p2shRedeemScript(btc, input.pubkey, net) : undefined;
    prepared.push({ ...input, value, script, tapInternalKey, redeemScript });
    total += value;
    inVsize += inputVsizeForAddress(input.address);
  }
  const outputs = [];
  let spent = 0n;
  let outVsize = 0;
  for (const item of planned) {
    const value = BigInt(item.value);
    const junk = item.kind === "junk";
    const address = junk ? junkAddress : paymentAddress;
    if (!address) throw new Error(junk ? "A quarantine address is required." : "The payment address is missing.");
    if (value < BigInt(dustForAddress(address))) throw new Error("An output would be below dust.");
    outputs.push({ address, value: value.toString(), kind: junk ? "junk" : "clean" });
    spent += value;
    outVsize += outputVsizeForAddress(address);
  }
  const fee = total - spent;
  const vsize = 11 + inVsize + outVsize;
  const minFee = BigInt(Math.ceil(vsize * rate));
  if (fee < minFee) throw new Error("The planned fee is below the selected rate.");
  const clean = outputs.filter((item) => item.kind === "clean").reduce((sum, item) => sum + BigInt(item.value), 0n);
  const junk = outputs.filter((item) => item.kind === "junk").reduce((sum, item) => sum + BigInt(item.value), 0n);
  const tx = new btc.Transaction();
  for (const input of prepared) {
    tx.addInput({
      txid: input.txid,
      index: Number(input.vout),
      sequence: 0xfffffffd,
      witnessUtxo: { script: input.script, amount: input.value },
      ...(input.tapInternalKey ? { tapInternalKey: input.tapInternalKey } : {}),
      ...(input.redeemScript ? { redeemScript: input.redeemScript } : {}),
    });
  }
  for (const output of outputs) tx.addOutputAddress(output.address, BigInt(output.value), net);
  return {
    psbtBase64: b64encode(tx.toPSBT(0)),
    inputCount: prepared.length,
    vsize,
    fee: fee.toString(),
    total: total.toString(),
    output: clean.toString(),
    junk: junk.toString(),
    outputs,
    network,
  };
}

// --- Burn reclaim (duplicate bitmaps / free BRC-20 mints) ---
// A P2TR keypath input is 57.5 vB (230 WU), so the planner and the builder
// agree on the fee. The old inputVsizeForAddress rounds it to 58 for the
// other flows; the burn flow uses the exact value to match the measured plan.
export function burnInputVsize(address) {
  if (/^(bc|tb|bcrt)1p/i.test(address)) return 57.5;
  if (/^(bc|tb|bcrt)1q/i.test(address)) return 68;
  if (/^[23]/.test(address)) return 91;
  return 148;
}

// Cost in vB to spend one clean output later (used by the planner's net).
export function spendVsizeForAddress(address) {
  if (/^(bc|tb|bcrt)1p/i.test(address)) return 57.5;
  if (/^(bc|tb|bcrt)1q/i.test(address)) return 68;
  if (/^[23]/.test(address)) return 91;
  return 148;
}

// An OP_RETURN output with an empty script (0x6a): 8 value + 1 len + 1 script.
export const BURN_OUTPUT_VSIZE = 10;
export const BURN_SCRIPT_HEX = "6a";

// Build a burn-reclaim PSBT: each extracted coin gets an OP_RETURN (1 sat, script
// 6a) that takes its inscribed sat, followed by a clean output (value - 1) to the
// payment address. Tail coins have no output: their sats pay the fee.
export async function buildBurnReclaimPsbt({ inputs, paymentAddress, outputs: planned, feeRate, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  if (!Array.isArray(inputs) || !inputs.length) throw new Error("Select at least one UTXO.");
  if (!Array.isArray(planned) || !planned.length) throw new Error("Missing output plan.");
  let total = 0n;
  let inVsize = 0;
  const prepared = [];
  for (const input of inputs) {
    const value = BigInt(input.value);
    if (value <= 0n) throw new Error("Invalid UTXO value.");
    const dec = btc.Address(net).decode(input.address);
    const script = btc.OutScript.encode(dec);
    const tapInternalKey = dec.type === "tr" ? xonly(input.pubkey) : undefined;
    const redeemScript = dec.type === "sh" ? p2shRedeemScript(btc, input.pubkey, net) : undefined;
    prepared.push({ ...input, value, script, tapInternalKey, redeemScript });
    total += value;
    inVsize += burnInputVsize(input.address);
  }
  const outputs = [];
  let spent = 0n;
  let outVsize = 0;
  for (const item of planned) {
    const value = BigInt(item.value);
    if (item.kind === "burn") {
      if (value !== 1n) throw new Error("A burn output must be exactly 1 sat.");
      outputs.push({ kind: "burn", script: BURN_SCRIPT_HEX, value: "1" });
      spent += 1n;
      outVsize += BURN_OUTPUT_VSIZE;
    } else if (item.kind === "clean") {
      if (!paymentAddress) throw new Error("The payment address is missing.");
      if (value < BigInt(dustForAddress(paymentAddress))) throw new Error("A clean output would be below dust.");
      outputs.push({ kind: "clean", address: paymentAddress, value: value.toString() });
      spent += value;
      outVsize += outputVsizeForAddress(paymentAddress);
    } else {
      throw new Error("Unknown output kind.");
    }
  }
  const fee = total - spent;
  const vsize = 11 + inVsize + outVsize;
  const minFee = BigInt(Math.ceil(vsize * rate));
  if (fee < minFee) throw new Error("The planned fee is below the selected rate.");
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  for (const input of prepared) {
    tx.addInput({
      txid: input.txid,
      index: Number(input.vout),
      sequence: 0xfffffffd,
      witnessUtxo: { script: input.script, amount: input.value },
      ...(input.tapInternalKey ? { tapInternalKey: input.tapInternalKey } : {}),
      ...(input.redeemScript ? { redeemScript: input.redeemScript } : {}),
    });
  }
  for (const output of outputs) {
    if (output.kind === "burn") tx.addOutput({ script: fromHex(output.script), amount: 1n });
    else tx.addOutputAddress(output.address, BigInt(output.value), net);
  }
  return {
    psbtBase64: b64encode(tx.toPSBT(0)),
    inputCount: prepared.length,
    vsize,
    fee: fee.toString(),
    total: total.toString(),
    outputs,
    network,
  };
}

// Build a multi-padding split PSBT: for each input, a keep output (546 sats,
// inscription) to the ordinals address, then a clean output (value - 546) to the
// payment address. The fee is taken from the last clean output by the planner.
export async function buildPaddingSplitPsbt({ inputs, ordinalsAddress, paymentAddress, outputs: planned, feeRate, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const rate = Math.max(1, Math.min(10000, Number(feeRate) || 1));
  if (!Array.isArray(inputs) || !inputs.length) throw new Error("Select at least one UTXO.");
  if (!Array.isArray(planned) || !planned.length) throw new Error("Missing output plan.");
  if (!ordinalsAddress) throw new Error("The ordinals address is missing.");
  if (!paymentAddress) throw new Error("The payment address is missing.");
  let total = 0n;
  let inVsize = 0;
  const prepared = [];
  for (const input of inputs) {
    const value = BigInt(input.value);
    if (value <= 0n) throw new Error("Invalid UTXO value.");
    const dec = btc.Address(net).decode(input.address);
    const script = btc.OutScript.encode(dec);
    const tapInternalKey = dec.type === "tr" ? xonly(input.pubkey) : undefined;
    const redeemScript = dec.type === "sh" ? p2shRedeemScript(btc, input.pubkey, net) : undefined;
    prepared.push({ ...input, value, script, tapInternalKey, redeemScript });
    total += value;
    inVsize += inputVsizeForAddress(input.address);
  }
  const outputs = [];
  let spent = 0n;
  let outVsize = 0;
  for (const item of planned) {
    const value = BigInt(item.value);
    if (item.kind === "keep") {
      if (value !== INSCRIPTION_VALUE) throw new Error("A keep output must be exactly 546 sats.");
      if (value < BigInt(dustForAddress(ordinalsAddress))) throw new Error("The postage is below the dust limit of the ordinals address.");
      outputs.push({ kind: "keep", address: ordinalsAddress, value: value.toString() });
      spent += value;
      outVsize += outputVsizeForAddress(ordinalsAddress);
    } else if (item.kind === "clean") {
      if (value < BigInt(dustForAddress(paymentAddress))) throw new Error("A clean output would be below dust.");
      outputs.push({ kind: "clean", address: paymentAddress, value: value.toString() });
      spent += value;
      outVsize += outputVsizeForAddress(paymentAddress);
    } else {
      throw new Error("Unknown output kind.");
    }
  }
  const fee = total - spent;
  const vsize = 11 + inVsize + outVsize;
  const minFee = BigInt(Math.ceil(vsize * rate));
  if (fee < minFee) throw new Error("The planned fee is below the selected rate.");
  const tx = new btc.Transaction();
  for (const input of prepared) {
    tx.addInput({
      txid: input.txid,
      index: Number(input.vout),
      sequence: 0xfffffffd,
      witnessUtxo: { script: input.script, amount: input.value },
      ...(input.tapInternalKey ? { tapInternalKey: input.tapInternalKey } : {}),
      ...(input.redeemScript ? { redeemScript: input.redeemScript } : {}),
    });
  }
  for (const output of outputs) tx.addOutputAddress(output.address, BigInt(output.value), net);
  return {
    psbtBase64: b64encode(tx.toPSBT(0)),
    inputCount: prepared.length,
    vsize,
    fee: fee.toString(),
    total: total.toString(),
    outputs,
    network,
  };
}

// Broadcast a reclaim transaction and report whether it was accepted, rejected,
// or uncertain. "Nothing was spent" is only safe when every endpoint gave a
// definitive rejection and the txid is not in any mempool.
export async function broadcastReclaim(rawHex, network = "mainnet", txid = "", { burn = false } = {}) {
  const { mempools } = netConfig(network);
  const send = async (base) => {
    if (burn) {
      // OP_RETURN outputs with a value are rejected by POST /tx (maxburnamount).
      // The package endpoint accepts them with an explicit 1-sat burn limit.
      const res = await fetch(`${base}/txs/package?maxfeerate=0.1&maxburnamount=0.00000001`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify([rawHex]),
        signal: AbortSignal.timeout(20000),
      });
      const text = (await res.text()).trim();
      if (res.status >= 500) return { ok: false, status: res.status, error: text || `HTTP ${res.status}`, uncertain: true };
      if (!res.ok) return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return { ok: false, status: res.status, error: "Unreadable response from the mempool.", uncertain: true };
      }
      if (!data || typeof data !== "object") {
        return { ok: false, status: res.status, error: "Unreadable response from the mempool.", uncertain: true };
      }
      const results = data["tx-results"] && typeof data["tx-results"] === "object" ? data["tx-results"] : {};
      let entry = null;
      for (const value of Object.values(results)) {
        if (value && typeof value === "object" && String(value.txid || "") === String(txid)) {
          entry = value;
          break;
        }
      }
      const packageMsg = data.package_msg;
      if (packageMsg === "success" && entry && !entry.error) return { ok: true, txid };
      if (packageMsg === "success" && !entry) {
        return { ok: false, status: res.status, error: "Transaction not found in the package response.", uncertain: true };
      }
      const error = entry?.error
        || (packageMsg && packageMsg !== "success" ? packageMsg : "")
        || data.error
        || "Transaction rejected.";
      return { ok: false, status: res.status, error: String(error) };
    }
    const res = await fetch(`${base}/tx`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: rawHex,
      signal: AbortSignal.timeout(20000),
    });
    const text = (await res.text()).trim();
    if (res.ok) return { ok: true, txid: txid || text };
    if (/already|txn-already-known|already in block chain/i.test(text)) return { ok: true, txid: txid || text };
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  };
  const results = await Promise.allSettled(mempools.map(send));
  const accepted = results.find((r) => r.status === "fulfilled" && r.value.ok);
  if (accepted) return { accepted: true, txid: accepted.value.txid || txid };
  if (txid) {
    const seen = await Promise.allSettled(mempools.map(async (base) => {
      const res = await fetch(`${base}/tx/${encodeURIComponent(txid)}`, { signal: AbortSignal.timeout(10000) });
      return res.ok;
    }));
    if (seen.some((r) => r.status === "fulfilled" && r.value)) return { accepted: true, txid };
  }
  const errors = [];
  for (const r of results) {
    const message = r.status === "fulfilled" ? r.value.error : (r.reason?.message || "network error");
    if (message && !errors.includes(message)) errors.push(message);
  }
  const uncertain = results.some((r) => r.status === "rejected" || (r.status === "fulfilled" && (r.value.uncertain || r.value.status >= 500)));
  return { accepted: false, uncertain, errors };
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

// Whether a transaction output has been spent (mempool or chain). Returns null
// if no source could be reached.
export async function fetchOutspend(txid, vout, network = "mainnet") {
  const { mempools } = netConfig(network);
  const read = async (base) => {
    const res = await fetch(`${base}/tx/${encodeURIComponent(txid)}/outspend/${Number(vout)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  };
  try {
    return await Promise.any(mempools.map(read));
  } catch {
    return null;
  }
}

// Fetch UTXOs for an address from the first reachable mempool. By default only
// confirmed coins are returned; pass { includeUnconfirmed: true } to also see
// pending ones (used by the adapter test page).
export async function fetchUtxos(address, network = "mainnet", { includeUnconfirmed = false, limit = 200 } = {}) {
  const { mempools } = netConfig(network);
  const read = async (base) => {
    const res = await fetch(`${base}/address/${encodeURIComponent(address)}/utxo`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  };
  let list;
  try {
    list = await Promise.any(mempools.map(read));
  } catch (error) {
    const reasons = Array.isArray(error?.errors)
      ? error.errors.map((entry) => entry?.message).filter(Boolean).join("; ")
      : error?.message || "network error";
    throw new Error(`Could not read the wallet's coins (${network}, ${address}): ${reasons || "network error"}`);
  }
  const mapped = list
    .filter((u) => includeUnconfirmed || u?.status?.confirmed)
    .map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: !!u?.status?.confirmed }))
    // An address can hold thousands of coins (e.g. an ordinals address).
    // Keep the largest ones: enough to fund the commit, and few enough that
    // the inscription check stays quick. Pass limit: 0 to get every coin.
    .sort((a, b) => b.value - a.value);
  return limit > 0 ? mapped.slice(0, limit) : mapped;
}

// Server-side cross-check: the outpoints of an address that carry inscriptions,
// read from the UniSat index through our own proxy (/api/unisat/...). Mainnet
// only. Best-effort: if the proxy is unreachable it returns an empty set and the
// caller falls back to the local wallet filter.
export async function fetchInscribedOutpoints(address, { strict = false } = {}) {
  const out = new Set();
  const base = `/api/unisat/v1/indexer/address/${encodeURIComponent(address)}/inscription-utxo-data`;
  let cursor = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    let data;
    try {
      const res = await fetch(`${base}?cursor=${cursor}&size=100`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        if (strict) throw new Error(`Inscription index HTTP ${res.status}`);
        break;
      }
      data = await res.json();
    } catch (error) {
      if (strict) throw error;
      break;
    }
    if (!data?.data || typeof data.data !== "object") {
      if (strict) throw new Error("Inscription index returned an invalid response");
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
        signal: AbortSignal.timeout(20000),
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

// Broadcast to every mempool at once and return the first acceptance.
export async function broadcastFast(rawHex, network = "mainnet") {
  const { mempools } = netConfig(network);
  const send = async (base) => {
    const res = await fetch(`${base}/tx`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: rawHex,
      signal: AbortSignal.timeout(20000),
    });
    const text = (await res.text()).trim();
    if (res.ok) return text;
    if (/already|txn-already-known|already in block chain/i.test(text)) return text;
    throw new Error(text || `HTTP ${res.status}`);
  };
  try {
    return await Promise.any(mempools.map(send));
  } catch (error) {
    const first = error?.errors?.[0];
    throw new Error(`Broadcast failed: ${first?.message || error?.message || "network error"}`);
  }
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
