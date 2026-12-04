// Everything cryptographic the protocol does, on pure-JavaScript primitives
// (the noble libraries), so that the package runs unchanged in Node.js, in
// browsers and in React Native. Nothing here reaches for a platform's own
// crypto module or for Node's Buffer.
//
// Keys travel as PEM, as they always have: an Ed25519 public key as the PEM of
// its SubjectPublicKeyInfo (RFC 8410), a private key as PKCS #8. The small DER
// reader below only needs to recognise those structures well enough to tell
// "not a key" from "a key of another type", which callers report differently.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { FiberOfferError } from "./errors.js";

const encoder = new TextEncoder();

export function utf8Bytes(text) {
  return encoder.encode(text);
}

// The UTF-8 length of a string, without building the bytes.
export function utf8Length(text) {
  let length = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 3;
      }
    } else length += 3;
  }
  return length;
}

export function sha256Bytes(bytes) {
  return sha256(bytes);
}

export function hex(bytes) {
  return bytesToHex(bytes);
}

export function randomSeed(length = 32) {
  return randomBytes(length);
}

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

// --- Base64 -----------------------------------------------------------------

const STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeBase64With(alphabet, bytes, pad) {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const n = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + alphabet[n & 63];
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const n = bytes[index] << 16;
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + (pad ? "==" : "");
  } else if (rest === 2) {
    const n = (bytes[index] << 16) | (bytes[index + 1] << 8);
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + (pad ? "=" : "");
  }
  return out;
}

// Decodes `text` written in `alphabet`. Padding is optional unless `padded`
// requires it; any character outside the alphabet is refused. Unused low bits
// in the last character are ignored here; callers that need the one spelling
// of a value compare the re-encoding.
function decodeBase64With(alphabet, text, padded) {
  let body = text;
  const padding = body.length - body.replace(/=+$/, "").length;
  body = body.slice(0, body.length - padding);
  if (padding > 2 || (padded && (body.length + padding) % 4 !== 0) || (!padded && padding > 0 && (body.length + padding) % 4 !== 0)) {
    throw new Error("invalid base64 padding");
  }
  if (body.length % 4 === 1) throw new Error("invalid base64 length");
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const character of body) {
    const value = alphabet.indexOf(character);
    if (value < 0) throw new Error("invalid base64 character");
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset] = (buffer >> bits) & 255;
      offset += 1;
    }
  }
  return out;
}

export function base64UrlEncodeBytes(bytes) {
  return encodeBase64With(URL_SAFE, bytes, false);
}

export function base64UrlDecodeBytes(text) {
  return decodeBase64With(URL_SAFE, text, false);
}

export function base64EncodeBytes(bytes) {
  return encodeBase64With(STANDARD, bytes, true);
}

export function base64DecodeBytes(text) {
  return decodeBase64With(STANDARD, text, true);
}

// --- PEM and DER ------------------------------------------------------------

// The one spelling of a key in PEM: base64 in lines of 64 characters, a line
// feed after each line, as OpenSSL writes it.
export function pemEncode(label, der) {
  const body = base64EncodeBytes(der).match(/.{1,64}/g).join("\n");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

// Reads one PEM block written loosely: any surrounding whitespace, CRLF or LF,
// base64 in lines of any length. Returns { label, der }, or undefined when the
// text is not a PEM block.
export function pemDecode(text) {
  if (typeof text !== "string") return undefined;
  const match = /^\s*-----BEGIN ([A-Z0-9 ]+)-----\s*([A-Za-z0-9+/=\s]*?)\s*-----END \1-----\s*$/.exec(text);
  if (!match) return undefined;
  try {
    return { label: match[1], der: base64DecodeBytes(match[2].replace(/\s+/g, "")) };
  } catch {
    return undefined;
  }
}

// Reads the DER element at `offset`: { tag, value, end }. Throws on anything
// that is not definite-length DER within the buffer.
function readElement(bytes, offset) {
  if (offset + 2 > bytes.length) throw new Error("truncated DER");
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 3 || start + count > bytes.length) throw new Error("unsupported DER length");
    length = 0;
    for (let index = 0; index < count; index += 1) length = (length << 8) | bytes[start + index];
    if (length < 0x80 || (count > 1 && length < 1 << (8 * (count - 1)))) throw new Error("non-minimal DER length");
    start += count;
  }
  const end = start + length;
  if (end > bytes.length) throw new Error("truncated DER");
  return { tag, value: bytes.subarray(start, end), end };
}

