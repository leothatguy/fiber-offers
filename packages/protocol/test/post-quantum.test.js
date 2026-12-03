// Hybrid offer keys: Ed25519 and ML-DSA-65 (specification 2.9, 4.5, 11.1, 12).
//
// Most tests take the side of an attacker who has broken Ed25519 alone (here:
// who holds the Ed25519 half of the key) and check that a hybrid offer, its
// revocation and a hybrid subscription still refuse them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  base64UrlDecode,
  base64UrlEncode,
  buildUnsignedOffer,
  canonicalStringify,
  createOfferProof,
  createOfferRevocation,
  createSignedOffer,
  generateOfferKeyPair,
  PQ_ALGORITHM,
  pqKeyCommitment,
  signOffer,
  signRecurrenceRequest,
  subscriptionId,
  verifyOffer,
  verifyOfferRevocation,
  verifyRecurrenceRequest
} from "../src/index.js";
import { offerPrivateKeysFromPem, pemDecodeAll, pemEncode } from "../src/crypto.js";

const NODE_ID = `02${"ab".repeat(32)}`;
const CKB = { asset_type: "ckb", symbol: "CKB" };

function input(keys, overrides = {}) {
  return {
    node_id: NODE_ID,
    public_key: keys.publicKeyPem,
    resolver_url: "https://resolver.example",
    description: "Coffee checkout",
    amount_min: "1000",
    amount_max: "5000",
    assets: [CKB],
    ...overrides
  };
}

function hybridOffer(overrides = {}) {
  const keys = generateOfferKeyPair({ postQuantum: true });
  const offer = createSignedOffer(input(keys, overrides), keys.privateKeyPem);
  return { keys, offer, proof: createOfferProof(offer, keys.privateKeyPem) };
}

// The Ed25519 half of a hybrid key, as PEM: what an attacker who broke
// Ed25519 would hold.
function ed25519Half(keys) {
  return pemDecodeAll(keys.privateKeyPem)
    .filter((block) => block.der.length === 48)
    .map((block) => pemEncode(block.label, block.der))
    .join("");
}

function ed25519Seed(keys) {
  return offerPrivateKeysFromPem(keys.privateKeyPem, "key").ed25519Seed;
}

const codeOf = (run) => {
  try {
    const result = run();
    return result?.ok === false ? result.code : "ok";
  } catch (error) {
    return error.code ?? error.message;
  }
};

test("a hybrid key signs an offer that commits to its ML-DSA-65 key and verifies only with its proof", () => {
  const { keys, offer, proof } = hybridOffer();
  assert.equal(PQ_ALGORITHM, "ML-DSA-65");
  assert.match(keys.privateKeyPem, /^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----\n-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----\n$/);
  assert.equal(base64UrlDecode(keys.pqPublicKey).length, 1952);

  const expectedHash = base64UrlEncode(createHash("sha256").update(base64UrlDecode(keys.pqPublicKey)).digest());
  assert.deepEqual(offer.extensions.pq_key, { alg: "ML-DSA-65", hash: expectedHash });
  assert.deepEqual(pqKeyCommitment(keys.pqPublicKey), offer.extensions.pq_key);

  assert.deepEqual(Object.keys(proof).sort(), ["alg", "public_key", "signature"]);
  assert.equal(proof.public_key, keys.pqPublicKey);
  assert.equal(base64UrlDecode(proof.signature).length, 3309);
  // The signature covers what the Ed25519 signature covers, under the context
  // that names an offer.
  const { signature: _signature, ...signed } = offer;
  const message = new TextEncoder().encode(canonicalStringify(signed));
  assert.equal(ml_dsa65.verify(base64UrlDecode(proof.signature), message, base64UrlDecode(proof.public_key), { context: new TextEncoder().encode("fiberoffer-v1") }), true);

  assert.deepEqual(verifyOffer(offer, { pqProof: proof }), { ok: true, post_quantum: true });
  // Without its proof a hybrid offer is not verified, so it cannot pass as classical.
  assert.equal(codeOf(() => verifyOffer(offer)), "PQ_PROOF_REQUIRED");
  assert.equal(codeOf(() => verifyOffer(offer, { pqProof: null })), "PQ_PROOF_REQUIRED");
});

