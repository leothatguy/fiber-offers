// The demo page signs recurring cycle requests in the browser with Web Crypto.
// The form of what it signs is the protocol package's own, which the page
// imports from the package's files as the resolver serves them. Node has the
// same Web Crypto API and resolves the same relative import, so the browser
// file is loaded here as-is.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import "../../demo/public/subscription.js";
import {
  createSignedOffer,
  generateOfferKeyPair,
  subscriptionId,
  verifyRecurrenceRequest
} from "../../../packages/protocol/src/index.js";
import { createServer, InMemoryOfferStore } from "../src/server.js";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";

const { createSubscription, signCycle } = globalThis.FiberOfferSubscription;

function recurringOffer(asset = { asset_type: "ckb", symbol: "CKB" }) {
  const keys = generateOfferKeyPair();
  return createSignedOffer(
    {
      node_id: "02" + "a".repeat(64),
      public_key: keys.publicKeyPem,
      resolver_url: "https://resolver.example",
      amount_min: "1000",
      amount_max: "1000",
      assets: [asset],
      recurrence: { interval: "monthly", amount: "1000", cap_cycles: 12 }
    },
    keys.privateKeyPem
  );
}

test("the browser's subscription ID and signature are accepted by the protocol", async () => {
  const token = { asset_type: "udt", symbol: "USDI", type_script_hash: "0x" + "ab".repeat(32) };
  for (const asset of [{ asset_type: "ckb", symbol: "CKB" }, token]) {
    const offer = recurringOffer(asset);
    const subscription = await createSubscription();
    const cycle = { amount: "1000", recurrence_cycle: 3, scheduled_for: "2026-03-31T00:00:00.000Z" };
    // The page signs for the asset as the offer lists it.
    const request = await signCycle(subscription, offer, { ...cycle, asset: offer.assets[0] });

    assert.equal(subscription.approval_id, subscriptionId(subscription.publicKeyPem));
    assert.equal(request.approval_id, subscription.approval_id);
    assert.deepEqual(verifyRecurrenceRequest(offer, request), { ok: true });
    // Signed for cycle 3 only.
    assert.equal(verifyRecurrenceRequest(offer, { ...request, recurrence_cycle: 4 }).code, "INVALID_SUBSCRIPTION_SIGNATURE");

    // The canonical form is the protocol's to decide: the page signs what it
    // is given, so an asset spelled another way is not what the verifier reads.
    const respelled = await signCycle(subscription, offer, {
      ...cycle,
      asset: { ...offer.assets[0], symbol: asset.symbol.toLowerCase() }
    });
    assert.equal(verifyRecurrenceRequest(offer, respelled).code, "INVALID_SUBSCRIPTION_SIGNATURE");
  }
});

test("a resolver accepts a cycle signed in the browser", async () => {
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    demoMode: true,
    topologyClient: false,
    workers: false,
    logger: { error() {}, info() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async (path, body) => {
    const response = await fetch(`${base}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    const created = await json("/demo/offers", {
      amount: "1000",
      recurrence: { interval: "monthly", amount: "1000", cap_cycles: 12 }
    });
    const offer = created.body.offer;
    const subscription = await createSubscription();
    // What the page does: ask which cycle is next, then sign it.
    const status = await json(`/offers/${offer.offer_id}/recurrence-status?approval_id=${subscription.approval_id}`);
    const request = await signCycle(subscription, offer, {
      amount: "1000",
      asset: offer.assets[0],
      recurrence_cycle: status.body.next_cycle
    });
    const invoice = await json(`/offers/${offer.offer_id}/invoice`, request);

    assert.equal(status.body.next_cycle, 1);
    assert.equal(invoice.status, 201);
    assert.equal(invoice.body.recurrence.approval_id, subscription.approval_id);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a browser gets the helper and the protocol files it imports, as they are on disk", async () => {
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    topologyClient: false,
    workers: false,
    logger: { error() {}, info() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const onDisk = (path) => readFile(new URL(`../../..${path}`, import.meta.url), "utf8");

  try {
    // The page loads the helper as a module, which is what lets it import.
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /<script type="module" src="\/subscription\.js"><\/script>/);

    // Follow every import the way a browser does: each one is a URL relative
    // to the module that names it, and ".." above the site's root is dropped.
    const files = new Map([["/subscription.js", "/apps/demo/public/subscription.js"]]);
    const pending = ["/subscription.js"];
    const served = [];
    while (pending.length > 0) {
      const path = pending.pop();
      if (served.includes(path)) continue;
      served.push(path);
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type"), /^text\/javascript/, path);
      const source = await response.text();
      assert.equal(source, await onDisk(files.get(path) ?? path), `${path} is the file in the repository`);
      for (const [, specifier] of source.matchAll(/^\s*(?:import|export)\b(?:[^"']*\bfrom)?\s*["']([^"']+)["']/gm)) {
        assert.match(specifier, /^\.{1,2}\//, `${path} imports ${specifier}, which a browser cannot resolve`);
        pending.push(new URL(specifier, `${base}${path}`).pathname);
      }
    }
    assert.deepEqual(served.sort(), [
      "/packages/protocol/src/canonical.js",
      "/packages/protocol/src/errors.js",
      "/packages/protocol/src/recurrence-proof.js",
      "/subscription.js"
    ]);

    // Nothing else of the package is served: not its cryptography, not a path
    // that climbs out of it.
    for (const path of [
      "/packages/protocol/src/index.js",
      "/packages/protocol/src/crypto.js",
      "/packages/protocol/src/",
      "/packages/protocol/package.json",
      "/packages/protocol/src/%2e%2e/package.json",
      "/packages/protocol/src/canonical.js/"
    ]) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