// The elements that follow one another in `content`, which they must fill.
function readItems(content) {
  const items = [];
  for (let offset = 0; offset < content.length; ) {
    const item = readElement(content, offset);
    items.push(item);
    offset = item.end;
  }
  return items;
}

function readSequence(bytes) {
  const outer = readElement(bytes, 0);
  if (outer.tag !== 0x30 || outer.end !== bytes.length) throw new Error("not a DER sequence");
  return readItems(outer.value);
}

// The algorithm identifier's OID, as DER content bytes in hex, and whether it
// carries parameters.
function readAlgorithm(element) {
  if (element.tag !== 0x30) throw new Error("not an algorithm identifier");
  const parts = readItems(element.value);
  if (parts.length < 1 || parts.length > 2 || parts[0].tag !== 0x06) throw new Error("not an algorithm identifier");
  return { oid: hex(parts[0].value), hasParameters: parts.length === 2 };
}

// SubjectPublicKeyInfo: { oid, hasParameters, key } with the bit string's bytes.
export function parseSubjectPublicKeyInfo(der) {
  const parts = readSequence(der);
  if (parts.length !== 2 || parts[1].tag !== 0x03) throw new Error("not a SubjectPublicKeyInfo");
  const algorithm = readAlgorithm(parts[0]);
  const bits = parts[1].value;
  if (bits.length < 1 || bits[0] !== 0) throw new Error("public key bit string has unused bits");
  return { ...algorithm, key: bits.subarray(1) };
}

// PKCS #8 OneAsymmetricKey, version 1 or 2 (RFC 5958): { oid, hasParameters,
// privateKey, publicKey? } where privateKey is the octet string's content.
export function parsePrivateKeyInfo(der) {
  const parts = readSequence(der);
  if (parts.length < 3 || parts[0].tag !== 0x02 || parts[0].value.length !== 1 || parts[0].value[0] > 1) {
    throw new Error("not a PKCS #8 private key");
  }
  const algorithm = readAlgorithm(parts[1]);
  if (parts[2].tag !== 0x04) throw new Error("not a PKCS #8 private key");
  let publicKey;
  for (const part of parts.slice(3)) {
    if (part.tag === 0xa0) continue; // attributes
    if (part.tag === 0x81 && parts[0].value[0] === 1) {
      if (part.value.length < 1 || part.value[0] !== 0) throw new Error("public key bit string has unused bits");
      publicKey = part.value.subarray(1);
    } else {
      throw new Error("unexpected element in a PKCS #8 private key");
    }
  }
  return { ...algorithm, privateKey: parts[2].value, publicKey };
}

// Labels that announce a key of another type in its own, older format.
const OTHER_KEY_LABELS = new Set(["RSA PUBLIC KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "DSA PRIVATE KEY"]);

// --- Ed25519 ----------------------------------------------------------------

const ED25519_OID = "2b6570"; // 1.3.101.112
const ED25519_SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
]);

// The 32-byte public key in an Ed25519 public key PEM. Throws
// INVALID_PUBLIC_KEY for text that is not a public key, and INVALID_KEY_TYPE
// for a public key of another algorithm.
export function ed25519PublicKeyFromPem(pem, field) {
  const block = pemDecode(pem);
  if (block && OTHER_KEY_LABELS.has(block.label)) {
    throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
  }
  let info;
  try {
    if (!block || block.label !== "PUBLIC KEY") throw new Error("not a public key");
    info = parseSubjectPublicKeyInfo(block.der);
  } catch {
    throw new FiberOfferError(`${field} is not a valid public key`, "INVALID_PUBLIC_KEY");
  }
  if (info.oid !== ED25519_OID) {
    throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
  }
  if (info.hasParameters || info.key.length !== 32) {
    throw new FiberOfferError(`${field} is not a valid public key`, "INVALID_PUBLIC_KEY");
  }
  return Uint8Array.from(info.key);
}

