// Domain-separated SEAL Merkle proof and snapshot_digest.
// Browser WebCrypto and Node crypto. No dependencies.
//
// Leaf:       SHA256(0x00 || "seal" || height_8be || inscription_id_36)
// Internal:   SHA256(0x01 || left || right)
// Commitment: SHA256(0x02 || "seal-snapshot" || cutoff_height_8be || merkle_root)

function concat(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex).trim().toLowerCase();
  if (clean.length % 2 !== 0 || /[^0-9a-f]/.test(clean)) throw new Error("bad hex");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function u64be(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

function parseId(inscriptionId) {
  const match = /^([0-9a-f]{64})i(\d+)$/i.exec(String(inscriptionId).trim());
  if (!match) throw new Error("bad inscription id");
  const index = new Uint8Array(4);
  new DataView(index.buffer).setUint32(0, Number(match[2]), false);
  return concat([hexToBytes(match[1]), index]);
}

async function sha256(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle) return new Uint8Array(await subtle.digest("SHA-256", bytes));
  const { createHash } = await import("node:crypto");
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export async function leafHash(height, inscriptionId) {
  const payload = concat([Uint8Array.of(0x00), new TextEncoder().encode("seal"), u64be(height), parseId(inscriptionId)]);
  return sha256(payload);
}

export async function parentHash(left, right) {
  return sha256(concat([Uint8Array.of(0x01), left, right]));
}

export async function snapshotDigest(cutoffHeight, merkleRoot) {
  const root = typeof merkleRoot === "string" ? hexToBytes(merkleRoot) : merkleRoot;
  if (root.length !== 32) throw new Error("merkle root must be 32 bytes");
  const payload = concat([
    Uint8Array.of(0x02),
    new TextEncoder().encode("seal-snapshot"),
    u64be(cutoffHeight),
    root,
  ]);
  return bytesToHex(await sha256(payload));
}

export async function verifyProof(merkleRoot, height, inscriptionId, proof) {
  let node = await leafHash(height, inscriptionId);
  for (const step of proof) {
    const sibling = hexToBytes(step.hash);
    if (sibling.length !== 32) return false;
    node = step.direction === "left" ? await parentHash(sibling, node) : await parentHash(node, sibling);
  }
  return bytesToHex(node) === String(merkleRoot).toLowerCase();
}

export async function verifySnapshot(commitment) {
  const proofOk = await verifyProof(commitment.merkle_root, commitment.height, commitment.id, commitment.proof);
  const digest = await snapshotDigest(commitment.cutoff_height, commitment.merkle_root);
  return proofOk && digest === String(commitment.snapshot_digest).toLowerCase();
}
