// recurrence-proof.js holds the form of a subscription proof without any
// cryptography, so a web page can load it as it is. These tests hold it to the
// package's own signer, and to importing no library.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  base64UrlDecode,
  createSignedOffer,
  generateOfferKeyPair,
  RECURRENCE_REQUEST_SCHEME as exportedScheme,
  signRecurrenceRequest,
  subscriptionId
} from "../src/index.js";
import { RECURRENCE_REQUEST_SCHEME, recurrenceSigningText, subscriptionIdFromKeyHash } from "../src/recurrence-proof.js";

const CKB = { asset_type: "ckb", symbol: "CKB" };

function recurringOffer() {
  const keys = generateOfferKeyPair();
  return createSignedOffer(
    {
      node_id: `02${"a".repeat(64)}`,
      public_key: keys.publicKeyPem,
      resolver_url: "https://resolver.example",
      amount_min: "2000",
      amount_max: "2000",
      assets: [CKB],
      recurrence: { interval: "monthly", amount: "2000", cap_cycles: 12 }
    },
    keys.privateKeyPem
  );
}

test("the signing text is canonical JSON of the cycle's fields under the scheme", () => {
  const offerId = `0x${"ab".repeat(32)}`;
  const fields = { amount: "2000", asset: CKB, recurrence_cycle: 3, approval_id: `sub_${"cd".repeat(20)}` };

  assert.equal(RECURRENCE_REQUEST_SCHEME, "fiberoffer-recurrence-v1");
  assert.equal(exportedScheme, RECURRENCE_REQUEST_SCHEME);
  assert.equal(
    recurrenceSigningText(offerId, fields),
    `{"amount":"2000","approval_id":"sub_${"cd".repeat(20)}","asset":{"asset_type":"ckb","symbol":"CKB"},` +
      `"offer_id":"${offerId}","recurrence_cycle":3,"scheme":"fiberoffer-recurrence-v1"}`
  );
  // A scheduled cycle commits to its date as well.
  assert.match(
    recurrenceSigningText(offerId, { ...fields, scheduled_for: "2026-03-31T00:00:00.000Z" }),
    /"scheduled_for":"2026-03-31T00:00:00\.000Z","scheme"/
  );
});

test("the package's signer signs exactly that text", () => {
  const offer = recurringOffer();
  const subscriber = generateOfferKeyPair();
  const request = { amount: "2000", asset: CKB, recurrence_cycle: 2, scheduled_for: "2026-03-31T00:00:00.000Z" };
  const signed = signRecurrenceRequest(offer, request, subscriber.privateKeyPem);

  const text = recurrenceSigningText(offer.offer_id, {
    amount: signed.amount,
    asset: signed.asset,
    recurrence_cycle: signed.recurrence_cycle,
    scheduled_for: signed.scheduled_for,
    approval_id: signed.approval_id
  });
  const publicKey = createPublicKey(signed.subscriber_public_key);
  assert.equal(cryptoVerify(null, Buffer.from(text, "utf8"), publicKey, base64UrlDecode(signed.subscriber_signature)), true);
  // One changed field is a different text.
  const other = recurrenceSigningText(offer.offer_id, { ...signed, recurrence_cycle: 3 });
  assert.equal(cryptoVerify(null, Buffer.from(other, "utf8"), publicKey, base64UrlDecode(signed.subscriber_signature)), false);
});

test("a subscription's ID is the start of its key's SHA-256", () => {
  const subscriber = generateOfferKeyPair();
  const spki = createPublicKey(subscriber.publicKeyPem).export({ type: "spki", format: "der" });
  const keyHash = createHash("sha256").update(spki).digest("hex");

  assert.equal(subscriptionIdFromKeyHash(keyHash), subscriptionId(subscriber.publicKeyPem));
  assert.equal(subscriptionIdFromKeyHash(keyHash), `sub_${keyHash.slice(0, 40)}`);
});

test("the module and everything it imports can be loaded by a page as they are", async () => {
  // A page has no module resolver for package names: every import must be a
  // relative path to a file beside it.
  const seen = new Set();
  const pending = ["recurrence-proof.js"];
  while (pending.length > 0) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const source = await readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
    for (const [, specifier] of source.matchAll(/^\s*(?:import|export)\b(?:[^"']*\bfrom)?\s*["']([^"']+)["']/gm)) {
      assert.match(specifier, /^\.\/[a-z0-9-]+\.js$/, `${name} imports ${specifier}`);
      pending.push(specifier.slice(2));
    }
    assert.doesNotMatch(source, /\bimport\s*\(/, `${name} has a dynamic import`);
  }
  assert.deepEqual([...seen].sort(), ["canonical.js", "errors.js", "recurrence-proof.js"]);
});