// The 32-byte seed in an Ed25519 private key PEM (PKCS #8). Throws
// INVALID_PRIVATE_KEY or INVALID_KEY_TYPE.
export function ed25519SeedFromPem(pem, field) {
  const block = pemDecode(pem);
  if (block && OTHER_KEY_LABELS.has(block.label)) {
    throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
  }
  let info;
  try {
    if (!block || block.label !== "PRIVATE KEY") throw new Error("not a private key");
    info = parsePrivateKeyInfo(block.der);
  } catch {
    throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
  }
  if (info.oid !== ED25519_OID) {
    throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
  }
  let seed;
  try {
    if (info.hasParameters) throw new Error("parameters");
    const inner = readElement(info.privateKey, 0);
    if (inner.tag !== 0x04 || inner.end !== info.privateKey.length || inner.value.length !== 32) throw new Error("seed");
    seed = Uint8Array.from(inner.value);
  } catch {
    throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
  }
  // A version 2 key also carries its public key, which must be the one the
  // seed derives.
  if (info.publicKey && !equalBytes(info.publicKey, ed25519.getPublicKey(seed))) {
    throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
  }
  return seed;
}

export function ed25519PublicKeyPem(publicKey) {
  return pemEncode("PUBLIC KEY", concatBytes(ED25519_SPKI_PREFIX, publicKey));
}

export function ed25519PrivateKeyPem(seed) {
  return pemEncode("PRIVATE KEY", concatBytes(ED25519_PKCS8_PREFIX, seed));
}

export function ed25519SpkiDer(publicKey) {
  return concatBytes(ED25519_SPKI_PREFIX, publicKey);
}

export function ed25519GenerateSeed() {
  return ed25519.utils.randomSecretKey();
}

export function ed25519PublicKeyOf(seed) {
  return ed25519.getPublicKey(seed);
}

export function ed25519Sign(message, seed) {
  return ed25519.sign(message, seed);
}