test("classical offers verify as before, unless post-quantum offers are required", () => {
  const keys = generateOfferKeyPair();
  assert.equal(keys.pqPublicKey, undefined);
  const offer = createSignedOffer(input(keys), keys.privateKeyPem);
  assert.equal(offer.extensions, undefined);
  assert.deepEqual(verifyOffer(offer), { ok: true });
  assert.equal(codeOf(() => verifyOffer(offer, { requirePostQuantum: true })), "PQ_KEY_REQUIRED");
  assert.equal(codeOf(() => createOfferProof(offer, keys.privateKeyPem)), "PQ_KEY_REQUIRED");
  // A hybrid key can still make a classical offer when asked to.
  const hybrid = generateOfferKeyPair({ postQuantum: true });
  const classical = createSignedOffer(input(hybrid), hybrid.privateKeyPem, { postQuantum: false });
  assert.equal(classical.extensions, undefined);
  assert.deepEqual(verifyOffer(classical), { ok: true });
});

test("a proof that is not the offer's own is refused, each for its reason", () => {
  const { keys, offer, proof } = hybridOffer();
  const other = hybridOffer({ description: "Another offer" });

  assert.equal(codeOf(() => verifyOffer(offer, { pqProof: other.proof })), "PQ_KEY_MISMATCH");
  // The right key, but the signature of another offer.
  const sameKeyOther = createSignedOffer(input(keys, { description: "Tea checkout" }), keys.privateKeyPem);
  const sameKeyProof = createOfferProof(sameKeyOther, keys.privateKeyPem);
  assert.equal(codeOf(() => verifyOffer(offer, { pqProof: sameKeyProof })), "INVALID_PQ_SIGNATURE");
  // The right message under another context string.
  const secret = offerPrivateKeysFromPem(keys.privateKeyPem, "key").mlDsa65.secretKey;
  const { signature: _signature, ...signed } = offer;
  const noContext = ml_dsa65.sign(new TextEncoder().encode(canonicalStringify(signed)), secret);
  assert.equal(codeOf(() => verifyOffer(offer, { pqProof: { ...proof, signature: base64UrlEncode(noContext) } })), "INVALID_PQ_SIGNATURE");
  // One changed byte.
  const bytes = base64UrlDecode(proof.signature);
  bytes[100] ^= 1;
  assert.equal(codeOf(() => verifyOffer(offer, { pqProof: { ...proof, signature: base64UrlEncode(bytes) } })), "INVALID_PQ_SIGNATURE");

  const malformed = {
    "an extra member": { ...proof, note: "unsigned" },
    "a missing member": { alg: proof.alg, public_key: proof.public_key },
    "another algorithm": { ...proof, alg: "ML-DSA-44" },
    "a padded signature": { ...proof, signature: `${proof.signature}=` },
    "a truncated key": { ...proof, public_key: proof.public_key.slice(0, -4) },
    "a list": [proof]
  };
  for (const [label, candidate] of Object.entries(malformed)) {
    assert.equal(codeOf(() => verifyOffer(offer, { pqProof: candidate })), "INVALID_PQ_PROOF", label);
  }
});

test("a proof is made only with the key the offer names, hedged unless asked otherwise", () => {
  const { keys, offer } = hybridOffer();
  const stranger = generateOfferKeyPair({ postQuantum: true });
  assert.equal(codeOf(() => createOfferProof(offer, stranger.privateKeyPem)), "PQ_KEY_MISMATCH");
  assert.equal(codeOf(() => createOfferProof(offer, ed25519Half(keys))), "PQ_KEY_REQUIRED");
  const hedged = [createOfferProof(offer, keys.privateKeyPem), createOfferProof(offer, keys.privateKeyPem)];
  assert.notEqual(hedged[0].signature, hedged[1].signature);
  for (const proof of hedged) assert.equal(verifyOffer(offer, { pqProof: proof }).ok, true);
  const deterministic = [0, 1].map(() => createOfferProof(offer, keys.privateKeyPem, { deterministic: true }).signature);
  assert.equal(deterministic[0], deterministic[1]);
  // An explicit pq_key that is not the signing key's is refused.
  assert.equal(
    codeOf(() => createSignedOffer(input(keys, { extensions: { pq_key: pqKeyCommitment(stranger.pqPublicKey) } }), keys.privateKeyPem)),
    "PQ_KEY_MISMATCH"
  );
});

