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

const U64_MAX = (1n << 64n) - 1n;

function u64be(value) {
  let n;
  try {
    n = BigInt(value);
  } catch (error) {
    throw new Error("bad height");
  }
  if (n < 0n || n > U64_MAX) throw new Error("bad height");
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n, false);
  return out;
}

function parseId(inscriptionId) {
  const match = /^([0-9a-f]{64})i(\d+)$/i.exec(String(inscriptionId).trim());
  if (!match) throw new Error("bad inscription id");
  let index;
  try {
    index = BigInt(match[2]);
  } catch (error) {
    throw new Error("bad inscription id");
  }
  if (index < 0n || index > 4294967295n) throw new Error("bad inscription id");
  const indexBytes = new Uint8Array(4);
  new DataView(indexBytes.buffer).setUint32(0, Number(index), false);
  return concat([hexToBytes(match[1]), indexBytes]);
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
  if (!Array.isArray(proof)) return false;
  let node = await leafHash(height, inscriptionId);
  for (const step of proof) {
    if (!step || (step.direction !== "left" && step.direction !== "right")) return false;
    const sibling = hexToBytes(step.hash);
    if (sibling.length !== 32) return false;
    node = step.direction === "left" ? await parentHash(sibling, node) : await parentHash(node, sibling);
  }
  return bytesToHex(node) === String(merkleRoot).toLowerCase();
}

export async function verifySnapshot(commitment) {
  if (!commitment || typeof commitment !== "object") return false;
  const root = commitment.merkle_root != null && commitment.merkle_root !== ""
    ? commitment.merkle_root
    : commitment.root;
  if (root == null || root === "") return false;
  const height = BigInt(commitment.height);
  const cutoff = BigInt(commitment.cutoff_height);
  if (height < 0n || cutoff < 0n || height > U64_MAX || cutoff > U64_MAX) throw new Error("bad height");
  if (height >= cutoff) return false;
  const proofOk = await verifyProof(root, commitment.height, commitment.id, commitment.proof);
  const digest = await snapshotDigest(commitment.cutoff_height, root);
  return proofOk && digest === String(commitment.snapshot_digest).toLowerCase();
}
