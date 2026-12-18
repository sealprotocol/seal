// Sale engine: the seller's PSBT (2-dummy algorithm) and the buyer's completion.
//
// Reference: msigner (Magic Eden, Apache-2.0) and ord issue #802. The seller
// signs ONE input with SIGHASH_SINGLE|ANYONECANPAY committing to the payment
// output at the same index; the buyer adds the two dummy inputs, the payment
// inputs, the inscription output and the change, then signs the rest with
// SIGHASH_ALL. The whole trade is one on-chain transaction.
//
// Why the two dummy inputs: an inscription follows its sat, so it lands in the
// output that contains that sat. Two dummy inputs (600 sats each) plus a dummy
// output of the same value shift the inscription's sat exactly to the start of
// the buyer's inscription output (index 1), while the seller's payment stays at
// index 2 (the seller's input index), so SIGHASH_SINGLE guarantees the payment.
//
// Layout (indices fixed by the 2-dummy algorithm):
//   inputs:  #0 dummy  #1 dummy  #2 inscription (seller)  #3.. payment (buyer)
//   outputs: #0 dummy  #1 inscription->buyer  #2 payment->seller  #3.. fee/new dummies/change
//
// The heavy crypto (@scure/btc-signer) is vendored and loaded lazily, like
// inscribe.js. NOTE: this moves real inscriptions and funds; it must be tested
// on testnet3 with a real wallet before it is trusted on mainnet.

const DUMMY_VALUE = 600n; // each dummy UTXO (msigner convention)
const SELLER_INDEX = 2; // the seller's input/output index
const DUST = 330n;

let enginePromise = null;
function engine() {
  if (!enginePromise) enginePromise = import("./vendor/ordinals.bundle.js?v=1");
  return enginePromise;
}

function netOf(btc, network) {
  return !network || network === "mainnet" ? btc.NETWORK : btc.TEST_NETWORK;
}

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

// x-only form of a taproot public key (drops the 0x02/0x03 prefix if present).
function xonly(pubkeyHex) {
  const hex = String(pubkeyHex || "").replace(/^0x/, "");
  if (hex.length === 64) return fromHex(hex);
  if (hex.length === 66) return fromHex(hex.slice(2));
  throw new Error("The wallet did not return a usable public key.");
}

// A PSBT input for a UTXO held at `address`. For a taproot address the wallet
// needs the x-only internal key to sign.
function inputFor(btc, net, utxo, address, pubkey) {
  const dec = btc.Address(net).decode(address);
  const script = btc.OutScript.encode(dec);
  const input = {
    txid: utxo.txid,
    index: Number(utxo.vout),
    witnessUtxo: { script, amount: BigInt(utxo.value) },
  };
  if (dec.type === "tr" && pubkey) input.tapInternalKey = xonly(pubkey);
  return input;
}