// RFC 8032 verification, strict: S must be below the group order, A and R
// must be canonical encodings, and A must not be a point of small order. A
// small-order key would let anyone make signatures that verify for any
// message, a revocation among them. Never throws.
export function ed25519Verify(signature, message, publicKey) {
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

// --- ML-DSA-65 (FIPS 204) -----------------------------------------------------
//
// The post-quantum half of a hybrid key. Keys are written as RFC 9881 says:
// the public key as a SubjectPublicKeyInfo, the private key as PKCS #8 holding
// the 32-byte seed. Signing is pure ML-DSA (not the pre-hash variant), hedged
// with fresh randomness unless a caller asks for the deterministic variant,
// always with a context string that names what is being signed.

const ML_DSA_65_OID = "608648016503040312"; // 2.16.840.1.101.3.4.3.18
const ML_DSA_65_ALGORITHM = Uint8Array.from([0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12]);
export const ML_DSA_65_LENGTHS = Object.freeze({ publicKey: 1952, signature: 3309, seed: 32, secretKey: 4032 });

export function mlDsa65KeyFromSeed(seed) {
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  return { publicKey, secretKey, seed: Uint8Array.from(seed) };
}

export function mlDsa65GenerateSeed() {
  return randomBytes(ML_DSA_65_LENGTHS.seed);
}

// `options.deterministic` selects FIPS 204's deterministic variant, which the
// conformance vectors use so that they can be reproduced. Everything else
// signs hedged.
export function mlDsa65Sign(message, secretKey, context, options = {}) {
  return ml_dsa65.sign(message, secretKey, {
    context: utf8Bytes(context),
    ...(options.deterministic ? { extraEntropy: false } : {})
  });
}

// Whether an ML-DSA-65 public key can be relied on at all. A key whose t1
// (everything after the 32-byte seed rho) is zero makes A*z the whole
// verification equation: a signature with z = 0 and no hints then verifies
// for every message, made by anyone. Like an Ed25519 key of small order, it
// is refused wherever an ML-DSA-65 key is used (specification 4.5).
export function mlDsa65KeyUsable(publicKey) {
  if (publicKey.length !== ML_DSA_65_LENGTHS.publicKey) return false;
  for (let index = 32; index < publicKey.length; index += 1) if (publicKey[index] !== 0) return true;
  return false;
}

// Lengths are checked first; a signature or key of the wrong size, one that
// does not decode, or an unusable key simply does not verify. Never throws.
export function mlDsa65Verify(signature, message, publicKey, context) {
  if (signature.length !== ML_DSA_65_LENGTHS.signature || !mlDsa65KeyUsable(publicKey)) return false;
  try {
    return ml_dsa65.verify(signature, message, publicKey, { context: utf8Bytes(context) });
  } catch {
    return false;
  }
}

export function mlDsa65PublicKeyPem(publicKey) {
  const bitString = concatBytes(Uint8Array.from([0x03, 0x82, 0x07, 0xa1, 0x00]), publicKey);
  return pemEncode("PUBLIC KEY", concatBytes(Uint8Array.from([0x30, 0x82, 0x07, 0xb2]), ML_DSA_65_ALGORITHM, bitString));
}

// PKCS #8 with the seed only, the form RFC 9881 recommends.
export function mlDsa65PrivateKeyPem(seed) {
  const privateKey = concatBytes(Uint8Array.from([0x04, 0x22, 0x80, 0x20]), seed);
  return pemEncode(
    "PRIVATE KEY",
    concatBytes(Uint8Array.from([0x30, 0x34, 0x02, 0x01, 0x00]), ML_DSA_65_ALGORITHM, privateKey)
  );
}

// The raw public key in an ML-DSA-65 public key PEM.
export function mlDsa65PublicKeyFromPem(pem, field) {
  let info;
  try {
    const block = pemDecode(pem);
    if (!block || block.label !== "PUBLIC KEY") throw new Error("not a public key");
    info = parseSubjectPublicKeyInfo(block.der);
  } catch {
    throw new FiberOfferError(`${field} is not a valid public key`, "INVALID_PUBLIC_KEY");
  }
  if (info.oid !== ML_DSA_65_OID) throw new FiberOfferError(`${field} must be an ML-DSA-65 key`, "INVALID_KEY_TYPE");
  if (info.hasParameters || info.key.length !== ML_DSA_65_LENGTHS.publicKey) {
    throw new FiberOfferError(`${field} is not a valid public key`, "INVALID_PUBLIC_KEY");
  }
  return Uint8Array.from(info.key);
}

// An ML-DSA-65 private key from the content of a PKCS #8 private key octet
// string, in any of RFC 9881's three forms: the seed, the expanded key, or
// both (which must agree). Returns { publicKey, secretKey, seed? }.
function mlDsa65KeyFromPrivateKeyInfo(info) {
  if (info.hasParameters) throw new Error("parameters");
  const inner = readElement(info.privateKey, 0);
  if (inner.end !== info.privateKey.length) throw new Error("trailing bytes");
  if (inner.tag === 0x80) {
    if (inner.value.length !== ML_DSA_65_LENGTHS.seed) throw new Error("seed length");
    return mlDsa65KeyFromSeed(inner.value);
  }
  if (inner.tag === 0x04) {
    if (inner.value.length !== ML_DSA_65_LENGTHS.secretKey) throw new Error("expanded key length");
    const secretKey = Uint8Array.from(inner.value);
    const publicKey = ml_dsa65.getPublicKey(secretKey);
    // Without its seed, an expanded key is checked against itself: its tr
    // must be the hash of the public key it derives, and it must sign what
    // that key verifies. A damaged key would otherwise sign offers whose
    // proofs never verify.
    const tr = shake256(publicKey, { dkLen: 64 });
    if (!equalBytes(secretKey.subarray(64, 128), tr)) throw new Error("expanded key is inconsistent");
    const probe = utf8Bytes("fiber-offers key check");
    if (!ml_dsa65.verify(ml_dsa65.sign(probe, secretKey, { extraEntropy: false }), probe, publicKey)) {
      throw new Error("expanded key does not sign for its public key");
    }
    return { publicKey, secretKey };
  }
  if (inner.tag === 0x30) {
    const [seed, expanded, ...rest] = readItems(inner.value);
    if (rest.length > 0 || seed?.tag !== 0x04 || expanded?.tag !== 0x04) throw new Error("both form");
    if (seed.value.length !== ML_DSA_65_LENGTHS.seed) throw new Error("seed length");
    const key = mlDsa65KeyFromSeed(seed.value);
    if (!equalBytes(key.secretKey, expanded.value)) throw new Error("seed and expanded key disagree");
    return key;
  }
  throw new Error("unknown private key form");
}

// --- Offer key bundles ------------------------------------------------------
//
// An offer key is an Ed25519 key, optionally paired with an ML-DSA-65 key.
// Its private half is written as one PEM block per key, one after the other;
// a single Ed25519 block is the classical key, exactly as before.

export function pemDecodeAll(text) {
  if (typeof text !== "string") return undefined;
  const blocks = [];
  const pattern = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;
  let rest = text;
  for (const match of text.matchAll(pattern)) {
    const block = pemDecode(match[0]);
    if (!block) return undefined;
    blocks.push(block);
    rest = rest.replace(match[0], "");
  }
  return blocks.length > 0 && rest.trim() === "" ? blocks : undefined;
}

// { ed25519Seed, mlDsa65?: { publicKey, secretKey, seed? } } from a private
// key PEM: one Ed25519 PKCS #8 block, and at most one ML-DSA-65 block. Throws
// INVALID_PRIVATE_KEY for text that is not that, INVALID_KEY_TYPE for a key of
// another algorithm.
export function offerPrivateKeysFromPem(pem, field) {
  const blocks = pemDecodeAll(pem);
  if (!blocks) throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
  let ed25519Seed;
  let mlDsa65;
  for (const block of blocks) {
    if (OTHER_KEY_LABELS.has(block.label)) {
      throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
    }
    let info;
    try {
      if (block.label !== "PRIVATE KEY") throw new Error("not a private key");
      info = parsePrivateKeyInfo(block.der);
    } catch {
      throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
    }
    if (info.oid === ML_DSA_65_OID && blocks.length > 1) {
      if (mlDsa65) throw new FiberOfferError(`${field} holds two ML-DSA-65 keys`, "INVALID_PRIVATE_KEY");
      try {
        mlDsa65 = mlDsa65KeyFromPrivateKeyInfo(info);
        // A version 2 key carries its public key too, which must be the one
        // the private key gives.
        if (info.publicKey && !equalBytes(info.publicKey, mlDsa65.publicKey)) throw new Error("public key mismatch");
      } catch {
        throw new FiberOfferError(`${field} is not a valid private key`, "INVALID_PRIVATE_KEY");
      }
      if (!mlDsa65KeyUsable(mlDsa65.publicKey)) {
        throw new FiberOfferError(`${field} holds an ML-DSA-65 key that cannot be used`, "INVALID_PRIVATE_KEY");
      }
    } else if (info.oid === ED25519_OID) {
      if (ed25519Seed) throw new FiberOfferError(`${field} holds two Ed25519 keys`, "INVALID_PRIVATE_KEY");
      ed25519Seed = ed25519SeedFromPem(pemEncode(block.label, block.der), field);
    } else {
      throw new FiberOfferError(`${field} must be an Ed25519 key`, "INVALID_KEY_TYPE");
    }
  }
  if (!ed25519Seed) throw new FiberOfferError(`${field} must include an Ed25519 key`, "INVALID_KEY_TYPE");
  return { ed25519Seed, ...(mlDsa65 ? { mlDsa65 } : {}) };
}