test("extensions.pq_key has one form", () => {
  const keys = generateOfferKeyPair();
  const hash = pqKeyCommitment(generateOfferKeyPair({ postQuantum: true }).pqPublicKey).hash;
  const reasonOf = (pqKey) => {
    try {
      buildUnsignedOffer(input(keys, { extensions: { pq_key: pqKey } }));
      return "ok";
    } catch (error) {
      return `${error.code}:${error.details?.reason}`;
    }
  };
  assert.equal(reasonOf({ alg: "ML-DSA-65", hash }), "ok");
  assert.equal(reasonOf("ML-DSA-65"), "INVALID_PQ_KEY:not_an_object");
  assert.equal(reasonOf({ alg: "ML-DSA-65" }), "INVALID_PQ_KEY:members");
  assert.equal(reasonOf({ alg: "ML-DSA-65", hash, key: "x" }), "INVALID_PQ_KEY:members");
  assert.equal(reasonOf({ alg: "ML-DSA-87", hash }), "INVALID_PQ_KEY:algorithm");
  assert.equal(reasonOf({ alg: "ML-DSA-65", hash: `${hash}=` }), "INVALID_PQ_KEY:hash");
  assert.equal(reasonOf({ alg: "ML-DSA-65", hash: hash.slice(0, 42) }), "INVALID_PQ_KEY:hash");
  // The last character carries two unused bits, which must be zero.
  const last = hash.at(-1);
  const respelled = `${hash.slice(0, 42)}${"AEIMQUYcgkosw048".includes(last) ? String.fromCharCode(last.charCodeAt(0) + 1) : "A"}`;
  assert.equal(reasonOf({ alg: "ML-DSA-65", hash: respelled }), "INVALID_PQ_KEY:hash");
});

