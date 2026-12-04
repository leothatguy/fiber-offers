// The browser entry point and the protocol it uses bundle with no Node.js
// module, and the bundle works where only a browser's globals exist.
//
// esbuild is asked to bundle for the browser platform, where any `node:`
// import is an error. The bundle is then run in a fresh JavaScript context
// that has none of Node's globals (no Buffer, no process, no require): only
// what a page has (TextEncoder, TextDecoder, URL, crypto.getRandomValues,
// fetch, btoa and atob). There it checks every conformance vector, then makes,
// signs and verifies a new offer, revocation and subscription cycle, with a
// classical key and with a hybrid post-quantum one.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const browserEntry = fileURLToPath(new URL("../src/browser.js", import.meta.url));
const vectorsText = await readFile(new URL("../../../docs/test-vectors/v1.json", import.meta.url), "utf8");

async function bundle(options) {
  const result = await build({
    bundle: true,
    platform: "browser",
    write: false,
    metafile: true,
    logLevel: "silent",
    ...options
  });
  return { code: result.outputFiles[0].text, inputs: Object.keys(result.metafile.inputs) };
}

test("the SDK's browser entry bundles for the browser with no Node.js module", async () => {
  const { code, inputs } = await bundle({ entryPoints: [browserEntry], format: "esm", minify: true });
  assert.equal(inputs.some((input) => input.startsWith("node:")), false);
  // The protocol package and its cryptography are part of it.
  assert.ok(inputs.some((input) => input.includes("packages/protocol/src/crypto.js")));
  assert.ok(inputs.some((input) => input.includes("@noble/curves")));
  console.log(`# browser entry: ${(code.length / 1024).toFixed(0)} KB minified`);
});