// The seller's listing PSBT: one input (the inscription UTXO) and one output
// (the price plus the inscription's postage back to the seller). The wallet
// signs input 0 with SIGHASH_SINGLE|ANYONECANPAY. Nothing is broadcast here.
export async function buildSellPsbt({ inscription, sellerAddress, sellerPubkey, price, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const psbt = new btc.Transaction();
  const dec = btc.Address(net).decode(sellerAddress);
  const script = btc.OutScript.encode(dec);
  const value = BigInt(inscription.value);
  const input = {
    txid: inscription.txid,
    index: Number(inscription.vout),
    witnessUtxo: { script, amount: value },
    sighashType: btc.SigHash.SINGLE_ANYONECANPAY,
  };
  if (dec.type === "tr" && sellerPubkey) input.tapInternalKey = xonly(sellerPubkey);
  psbt.addInput(input);
  // The seller gets the price plus the inscription's own postage back.
  psbt.addOutputAddress(sellerAddress, value + BigInt(price), net);
  return b64encode(psbt.toPSBT(0));
}

// The buyer's PSBT: two dummy inputs, the seller's inscription input, the
// buyer's payment inputs; dummy output, inscription output, seller payment,
// two fresh dummy outputs and change. The buyer signs its own inputs with
// SIGHASH_ALL; finalizeBuyPsbt then merges the seller's signature.
export async function buildBuyPsbt({
  inscription,
  sellerAddress,
  sellerTapInternalKey,
  price,
  buyerAddress,
  buyerPubkey,
  buyerTokenReceiveAddress,
  dummyUtxos,
  paymentUtxos,
  feeRate,
  network = "mainnet",
}) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const psbt = new btc.Transaction();
  const value = BigInt(inscription.value);
  const offset = BigInt(inscription.offset || 0);
  const d1 = BigInt(dummyUtxos[0].value);
  const d2 = BigInt(dummyUtxos[1].value);
  const priceB = BigInt(price);

  // Inputs: dummy #0, dummy #1, the seller's inscription #2, then the payment.
  psbt.addInput(inputFor(btc, net, dummyUtxos[0], buyerAddress, buyerPubkey));
  psbt.addInput(inputFor(btc, net, dummyUtxos[1], buyerAddress, buyerPubkey));
  const sellerDec = btc.Address(net).decode(sellerAddress);
  const sellerScript = btc.OutScript.encode(sellerDec);
  const sellerInput = {
    txid: inscription.txid,
    index: Number(inscription.vout),
    witnessUtxo: { script: sellerScript, amount: value },
  };
  // TAP Wallet needs the seller's taproot internal key on this input to
  // extract its address for the confirmation screen; without it the mobile
  // dialog stays loading ("Unknown output type").
  if (sellerTapInternalKey) sellerInput.tapInternalKey = sellerTapInternalKey;
  psbt.addInput(sellerInput);
  let totalIn = d1 + d2 + value;
  for (const utxo of paymentUtxos) {
    psbt.addInput(inputFor(btc, net, utxo, buyerAddress, buyerPubkey));
    totalIn += BigInt(utxo.value);
  }

  // Outputs: dummy #0 (dummy inputs + the inscription's offset), the inscription
  // to the buyer #1, the seller's payment #2, two fresh dummies, then change.
  psbt.addOutputAddress(buyerAddress, d1 + d2 + offset, net);
  psbt.addOutputAddress(buyerTokenReceiveAddress, value, net);
  psbt.addOutputAddress(sellerAddress, value + priceB, net);
  psbt.addOutputAddress(buyerAddress, DUMMY_VALUE, net);
  psbt.addOutputAddress(buyerAddress, DUMMY_VALUE, net);

  // Conservative fee estimate (P2WPKH-sized inputs, one change output).
  const nIn = psbt.inputsLength;
  const nOut = psbt.outputsLength + 1;
  const vsize = 10 + nIn * 68 + nOut * 34 + 10;
  const fee = BigInt(Math.ceil(vsize * Math.max(1, Number(feeRate) || 1)));
  const totalOut = d1 + d2 + offset + value + value + priceB + DUMMY_VALUE + DUMMY_VALUE;
  const change = totalIn - totalOut - fee;
  if (change < 0n) throw new Error("Not enough funds to buy this inscription.");
  if (change >= DUST) psbt.addOutputAddress(buyerAddress, change, net);

  return b64encode(psbt.toPSBT(0));
}

