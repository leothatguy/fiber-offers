// Hybrid offers at the resolver (specification 2.9, 4.5, 7.1, 11.1, 12): a
// hybrid offer is registered only with its valid post-quantum proof, the proof
// is kept and served with the offer, a revocation needs both keys, and a
// hybrid subscription is accepted and paid. The SDK on the other side checks
// all of it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalStringify,
  createOfferProof,
  createOfferRevocation,
  createSignedOffer,
  encodeOffer,
  generateOfferKeyPair,
  verifyOffer
} from "../../../packages/protocol/src/index.js";
import { ed25519Sign, offerPrivateKeysFromPem, pemDecodeAll } from "../../../packages/protocol/src/crypto.js";
import {
  createOffer,
  FiberOffersClient,
  FiberPaymentFlowClient,
  FiberRecurringPaymentScheduler,
  InMemoryRecurringApprovalStore
} from "../../../packages/sdk/src/index.js";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";
import { createServer, InMemoryOfferStore, JsonOfferStore } from "../src/server.js";
import { eachBackend as each, registerOffer as registerClassical } from "./helpers/store-backends.js";

const API_KEY = "post-quantum-test-key";
const CKB = { asset_type: "ckb", symbol: "CKB" };

async function withResolver(callback, options = {}) {
  const server = createServer({
    store: options.store ?? new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    apiKey: API_KEY,
    demoMode: false,
    topologyClient: false,
    workers: false,
    rateLimitMax: 0,
    logger: { error() {}, info() {}, warn() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await callback(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function hybridOffer(baseUrl, terms = {}) {
  const keys = generateOfferKeyPair({ postQuantum: true });
  const offer = createSignedOffer(
    {
      node_id: `02${"d".repeat(64)}`,
      public_key: keys.publicKeyPem,
      resolver_url: baseUrl,
      description: "Hybrid checkout",
      network: "testnet",
      assets: [CKB],
      amount_min: "1000",
      amount_max: "5000",
      ...terms
    },
    keys.privateKeyPem
  );
  return { keys, offer, proof: createOfferProof(offer, keys.privateKeyPem) };
}

async function call(url, method, body, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const register = (baseUrl, body) => call(`${baseUrl}/offers`, "POST", body, { "x-api-key": API_KEY });

const RECURRING = { amount_min: "2000", amount_max: "2000", recurrence: { interval: "monthly", amount: "2000", cap_cycles: 3 } };

// A resolver client whose answers pass through `change(body)` first.
function changedAnswers(baseUrl, change, options = {}) {
  return new FiberOffersClient({
    resolverUrl: baseUrl,
    ...options,
    fetchImpl: async (url, init) => {
      const response = await fetch(url, init);
      const body = await response.json();
      change(body);
      return new Response(JSON.stringify(body), { status: response.status, headers: { "content-type": "application/json" } });
    }
  });
}

// The address of a resolver that is down: a port nothing listens on.
async function downResolverUrl() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}`;
}

function classicalOffer(baseUrl, terms = {}) {
  const keys = generateOfferKeyPair();
  return createSignedOffer(
    {
      node_id: `02${"d".repeat(64)}`,
      public_key: keys.publicKeyPem,
      resolver_url: baseUrl,
      description: "Classical checkout",
      network: "testnet",
      assets: [CKB],
      amount_min: "1000",
      amount_max: "5000",
      ...terms
    },
    keys.privateKeyPem
  );
}

test("a hybrid offer is registered only with its valid post-quantum proof, and served with it", async () => {
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl);
    const other = hybridOffer(baseUrl, { description: "Another" });
    const encoded_offer = encodeOffer(offer);

    const without = await register(baseUrl, { encoded_offer });
    assert.equal(without.status, 400);
    assert.equal(without.body.error.code, "PQ_PROOF_REQUIRED");
    const foreign = await register(baseUrl, { encoded_offer, pq_proof: other.proof });
    assert.equal(foreign.body.error.code, "PQ_KEY_MISMATCH");
    const malformed = await register(baseUrl, { encoded_offer, pq_proof: { ...proof, alg: "ML-DSA-44" } });
    assert.equal(malformed.body.error.code, "INVALID_PQ_PROOF");
    // Nothing was stored by the refused attempts.
    assert.equal((await call(`${baseUrl}/offers/${offer.offer_id}`, "GET")).status, 404);

    const registered = await register(baseUrl, { encoded_offer, pq_proof: proof });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    assert.deepEqual(registered.body.pq_proof, proof);
    assert.equal(registered.body.valid, true);

    const fetched = await call(`${baseUrl}/offers/${offer.offer_id}`, "GET");
    assert.deepEqual(fetched.body.pq_proof, proof);
    assert.equal(fetched.body.valid, true);
    // Registering it again without the proof keeps the one stored.
    const again = await register(baseUrl, { encoded_offer });
    assert.equal(again.status, 400);
    assert.deepEqual((await call(`${baseUrl}/offers/${offer.offer_id}`, "GET")).body.pq_proof, proof);

    // A classical offer is registered as before, with no proof.
    const classical = generateOfferKeyPair();
    const plain = createSignedOffer({ ...offer, extensions: undefined, offer_id: undefined, signature: undefined, public_key: classical.publicKeyPem }, classical.privateKeyPem);
    const plainRegistered = await register(baseUrl, { encoded_offer: encodeOffer(plain) });
    assert.equal(plainRegistered.status, 201);
    assert.equal(plainRegistered.body.pq_proof, undefined);
  });
});

test("the SDK checks a hybrid offer with the proof its resolver serves, and refuses a wrong one", async () => {
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl);
    await register(baseUrl, { encoded_offer: encodeOffer(offer), pq_proof: proof });

    const client = new FiberOffersClient({ resolverUrl: baseUrl });
    assert.deepEqual((await client.getOffer(offer.offer_id)).pq_proof, proof);
    // By encoded offer too: the proof comes with the resolver's answer.
    assert.equal((await client.resolveOffer(encodeOffer(offer))).offer_id, offer.offer_id);

    // A resolver that serves another proof is caught.
    const other = hybridOffer(baseUrl);
    const lying = new FiberOffersClient({
      resolverUrl: baseUrl,
      fetchImpl: async (url, init) => {
        const response = await fetch(url, init);
        const body = await response.json();
        if (body.pq_proof) body.pq_proof = other.proof;
        return new Response(JSON.stringify(body), { status: response.status, headers: { "content-type": "application/json" } });
      }
    });
    await assert.rejects(() => lying.getOffer(offer.offer_id), { code: "PQ_KEY_MISMATCH" });

    // A wallet can require hybrid offers.
    const strict = new FiberOffersClient({ resolverUrl: baseUrl, requirePostQuantum: true });
    assert.equal((await strict.getOffer(offer.offer_id)).offer_id, offer.offer_id);
    const classical = generateOfferKeyPair();
    const plain = createSignedOffer({ ...offer, extensions: undefined, offer_id: undefined, signature: undefined, public_key: classical.publicKeyPem }, classical.privateKeyPem);
    await register(baseUrl, { encoded_offer: encodeOffer(plain) });
    await assert.rejects(() => strict.getOffer(plain.offer_id), { code: "PQ_KEY_REQUIRED" });

    // The payment flow, given only the encoded offer, fetches the proof itself.
    const flow = new FiberPaymentFlowClient({ resolverClient: client, requirePostQuantum: true });
    const prepared = await flow.preparePayment(encodeOffer(offer), { amount: "1500", asset: CKB });
    assert.ok(prepared.invoice?.invoice, JSON.stringify(prepared));
    await assert.rejects(() => flow.preparePayment(encodeOffer(plain), { amount: "1500", asset: CKB }), { code: "PQ_KEY_REQUIRED" });
  });
});

test("the SDK refuses to register a hybrid offer at a resolver that does not keep its proof", async () => {
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl);
    const client = new FiberOffersClient({ resolverUrl: baseUrl, apiKey: API_KEY });
    assert.deepEqual((await client.registerOffer(offer, { pqProof: proof })).pq_proof, proof);

    // A resolver that predates hybrid offers takes the offer, a valid v1
    // offer, and drops the proof it does not know: it would then let the
    // Ed25519 key alone revoke it. One that answers with another proof is no
    // better.
    const other = hybridOffer(baseUrl);
    const dropped = changedAnswers(baseUrl, (body) => delete body.pq_proof, { apiKey: API_KEY });
    await assert.rejects(() => dropped.registerOffer(offer, { pqProof: proof }), { code: "PQ_PROOF_NOT_KEPT" });
    const replaced = changedAnswers(baseUrl, (body) => (body.pq_proof = other.proof), { apiKey: API_KEY });
    await assert.rejects(() => replaced.registerOffer(offer, { pqProof: proof }), { code: "PQ_PROOF_NOT_KEPT" });
    // A classical offer has no proof to keep.
    assert.equal((await dropped.registerOffer(classicalOffer(baseUrl))).pq_proof, undefined);
  });
});

test("createOffer makes the kind of offer asked for, with a key passed in too", async () => {
  const rpcClient = { async call() { return { pubkey: `02${"c".repeat(64)}` }; } };
  const input = { resolver_url: "https://resolver.example", description: "Coffee", assets: [CKB], amount_min: "1000", amount_max: "1000" };

  const made = await createOffer(input, { rpcClient });
  assert.equal(made.offer.extensions.pq_key.alg, "ML-DSA-65");
  assert.equal(verifyOffer(made.offer, { pqProof: made.pq_proof }).post_quantum, true);

  const hybridKey = generateOfferKeyPair({ postQuantum: true });
  const fromHybridKey = await createOffer(input, { rpcClient, keyPair: hybridKey });
  assert.equal(verifyOffer(fromHybridKey.offer, { pqProof: fromHybridKey.pq_proof }).post_quantum, true);
  // postQuantum: false is a classical offer, even from a hybrid key.
  const classicalFromHybridKey = await createOffer(input, { rpcClient, keyPair: hybridKey, postQuantum: false });
  assert.equal(classicalFromHybridKey.offer.extensions, undefined);
  assert.equal(classicalFromHybridKey.pq_proof, undefined);
  assert.equal(verifyOffer(classicalFromHybridKey.offer).ok, true);
  // A classical key makes a classical offer.
  const fromClassicalKey = await createOffer(input, { rpcClient, keyPair: generateOfferKeyPair() });
  assert.equal(fromClassicalKey.offer.extensions, undefined);
  assert.equal(fromClassicalKey.pq_proof, undefined);
});

test("only both keys revoke a hybrid offer", async () => {
  await withResolver(async (baseUrl) => {
    const { keys, offer, proof } = hybridOffer(baseUrl);
    await register(baseUrl, { encoded_offer: encodeOffer(offer), pq_proof: proof });
    const revoke = (revocation) => call(`${baseUrl}/offers/${offer.offer_id}`, "DELETE", { revocation }, { "x-api-key": API_KEY });

    // Signed with the Ed25519 key alone, as someone who broke Ed25519 could.
    const revocation = createOfferRevocation(offer, keys.privateKeyPem);
    const { signature: _signature, pq_signature: _pq, ...body } = revocation;
    const seed = offerPrivateKeysFromPem(keys.privateKeyPem, "key").ed25519Seed;
    const classicalOnly = {
      ...body,
      signature: { scheme: "ed25519", value: Buffer.from(ed25519Sign(Buffer.from(canonicalStringify(body)), seed)).toString("base64url") }
    };
    const refused = await revoke(classicalOnly);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, "PQ_SIGNATURE_REQUIRED");
    assert.equal((await call(`${baseUrl}/offers/${offer.offer_id}`, "GET")).body.disabled, false);

    const revoked = await revoke(revocation);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal((await call(`${baseUrl}/offers/${offer.offer_id}`, "GET")).body.disabled, true);
  });
});

test("a hybrid subscription is made for a hybrid offer and its cycles are paid", async () => {
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl, {
      amount_min: "2000",
      amount_max: "2000",
      recurrence: { interval: "monthly", amount: "2000", cap_cycles: 3 }
    });
    await register(baseUrl, { encoded_offer: encodeOffer(offer), pq_proof: proof });
    const client = new FiberOffersClient({ resolverUrl: baseUrl });
    const paid = [];
    const scheduler = new FiberRecurringPaymentScheduler({
      resolverClient: client,
      store: new InMemoryRecurringApprovalStore(),
      // Stands in for the payer's node: the cycle request, signed by the
      // scheduler with the hybrid key, goes to the resolver for an invoice.
      paymentFlow: {
        async payOffer(_offer, request) {
          const invoice = await client.requestInvoice(offer.offer_id, request);
          paid.push({ request, invoice });
          return { ok: true, status: "payment_succeeded", payment_hash: invoice.payment_hash ?? `hash-${request.recurrence_cycle}` };
        }
      }
    });
    // Approved from the encoded offer alone: the proof is fetched to check it.
    const approval = await scheduler.approve(encodeOffer(offer));
    assert.match(approval.subscriber_pq_public_key, /^[A-Za-z0-9_-]{2603}$/);
    assert.equal(pemDecodeAll(approval.subscriber_private_key_pem).length, 2);
    await scheduler.runDue();
    assert.equal(paid.length, 1, "one cycle was requested");
    assert.equal(paid[0].request.subscriber_pq_public_key, approval.subscriber_pq_public_key);
    assert.equal(paid[0].request.approval_id, approval.subscription_id);
    assert.ok(paid[0].invoice.resolution_id);
  });
});

test("the scheduler requires hybrid offers when its payment flow does", async () => {
  await withResolver(async (baseUrl) => {
    const plain = classicalOffer(baseUrl, RECURRING);
    await register(baseUrl, { encoded_offer: encodeOffer(plain) });
    const client = new FiberOffersClient({ resolverUrl: baseUrl });
    const scheduler = (options) =>
      new FiberRecurringPaymentScheduler({
        resolverClient: client,
        store: new InMemoryRecurringApprovalStore(),
        ...options
      });

    // An approval the flow would refuse to pay every cycle of is not made.
    const strictFlow = new FiberPaymentFlowClient({ resolverClient: client, requirePostQuantum: true });
    const strict = scheduler({ paymentFlow: strictFlow });
    assert.equal(strict.requirePostQuantum, true);
    await assert.rejects(() => strict.approve(encodeOffer(plain)), { code: "PQ_KEY_REQUIRED" });
    // A flow without verifiedOffer is followed too.
    const stub = scheduler({ paymentFlow: { requirePostQuantum: true, async payOffer() {} } });
    await assert.rejects(() => stub.approve(encodeOffer(plain)), { code: "PQ_KEY_REQUIRED" });
    await assert.rejects(() => stub.approve(plain.offer_id), { code: "PQ_KEY_REQUIRED" });
    // Set on the scheduler itself.
    const own = scheduler({ requirePostQuantum: true, paymentFlow: { async payOffer() {} } });
    await assert.rejects(() => own.approve({ offer: plain }), { code: "PQ_KEY_REQUIRED" });
    const lenient = scheduler({ paymentFlow: { async payOffer() {} } });
    assert.ok((await lenient.approve(encodeOffer(plain))).subscription_id);
  });
});

test("a hybrid subscription is made only where the offer's resolver serves its proof", async () => {
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl, RECURRING);
    await register(baseUrl, { encoded_offer: encodeOffer(offer), pq_proof: proof });

    // The payer holds the proof, from the merchant, but the resolver serves
    // none, as one that predates hybrid offers: it would refuse every cycle of
    // a hybrid subscription, so the subscription is classical.
    const old = changedAnswers(baseUrl, (body) => delete body.pq_proof);
    const atOld = new FiberRecurringPaymentScheduler({
      resolverClient: old,
      store: new InMemoryRecurringApprovalStore(),
      paymentFlow: { async payOffer() {} }
    });
    const classical = await atOld.approve({ offer, pq_proof: proof });
    assert.equal(classical.subscriber_pq_public_key, undefined);
    assert.equal(pemDecodeAll(classical.subscriber_private_key_pem).length, 1);

    // Through a payment flow, the proof comes from whichever of the offer's
    // resolvers is up.
    const down = await downResolverUrl();
    const listed = hybridOffer(down, { ...RECURRING, extensions: { fallback_resolvers: [baseUrl] } });
    await register(baseUrl, { encoded_offer: encodeOffer(listed.offer), pq_proof: listed.proof });
    const flow = new FiberPaymentFlowClient({ resolverClient: new FiberOffersClient({ resolverUrl: down }), requirePostQuantum: true });
    const viaFallback = new FiberRecurringPaymentScheduler({ paymentFlow: flow, store: new InMemoryRecurringApprovalStore() });
    const hybrid = await viaFallback.approve(encodeOffer(listed.offer));
    assert.match(hybrid.subscriber_pq_public_key, /^[A-Za-z0-9_-]{2603}$/);
    assert.equal(pemDecodeAll(hybrid.subscriber_private_key_pem).length, 2);
  });
});

test("a stored offer is verified again whenever it or its proof changes", async () => {
  const store = new InMemoryOfferStore();
  await withResolver(async (baseUrl) => {
    const { offer, proof } = hybridOffer(baseUrl);
    await register(baseUrl, { encoded_offer: encodeOffer(offer), pq_proof: proof });
    const read = async () => (await call(`${baseUrl}/offers/${offer.offer_id}`, "GET")).body;
    assert.equal((await read()).valid, true);
    assert.equal((await read()).valid, true);

    // Another key's proof, put in the store behind the resolver's back.
    await store.upsertOffer(offer, encodeOffer(offer), { pqProof: hybridOffer(baseUrl).proof });
    const changed = await read();
    assert.equal(changed.valid, false);
    assert.equal(changed.invalid_code, "PQ_KEY_MISMATCH");
    // And back: valid again.
    await store.upsertOffer(offer, encodeOffer(offer), { pqProof: proof });
    assert.equal((await read()).valid, true);
  }, { store });
});

each("a hybrid offer's proof is kept with it, and registering again without one keeps it", async ({ store }) => {
  const offer = await registerClassical(store);
  assert.equal((await store.getOffer(offer.offer_id)).pq_proof, undefined);
  const { offer: hybrid, proof } = hybridOffer("https://resolver.example");
  await store.upsertOffer(hybrid, encodeOffer(hybrid), { pqProof: proof });
  assert.deepEqual((await store.getOffer(hybrid.offer_id)).pq_proof, proof);
  await store.upsertOffer(hybrid, encodeOffer(hybrid), {});
  assert.deepEqual((await store.getOffer(hybrid.offer_id)).pq_proof, proof);
});

test("file store: a hybrid offer's proof survives a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fiber-offers-pq-"));
  try {
    const path = join(directory, "offers.json");
    const { offer, proof } = hybridOffer("https://resolver.example");
    const first = new JsonOfferStore(path);
    await first.upsertOffer(offer, encodeOffer(offer), { pqProof: proof });
    const reopened = new JsonOfferStore(path);
    assert.deepEqual((await reopened.getOffer(offer.offer_id)).pq_proof, proof);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the demo route makes hybrid offers unless asked for a classical one", async () => {
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    demoMode: true,
    topologyClient: false,
    workers: false,
    rateLimitMax: 0,
    logger: { error() {}, info() {}, warn() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const hybrid = await call(`${baseUrl}/demo/offers`, "POST", { amount: "1000" });
    assert.equal(hybrid.status, 201);
    assert.equal(hybrid.body.offer.extensions.pq_key.alg, "ML-DSA-65");
    assert.equal(hybrid.body.valid, true);
    assert.equal(pemDecodeAll(hybrid.body.offer_private_key_pem).length, 2);
    const classical = await call(`${baseUrl}/demo/offers`, "POST", { amount: "1000", post_quantum: false });
    assert.equal(classical.body.offer.extensions, undefined);
    assert.equal(classical.body.pq_proof, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
