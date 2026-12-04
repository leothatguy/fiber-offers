// Checks this implementation against the published conformance vectors in
// docs/test-vectors/v1.json. The file is the reference: these tests read it and
// never regenerate it.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  base64UrlDecode,
  base64UrlEncode,
  canonicalStringify,
  ckbScriptHash,
  createOfferProof,
  createOfferRevocation,
  createSignedOffer,
  decodeOffer,
  encodeOffer,
  OFFER_LIMITS,
  signRecurrenceRequest,
  subscriptionId,
  validateResolutionRequest,
  verifyOffer,
  verifyOfferRevocation,
  verifyRecurrenceRequest
} from "../src/index.js";

const vectors = JSON.parse(await readFile(new URL("../../../docs/test-vectors/v1.json", import.meta.url), "utf8"));
// The offer key as a hybrid key: its Ed25519 block, then its ML-DSA-65 block.
const hybridOfferKey = vectors.keys.offer.private_key_pem + vectors.pq_keys.offer.private_key_pem;
const sha256 = (text) => `0x${createHash("sha256").update(text).digest("hex")}`;

// What an implementation reports for an offer: "valid", or the code it refused with.
function outcome(run) {
  try {
    const result = run();
    return result?.ok === false ? result.code : "valid";
  } catch (error) {
    return error.code ?? `threw ${error.message}`;
  }
}

test("the vector file is for this format and these limits", () => {
  assert.equal(vectors.format, "fiberoffer-v1");
  assert.deepEqual(vectors.limits, { ...OFFER_LIMITS });
  for (const key of Object.values(vectors.keys)) {
    assert.equal(createHash("sha256").update(key.seed_label).digest("hex"), key.seed_hex);
    const der = createPublicKey(key.public_key_pem).export({ type: "spki", format: "der" });
    assert.equal(der.subarray(-32).toString("hex"), key.public_key_hex);
    assert.equal(createPublicKey(key.private_key_pem).export({ type: "spki", format: "pem" }).trim(), key.public_key_pem);
  }
  assert.equal(subscriptionId(vectors.keys.subscriber.public_key_pem), vectors.keys.subscriber.subscription_id);
});

test("canonical JSON matches every vector", () => {
  for (const vector of vectors.canonical_json) {
    assert.equal(canonicalStringify(JSON.parse(vector.input_json)), vector.canonical, vector.name);
    // Canonical text is its own canonical form.
    assert.equal(canonicalStringify(JSON.parse(vector.canonical)), vector.canonical, vector.name);
  }
});

test("type script hashes match every vector", () => {
  for (const vector of vectors.type_script_hashes) {
    assert.equal(ckbScriptHash(vector.script), vector.type_script_hash, vector.name);
  }
});

test("every valid offer reproduces its ID, signature and encoding", () => {
  const publicKey = createPublicKey(vectors.keys.offer.public_key_pem);
  for (const vector of vectors.valid_offers) {
    const { offer } = vector;
    const { signature, ...withId } = offer;
    const { offer_id: _id, ...content } = withId;

    assert.equal(canonicalStringify(content), vector.id_preimage, vector.name);
    assert.equal(sha256(vector.id_preimage), vector.offer_id, vector.name);
    assert.equal(offer.offer_id, vector.offer_id, vector.name);
    assert.equal(canonicalStringify(withId), vector.signing_payload, vector.name);
    assert.equal(signature.value, vector.signature, vector.name);
    assert.ok(cryptoVerify(null, Buffer.from(vector.signing_payload), publicKey, base64UrlDecode(vector.signature)), vector.name);
    assert.equal(canonicalStringify(offer), vector.canonical_json, vector.name);

    assert.equal(outcome(() => verifyOffer(offer, { pqProof: vector.pq_proof })), "valid", vector.name);
    assert.equal(encodeOffer(offer), vector.encoded, vector.name);
    assert.equal(vector.encoded_uppercase, vector.encoded.toUpperCase(), vector.name);
    assert.deepEqual(decodeOffer(vector.encoded), offer, vector.name);
    assert.deepEqual(decodeOffer(vector.encoded_uppercase), offer, vector.name);

    // Ed25519 is deterministic: signing the same content again with the
    // published key gives the same offer.
    assert.deepEqual(createSignedOffer(content, vectors.keys.offer.private_key_pem, { now: vectors.now }), offer, vector.name);

    if (vector.pq_proof) {
      // A hybrid offer: its proof is reproduced by the deterministic variant,
      // and is an ML-DSA-65 signature of the signing payload under its context.
      assert.equal(vector.pq_signing_context, "fiberoffer-v1", vector.name);
      assert.equal(offer.extensions.pq_key.hash, vectors.pq_keys.offer.pq_key.hash, vector.name);
      assert.deepEqual(createOfferProof(offer, hybridOfferKey, { deterministic: true }), vector.pq_proof, vector.name);
      assert.ok(
        ml_dsa65.verify(base64UrlDecode(vector.pq_proof.signature), Buffer.from(vector.signing_payload), base64UrlDecode(vector.pq_proof.public_key), {
          context: Buffer.from(vector.pq_signing_context)
        }),
        vector.name
      );
      // Without its proof it does not verify.
      assert.equal(outcome(() => verifyOffer(offer)), "PQ_PROOF_REQUIRED", vector.name);
    }
  }
});

test("the ML-DSA-65 keys come from their published seeds", () => {
  for (const key of Object.values(vectors.pq_keys)) {
    const seed = createHash("sha256").update(key.seed_label).digest();
    assert.equal(seed.toString("hex"), key.seed_hex, key.seed_label);
    assert.equal(base64UrlEncode(ml_dsa65.keygen(seed).publicKey), key.public_key, key.seed_label);
    assert.deepEqual(key.pq_key, { alg: "ML-DSA-65", hash: base64UrlEncode(createHash("sha256").update(base64UrlDecode(key.public_key)).digest()) });
  }
  assert.equal(
    subscriptionId(vectors.keys.subscriber.public_key_pem, vectors.pq_keys.subscriber.public_key),
    vectors.pq_keys.subscriber.hybrid_subscription_id
  );
});