// A split transaction: spend one wallet UTXO and create `count` small outputs
// (the dummies the 2-dummy buy needs) plus change, all back to the same
// address. Used by the buy flow when the payment address has too few UTXOs.
export async function buildSplitPsbt({ utxo, address, pubkey, count = 2, feeRate, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const psbt = new btc.Transaction();
  psbt.addInput(inputFor(btc, net, utxo, address, pubkey));
  const each = DUMMY_VALUE;
  const nOut = count + 1;
  const vsize = 11 + 68 + nOut * 34 + 10;
  const fee = BigInt(Math.ceil(vsize * Math.max(1, Number(feeRate) || 1)));
  const change = BigInt(utxo.value) - each * BigInt(count) - fee;
  if (change < 0n) throw new Error("Not enough funds to split the coins.");
  for (let i = 0; i < count; i += 1) psbt.addOutputAddress(address, each, net);
  if (change >= DUST) psbt.addOutputAddress(address, change, net);
  return b64encode(psbt.toPSBT(0));
}

// Finalize a simple, single-owner PSBT (the split) and return the raw tx.
export async function finalizePsbt({ signedPsbt, network = "mainnet" }) {
  const { btc } = await engine();
  const tx = btc.Transaction.fromPSBT(b64decode(signedPsbt));
  for (let i = 0; i < tx.inputsLength; i += 1) tx.finalizeIdx(i);
  return { hex: toHex(tx.extract()), txid: tx.id };
}

// The seller's taproot internal key, read from the listing's signed sell PSBT.
// Used to fill the seller input in the buy PSBT so TAP Wallet can decode it.
export async function sellPsbtTapInternalKey(sellPsbt) {
  const { btc } = await engine();
  try {
    const seller = btc.Transaction.fromPSBT(b64decode(sellPsbt));
    const key = seller.getInput(0).tapInternalKey;
    return key ? Uint8Array.from(key) : null;
  } catch {
    return null;
  }
}

// Merge the seller's signature into the buyer's signed PSBT, finalize and
// return the raw transaction. The seller's signature commits to the inscription
// input and the payment output; both are identical in the buyer's transaction,
// so the signature stays valid (SIGHASH_SINGLE|ANYONECANPAY).
export async function finalizeBuyPsbt({ signedBuyPsbt, sellPsbt, network = "mainnet" }) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  const buyer = btc.Transaction.fromPSBT(b64decode(signedBuyPsbt));
  const seller = btc.Transaction.fromPSBT(b64decode(sellPsbt));
  const sellerInput = seller.getInput(0);
  const patch = {};
  if (sellerInput.tapInternalKey) patch.tapInternalKey = sellerInput.tapInternalKey;
  if (sellerInput.tapKeySig) patch.tapKeySig = sellerInput.tapKeySig;
  if (sellerInput.partialSig) patch.partialSig = sellerInput.partialSig;
  if (sellerInput.finalScriptWitness) patch.finalScriptWitness = sellerInput.finalScriptWitness;
  buyer.updateInput(SELLER_INDEX, patch);
  const failures = [];
  for (let i = 0; i < buyer.inputsLength; i += 1) {
    try { buyer.finalizeIdx(i); } catch (error) { failures.push(`${i}: ${error.message}`); }
  }
  try {
    return { hex: toHex(buyer.extract()), txid: buyer.id };
  } catch (error) {
    const fields = [];
    for (let i = 0; i < buyer.inputsLength; i += 1) {
      const input = buyer.getInput(i);
      const keys = ["tapKeySig", "partialSig", "finalScriptWitness", "tapInternalKey", "sighashType", "witnessUtxo"].filter((k) => input[k] !== undefined);
      fields.push(`${i}[${keys.join(",")}]`);
    }
    throw new Error(`${error.message}; inputs ${fields.join(" ")}; finalize ${failures.join("; ") || "ok"}`);
  }
}

// Parse a seller's sale PSBT (one input, one output) into the pieces a batch
// buy needs. The seller signed input 0 with SIGHASH_SINGLE|ANYONECANPAY, so the
// batch transaction must keep that input at the same index as its payment
// output.
export async function parseSellPsbt(sellPsbt) {
  const { btc } = await engine();
  const tx = btc.Transaction.fromPSBT(b64decode(sellPsbt));
  if (tx.inputsLength !== 1 || tx.outputsLength !== 1) {
    throw new Error("The sale PSBT must have one input and one output.");
  }
  const input = tx.getInput(0);
  const output = tx.getOutput(0);
  const witness = input.witnessUtxo;
  if (!witness) throw new Error("The sale PSBT input has no witness UTXO.");
  return {
    txid: toHex(input.txid),
    vout: Number(input.index),
    value: BigInt(witness.amount),
    script: witness.script,
    paymentValue: BigInt(output.amount),
    paymentScript: output.script,
    tapInternalKey: input.tapInternalKey ? Uint8Array.from(input.tapInternalKey) : null,
  };
}