test("whoever holds only the Ed25519 half cannot revoke a hybrid offer", () => {
  const { keys, offer } = hybridOffer();
  const now = 2_000_000_000;
  const revocation = createOfferRevocation(offer, keys.privateKeyPem, { revoked_at: now, reason: "rotated" });
  assert.deepEqual(Object.keys(revocation.pq_signature).sort(), ["alg", "public_key", "value"]);
  assert.deepEqual(verifyOfferRevocation(offer, revocation, { now }), { ok: true, post_quantum: true });

  // A resolver written before section 2.9 checks the Ed25519 signature over
  // everything but itself, pq_signature included, and accepts the revocation.
  const { signature, ...rest } = revocation;
  const oldPayload = new TextEncoder().encode(canonicalStringify(rest));
  const ed25519Public = ed25519.getPublicKey(ed25519Seed(keys));
  assert.equal(ed25519.verify(base64UrlDecode(signature.value), oldPayload, ed25519Public), true);

  // The Ed25519 half alone cannot make one.
  assert.equal(codeOf(() => createOfferRevocation(offer, ed25519Half(keys), { revoked_at: now })), "PQ_KEY_REQUIRED");
  // Signed by hand with the Ed25519 half: no post-quantum signature...
  const sign = (body) => ({ ...body, signature: { scheme: "ed25519", value: base64UrlEncode(ed25519.sign(new TextEncoder().encode(canonicalStringify(body)), ed25519Seed(keys))) } });
  const { pq_signature: pqSignature, ...classical } = rest;
  assert.equal(codeOf(() => verifyOfferRevocation(offer, sign(classical), { now })), "PQ_SIGNATURE_REQUIRED");
  // ...one by another ML-DSA-65 key...
  const strangerKey = generateOfferKeyPair({ postQuantum: true }).pqPublicKey;
  assert.equal(codeOf(() => verifyOfferRevocation(offer, sign({ ...classical, pq_signature: { ...pqSignature, public_key: strangerKey } }), { now })), "PQ_KEY_MISMATCH");
  // ...one copied from this revocation onto other terms...
  assert.equal(codeOf(() => verifyOfferRevocation(offer, sign({ ...classical, reason: "forged", pq_signature: pqSignature }), { now })), "INVALID_PQ_SIGNATURE");
  // ...or a malformed one.
  assert.equal(codeOf(() => verifyOfferRevocation(offer, sign({ ...classical, pq_signature: { ...pqSignature, note: "x" } }), { now })), "INVALID_PQ_SIGNATURE");
  // Removing the post-quantum signature from a genuine revocation breaks the
  // Ed25519 signature, which covered it.
  const { pq_signature: _removed, ...stripped } = revocation;
  assert.equal(codeOf(() => verifyOfferRevocation(offer, stripped, { now })), "INVALID_REVOCATION_SIGNATURE");

  // A classical offer's revocation is unchanged.
  const plain = generateOfferKeyPair();
  const plainOffer = createSignedOffer(input(plain), plain.privateKeyPem);
  const plainRevocation = createOfferRevocation(plainOffer, plain.privateKeyPem, { revoked_at: now });
  assert.equal(plainRevocation.pq_signature, undefined);
  assert.deepEqual(verifyOfferRevocation(plainOffer, plainRevocation, { now }), { ok: true });
});

test("a hybrid subscription acts only with both of its keys", () => {
  const merchant = generateOfferKeyPair({ postQuantum: true });
  const offer = createSignedOffer(input(merchant, { recurrence: { interval: "monthly", amount: "2000", cap_cycles: 12 } }), merchant.privateKeyPem);
  const subscriber = generateOfferKeyPair({ postQuantum: true });
  const cycle = signRecurrenceRequest(offer, { amount: "2000", asset: CKB, recurrence_cycle: 1 }, subscriber.privateKeyPem);

  assert.equal(cycle.subscriber_pq_public_key, subscriber.pqPublicKey);
  assert.equal(base64UrlDecode(cycle.subscriber_pq_signature).length, 3309);
  assert.equal(cycle.approval_id, subscriptionId(subscriber.publicKeyPem, subscriber.pqPublicKey));
  assert.notEqual(cycle.approval_id, subscriptionId(subscriber.publicKeyPem));
  assert.deepEqual(verifyRecurrenceRequest(offer, cycle), { ok: true, post_quantum: true });

  const { subscriber_pq_public_key: pqKey, subscriber_pq_signature: pqSignature, ...classicalHalf } = cycle;
  // The Ed25519 half alone cannot act for the hybrid subscription.
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, classicalHalf)), "SUBSCRIPTION_KEY_MISMATCH");
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, { ...classicalHalf, subscriber_pq_public_key: pqKey })), "SUBSCRIPTION_PROOF_REQUIRED");
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, { ...classicalHalf, subscriber_pq_signature: pqSignature })), "SUBSCRIPTION_PROOF_REQUIRED");
  // Another ML-DSA-65 key changes the identifier.
  const other = generateOfferKeyPair({ postQuantum: true });
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, { ...cycle, subscriber_pq_public_key: other.pqPublicKey })), "SUBSCRIPTION_KEY_MISMATCH");
  // A post-quantum signature over other terms.
  const second = signRecurrenceRequest(offer, { amount: "2000", asset: CKB, recurrence_cycle: 2 }, subscriber.privateKeyPem);
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, { ...cycle, subscriber_pq_signature: second.subscriber_pq_signature })), "INVALID_SUBSCRIPTION_SIGNATURE");
  assert.equal(codeOf(() => verifyRecurrenceRequest(offer, { ...cycle, subscriber_pq_public_key: "not a key" })), "INVALID_PUBLIC_KEY");

  // Classical subscriptions work on hybrid offers too.
  const classicalSubscriber = generateOfferKeyPair();
  const classicalCycle = signRecurrenceRequest(offer, { amount: "2000", asset: CKB, recurrence_cycle: 1 }, classicalSubscriber.privateKeyPem);
  assert.equal(classicalCycle.subscriber_pq_public_key, undefined);
  assert.deepEqual(verifyRecurrenceRequest(offer, classicalCycle), { ok: true });
});

