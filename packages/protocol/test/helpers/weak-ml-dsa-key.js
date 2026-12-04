// An ML-DSA-65 public key whose t1 is zero, and the "signatures" anyone can
// make under it without a secret (specification 4.5): z = 0 and no hints, so
// a verifier's A*z - c*t1*2^d is zero whatever c is, and c~ is just the hash
// of mu and the encoding of w1 = 0. The vectors' generator makes the same.
import { shake256 } from "@noble/hashes/sha3.js";

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// rho, then 1,920 zero bytes of t1.
export function weakMlDsa65Key(rho = new Uint8Array(32).fill(7)) {
  const key = new Uint8Array(1952);
  key.set(rho, 0);
  return key;
}

export function forgeUnderWeakKey(publicKey, message, context) {
  const tr = shake256(publicKey, { dkLen: 64 });
  const ctx = new TextEncoder().encode(context);
  const mu = shake256.create({ dkLen: 64 }).update(tr).update(concat([Uint8Array.of(0, ctx.length), ctx, message])).digest();
  const cTilde = shake256.create({ dkLen: 48 }).update(mu).update(new Uint8Array(768)).digest();
  // z = 0, packed as gamma1 - 0 = 2^19 in 20 bits per coefficient.
  const z = new Uint8Array(3200);
  for (let index = 0; index < z.length; index += 5) {
    z[index + 2] = 0x08;
    z[index + 4] = 0x80;
  }
  return concat([cTilde, z, new Uint8Array(61)]);
}

// The expanded private key (FIPS 204 skEncode) behind such a key: s1 and s2
// are zero, so t is zero, and so are t1 and t0.
export function weakExpandedSecretKey(publicKey) {
  const rho = publicKey.subarray(0, 32);
  const tr = shake256(publicKey, { dkLen: 64 });
  // Each coefficient of s1 and s2 is stored as eta - c = 4, a nibble.
  const s = new Uint8Array(640 + 768).fill(0x44);
  // Each of t0 as 2^12 - c in 13 bits: eight of them in 13 bytes.
  const group = [0x00, 0x10, 0x00, 0x02, 0x40, 0x00, 0x08, 0x00, 0x01, 0x20, 0x00, 0x04, 0x80];
  const t0 = new Uint8Array(2496);
  for (let index = 0; index < t0.length; index += group.length) t0.set(group, index);
  return concat([rho, new Uint8Array(32).fill(1), tr, s, t0]);
}