// A batch buy: one transaction that buys several inscriptions from different
// sellers. Layout (n listings):
//   inputs:  #0 dummy  #1 dummy  #2..n+1 seller inputs  #n+2.. payment (buyer)
//   outputs: #0 dummy  #1 inscription output (all sats)  #2..n+1 seller payments
//            #n+2.. fresh dummies and change
// Seller k's input is at index 2+k and its payment output is at the same index,
// so each seller's SIGHASH_SINGLE|ANYONECANPAY signature stays valid. The dummy
// output and the inscription output are sized so every inscription sat lands in
// output #1 (the buyer's ordinals address).
export async function buildBatchBuyPsbt({
  listings, // [{ sellPsbt, satpoint, price }]
  buyerAddress,
  buyerPubkey,
  buyerTokenReceiveAddress,
  dummyUtxos,
  paymentUtxos,
  feeRate,
  network = "mainnet",
}) {
  const { btc } = await engine();
  const net = netOf(btc, network);
  if (!Array.isArray(listings) || !listings.length) throw new Error("No listings to buy.");
  if (!dummyUtxos || dummyUtxos.length < 2) throw new Error("Two dummy UTXOs are required.");
  const sellers = [];
  for (const listing of listings) {
    const seller = await parseSellPsbt(listing.sellPsbt);
    const match = /^([0-9a-f]{64}):(\d+):(\d+)$/i.exec(String(listing.satpoint || ""));
    if (!match) throw new Error("A listing has no valid satpoint.");
    if (seller.txid.toLowerCase() !== match[1].toLowerCase() || seller.vout !== Number(match[2])) {
      throw new Error("A sale PSBT does not match its satpoint.");
    }
    const price = BigInt(listing.price);
    if (seller.paymentValue !== seller.value + price) {
      throw new Error("A sale PSBT does not pay the listing price.");
    }
    sellers.push({ seller, offset: Number(match[3]), price });
  }
  const d1 = BigInt(dummyUtxos[0].value);
  const d2 = BigInt(dummyUtxos[1].value);
  const offset0 = sellers[0].offset;
  const maxOffset = Math.max(...sellers.map((item) => item.offset));
  const sumValue = sellers.reduce((acc, item) => acc + item.seller.value, 0n);
  const dummyOutputValue = d1 + d2 + BigInt(offset0);
  const inscriptionValue = sumValue + BigInt(maxOffset - offset0) + 1n;

  const psbt = new btc.Transaction();
  psbt.addInput(inputFor(btc, net, dummyUtxos[0], buyerAddress, buyerPubkey));
  psbt.addInput(inputFor(btc, net, dummyUtxos[1], buyerAddress, buyerPubkey));
  for (const item of sellers) {
    const input = {
      txid: item.seller.txid,
      index: item.seller.vout,
      witnessUtxo: { script: item.seller.script, amount: item.seller.value },
    };
    if (item.seller.tapInternalKey) input.tapInternalKey = item.seller.tapInternalKey;
    psbt.addInput(input);
  }
  let totalIn = d1 + d2 + sumValue;
  for (const utxo of paymentUtxos) {
    psbt.addInput(inputFor(btc, net, utxo, buyerAddress, buyerPubkey));
    totalIn += BigInt(utxo.value);
  }

  psbt.addOutputAddress(buyerAddress, dummyOutputValue, net);
  psbt.addOutputAddress(buyerTokenReceiveAddress, inscriptionValue, net);
  for (const item of sellers) {
    psbt.addOutput({ script: item.seller.paymentScript, amount: item.seller.paymentValue });
  }
  psbt.addOutputAddress(buyerAddress, DUMMY_VALUE, net);
  psbt.addOutputAddress(buyerAddress, DUMMY_VALUE, net);

  const nIn = psbt.inputsLength;
  const nOut = psbt.outputsLength + 1;
  const vsize = 10 + nIn * 68 + nOut * 34 + 10;
  const fee = BigInt(Math.ceil(vsize * Math.max(1, Number(feeRate) || 1)));
  const totalOut = dummyOutputValue + inscriptionValue + sellers.reduce((acc, item) => acc + item.seller.paymentValue, 0n) + DUMMY_VALUE * 2n;
  const change = totalIn - totalOut - fee;
  if (change < 0n) throw new Error("Not enough funds to buy these inscriptions.");
  if (change >= DUST) psbt.addOutputAddress(buyerAddress, change, net);
  return b64encode(psbt.toPSBT(0));
}

// Merge every seller's signature into the batch transaction, finalize and
// return the raw transaction. Seller k is at input index 2+k.
export async function finalizeBatchBuyPsbt({ signedBuyPsbt, sellPsbts, network = "mainnet" }) {
  const { btc } = await engine();
  const buyer = btc.Transaction.fromPSBT(b64decode(signedBuyPsbt));
  for (let k = 0; k < sellPsbts.length; k += 1) {
    const seller = btc.Transaction.fromPSBT(b64decode(sellPsbts[k]));
    const sellerInput = seller.getInput(0);
    const patch = {};
    if (sellerInput.tapInternalKey) patch.tapInternalKey = sellerInput.tapInternalKey;
    if (sellerInput.tapKeySig) patch.tapKeySig = sellerInput.tapKeySig;
    if (sellerInput.partialSig) patch.partialSig = sellerInput.partialSig;
    if (sellerInput.finalScriptWitness) patch.finalScriptWitness = sellerInput.finalScriptWitness;
    buyer.updateInput(2 + k, patch);
  }
  const failures = [];
  for (let i = 0; i < buyer.inputsLength; i += 1) {
    try { buyer.finalizeIdx(i); } catch (error) { failures.push(`${i}: ${error.message}`); }
  }
  try {
    return { hex: toHex(buyer.extract()), txid: buyer.id };
  } catch (error) {
    throw new Error(`${error.message}; finalize ${failures.join("; ") || "ok"}`);
  }
}