test("every post-quantum proof is accepted or refused, for the stated reason", () => {
  const offers = Object.fromEntries(vectors.valid_offers.map((vector) => [vector.offer_id, vector.offer]));
  assert.ok(vectors.pq_proofs.length > 0);
  for (const vector of vectors.pq_proofs) {
    const result = verifyOffer(vector.offer ?? offers[vector.offer_id], { pqProof: vector.pq_proof });
    assert.equal(result.ok, vector.valid, vector.name);
    if (!vector.valid) assert.equal(result.code, vector.error, vector.name);
  }
});

test("loosely written input normalizes to the same offer", () => {
  for (const vector of vectors.normalization) {
    const input = Object.fromEntries(Object.entries(vector.input).filter(([, value]) => value !== null));
    const offer = createSignedOffer(input, vectors.keys.offer.private_key_pem, { now: vectors.now });
    assert.equal(offer.offer_id, vector.offer_id, vector.name);
  }
});

test("every invalid offer is refused, for the stated reason", () => {
  for (const vector of vectors.invalid_offers) {
    const offer = vector.offer_json ? JSON.parse(vector.offer_json) : vector.offer;
    assert.equal(outcome(() => verifyOffer(offer)), vector.error, vector.name);
    // An invalid offer cannot be encoded either.
    assert.notEqual(outcome(() => (encodeOffer(offer), verifyOffer(offer))), "valid", vector.name);
  }
});

test("every invalid encoding is refused, for the stated reason", () => {
  for (const vector of vectors.invalid_encoded_offers) {
    let decoded;
    let failure;
    try {
      decoded = decodeOffer(vector.encoded);
    } catch (error) {
      failure = error;
    }
    assert.equal(Boolean(decoded), vector.decodes, vector.name);
    if (decoded) {
      assert.equal(outcome(() => verifyOffer(decoded)), vector.error, vector.name);
    } else {
      assert.equal(failure.code, vector.error, vector.name);
      assert.equal(failure.details?.reason, vector.reason, vector.name);
    }
  }
});

test("requests against an offer match every vector", () => {
  for (const vector of vectors.resolution_requests) {
    if (vector.error) {
      assert.equal(outcome(() => validateResolutionRequest(vector.offer, vector.request, { now: vector.now })), vector.error, vector.name);
    } else {
      assert.deepEqual(validateResolutionRequest(vector.offer, vector.request, { now: vector.now }), vector.result, vector.name);
    }
  }
});

test("revocations match every vector", () => {
  const offers = Object.fromEntries(vectors.valid_offers.map((vector) => [vector.offer_id, vector.offer]));
  for (const vector of vectors.revocations) {
    const result = verifyOfferRevocation(offers[vector.offer_id], vector.revocation, { now: vector.now });
    assert.equal(result.ok, vector.valid, vector.name);
    if (!vector.valid) assert.equal(result.code, vector.error, vector.name);
  }
  // The hybrid revocation is reproduced by the deterministic variant.
  const hybrid = vectors.revocations.find((vector) => vector.revocation.pq_signature && vector.valid);
  const { revoked_at, reason } = hybrid.revocation;
  assert.deepEqual(createOfferRevocation(offers[hybrid.offer_id], hybridOfferKey, { revoked_at, reason, deterministic: true }), hybrid.revocation);

  const { revocation, signing_payload: payload } = vectors.revocation_signing_payload;
  const { signature, ...signed } = revocation;
  assert.equal(canonicalStringify(signed), payload);
  assert.ok(cryptoVerify(null, Buffer.from(payload), createPublicKey(vectors.keys.offer.public_key_pem), base64UrlDecode(signature.value)));
});

test("recurring cycle requests match every vector", () => {
  const offer = vectors.valid_offers.find((vector) => vector.offer_id === vectors.recurrence_requests[0].offer_id).offer;
  const subscriber = createPublicKey(vectors.keys.subscriber.public_key_pem);
  for (const vector of vectors.recurrence_requests) {
    const result = verifyRecurrenceRequest(offer, vector.request);
    assert.equal(result.ok, vector.valid, vector.name);
    if (!vector.valid) {
      assert.equal(result.code, vector.error, vector.name);
      continue;
    }
    const hybrid = vector.request.subscriber_pq_public_key !== undefined;
    assert.equal(
      vector.request.approval_id,
      hybrid ? vectors.pq_keys.subscriber.hybrid_subscription_id : vectors.keys.subscriber.subscription_id,
      vector.name
    );
    assert.ok(
      cryptoVerify(null, Buffer.from(vector.signing_payload), subscriber, base64UrlDecode(vector.request.subscriber_signature)),
      vector.name
    );
    // Signing the same cycle again with the published key gives the same proof.
    const { amount, recurrence_cycle, scheduled_for } = vector.request;
    const again = signRecurrenceRequest(
      offer,
      { amount, recurrence_cycle, ...(scheduled_for ? { scheduled_for } : {}) },
      hybrid ? vectors.keys.subscriber.private_key_pem + vectors.pq_keys.subscriber.private_key_pem : vectors.keys.subscriber.private_key_pem,
      { deterministic: true }
    );
    assert.equal(again.subscriber_signature, vector.request.subscriber_signature, vector.name);
    assert.equal(again.subscriber_pq_signature, vector.request.subscriber_pq_signature, vector.name);
  }
});