test("in a page's environment the protocol checks every vector and signs new offers", async () => {
  const { code } = await bundle({
    stdin: {
      contents: 'export * from "@fiber-offers/protocol"; export * as sdk from "./packages/sdk/src/browser.js";',
      resolveDir: repository,
      sourcefile: "browser-check.js"
    },
    format: "iife",
    globalName: "FiberOffers"
  });

  const page = vm.createContext({
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController,
    btoa,
    atob,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    crypto: { getRandomValues: (array) => webcrypto.getRandomValues(array) },
    fetch: async () => {
      throw new Error("no network in this test");
    },
    VECTORS_TEXT: vectorsText
  });
  for (const name of ["Buffer", "process", "require", "global"]) {
    assert.equal(vm.runInContext(`typeof ${name}`, page), "undefined", `${name} must not exist in the page context`);
  }
  vm.runInContext(code, page);

  // Runs inside the page context, on objects made there.
  const report = JSON.parse(
    vm.runInContext(
      `(() => {
        const P = FiberOffers;
        const vectors = JSON.parse(VECTORS_TEXT);
        const failures = [];
        const outcome = (run) => {
          try {
            const result = run();
            return result && result.ok === false ? result.code : "valid";
          } catch (error) {
            return error.code || "threw " + error.message;
          }
        };
        for (const vector of vectors.valid_offers) {
          if (outcome(() => P.verifyOffer(vector.offer, { pqProof: vector.pq_proof })) !== "valid") failures.push("valid offer refused: " + vector.name);
          if (P.encodeOffer(vector.offer) !== vector.encoded) failures.push("encoding differs: " + vector.name);
          if (P.canonicalStringify(P.decodeOffer(vector.encoded_uppercase)) !== P.canonicalStringify(vector.offer)) failures.push("decoding differs: " + vector.name);
        }
        for (const vector of vectors.invalid_offers) {
          // Some are given as JSON text, for members an object literal cannot hold.
          const offer = vector.offer_json ? JSON.parse(vector.offer_json) : vector.offer;
          const got = outcome(() => P.verifyOffer(offer));
          if (got !== vector.error) failures.push("invalid offer " + vector.name + ": " + got + " instead of " + vector.error);
        }
        for (const vector of vectors.invalid_encoded_offers) {
          // Some decode and are refused only when verified.
          const got = outcome(() => P.verifyOffer(P.decodeOffer(vector.encoded)));
          if (got !== vector.error) failures.push("invalid encoding " + vector.name + ": " + got + " instead of " + vector.error);
        }
        const offers = Object.fromEntries(vectors.valid_offers.map((vector) => [vector.offer.offer_id, vector.offer]));
        for (const vector of vectors.pq_proofs) {
          const result = P.verifyOffer(vector.offer || offers[vector.offer_id], { pqProof: vector.pq_proof });
          if (result.ok !== vector.valid) failures.push("post-quantum proof " + vector.name);
        }
        for (const vector of vectors.revocations) {
          const result = P.verifyOfferRevocation(offers[vector.offer_id], vector.revocation, { now: vector.now });
          if (result.ok !== vector.valid) failures.push("revocation " + vector.name);
        }
        for (const vector of vectors.recurrence_requests) {
          const result = P.verifyRecurrenceRequest(offers[vector.offer_id], vector.request);
          if (result.ok !== vector.valid) failures.push("recurrence request " + vector.name);
        }

        // New keys from the page's random source, and everything they sign.
        const keys = P.generateOfferKeyPair();
        const offer = P.createSignedOffer({
          node_id: "02" + "a".repeat(64),
          public_key: keys.publicKeyPem,
          resolver_url: "https://resolver.example",
          assets: [{ asset_type: "ckb", symbol: "CKB" }],
          amount_min: "1000",
          amount_max: "5000",
          recurrence: { interval: "monthly", amount: "2000", cap_cycles: 12 }
        }, keys.privateKeyPem);
        if (!P.verifyOffer(offer).ok) failures.push("a new offer does not verify");
        if (!P.verifyOffer(P.decodeOffer(P.encodeOffer(offer))).ok) failures.push("a new offer does not survive encoding");
        const revocation = P.createOfferRevocation(offer, keys.privateKeyPem);
        if (!P.verifyOfferRevocation(offer, revocation).ok) failures.push("a new revocation does not verify");
        const subscriber = P.generateOfferKeyPair();
        const cycle = P.signRecurrenceRequest(offer, { amount: "2000", asset: { asset_type: "ckb", symbol: "CKB" }, recurrence_cycle: 1 }, subscriber.privateKeyPem);
        if (!P.verifyRecurrenceRequest(offer, cycle).ok) failures.push("a new subscription cycle does not verify");
        if (typeof P.sdk.FiberPaymentFlowClient !== "function") failures.push("the SDK's payment flow is missing");

        // A hybrid key: Ed25519 and ML-DSA-65, made and used in the page.
        const hybridKeys = P.generateOfferKeyPair({ postQuantum: true });
        const hybridOffer = P.createSignedOffer({
          node_id: "02" + "b".repeat(64),
          public_key: hybridKeys.publicKeyPem,
          resolver_url: "https://resolver.example",
          assets: [{ asset_type: "ckb", symbol: "CKB" }],
          recurrence: { interval: "monthly", amount: "2000", cap_cycles: 12 }
        }, hybridKeys.privateKeyPem);
        const proof = P.createOfferProof(hybridOffer, hybridKeys.privateKeyPem);
        if (!P.verifyOffer(hybridOffer, { pqProof: proof }).post_quantum) failures.push("a new hybrid offer does not verify with its proof");
        if (P.verifyOffer(hybridOffer).ok) failures.push("a new hybrid offer verifies without its proof");
        const hybridRevocation = P.createOfferRevocation(hybridOffer, hybridKeys.privateKeyPem);
        if (!P.verifyOfferRevocation(hybridOffer, hybridRevocation).post_quantum) failures.push("a new hybrid revocation does not verify");
        const hybridSubscriber = P.generateOfferKeyPair({ postQuantum: true });
        const hybridCycle = P.signRecurrenceRequest(hybridOffer, { amount: "2000", recurrence_cycle: 1 }, hybridSubscriber.privateKeyPem);
        if (!P.verifyRecurrenceRequest(hybridOffer, hybridCycle).post_quantum) failures.push("a new hybrid cycle does not verify");

        return JSON.stringify({
          failures,
          counts: {
            valid: vectors.valid_offers.length,
            invalid: vectors.invalid_offers.length + vectors.invalid_encoded_offers.length,
            revocations: vectors.revocations.length,
            recurrence: vectors.recurrence_requests.length
          }
        });
      })()`,
      page
    )
  );

  assert.deepEqual(report.failures, []);
  assert.ok(report.counts.valid > 0 && report.counts.invalid > 0 && report.counts.revocations > 0 && report.counts.recurrence > 0);
});