test("a hybrid private key is two PEM blocks, and every other arrangement is refused", () => {
  const hybrid = generateOfferKeyPair({ postQuantum: true });
  const [edBlock, mlBlock] = pemDecodeAll(hybrid.privateKeyPem);
  const ed = pemEncode(edBlock.label, edBlock.der);
  const ml = pemEncode(mlBlock.label, mlBlock.der);
  const parsed = offerPrivateKeysFromPem(hybrid.privateKeyPem, "key");
  assert.equal(base64UrlEncode(parsed.mlDsa65.publicKey), hybrid.pqPublicKey);
  // Either order.
  assert.equal(base64UrlEncode(offerPrivateKeysFromPem(ml + ed, "key").mlDsa65.publicKey), hybrid.pqPublicKey);

  const otherEd = pemDecodeAll(generateOfferKeyPair().privateKeyPem)[0];
  const cases = {
    "two Ed25519 keys": [ed + pemEncode(otherEd.label, otherEd.der), "INVALID_PRIVATE_KEY"],
    "an ML-DSA-65 key alone": [ml, "INVALID_KEY_TYPE"],
    "two ML-DSA-65 keys": [ed + ml + ml, "INVALID_PRIVATE_KEY"],
    "text between the blocks": [`${ed}garbage\n${ml}`, "INVALID_PRIVATE_KEY"]
  };
  for (const [label, [pem, code]] of Object.entries(cases)) {
    assert.equal(codeOf(() => offerPrivateKeysFromPem(pem, "key")), code, label);
  }

  // RFC 9881's other two private key forms: the expanded key, and both.
  const seed = mlBlock.der.subarray(mlBlock.der.length - 32);
  const { secretKey } = ml_dsa65.keygen(seed);
  const prefix = Uint8Array.from([0x02, 0x01, 0x00, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x12]);
  const der = (inner) => {
    const octet = Uint8Array.from([0x04, 0x82, inner.length >> 8, inner.length & 255, ...inner]);
    const content = Uint8Array.from([...prefix, ...octet]);
    return Uint8Array.from([0x30, 0x82, content.length >> 8, content.length & 255, ...content]);
  };
  const expanded = Uint8Array.from([0x04, 0x82, 0x0f, 0xc0, ...secretKey]);
  const bothContent = Uint8Array.from([0x04, 0x20, ...seed, ...expanded]);
  const both = Uint8Array.from([0x30, 0x82, bothContent.length >> 8, bothContent.length & 255, ...bothContent]);
  for (const [label, inner] of Object.entries({ "expanded key": expanded, both })) {
    const key = offerPrivateKeysFromPem(ed + pemEncode("PRIVATE KEY", der(inner)), "key");
    assert.equal(base64UrlEncode(key.mlDsa65.publicKey), hybrid.pqPublicKey, label);
  }
  const disagreeing = Uint8Array.from(both);
  disagreeing[disagreeing.length - 1] ^= 1;
  assert.equal(codeOf(() => offerPrivateKeysFromPem(ed + pemEncode("PRIVATE KEY", der(disagreeing)), "key")), "INVALID_PRIVATE_KEY");

  // Signing with a hybrid key keeps the classical functions working: an
  // existing unsigned offer is signed by its Ed25519 half.
  const unsigned = buildUnsignedOffer(input(hybrid));
  assert.deepEqual(verifyOffer(signOffer(unsigned, hybrid.privateKeyPem)), { ok: true });
});
