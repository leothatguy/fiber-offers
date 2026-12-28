// Browser-side subscription keys for recurring offers.
//
// A recurring offer counts cycles per subscription. A subscription is a key the
// payer generates: its ID is derived from the public key, and every cycle
// request is signed with the private key. This is the browser counterpart of
// subscriptionId() and signRecurrenceRequest() in @fiber-offers/protocol.
//
// The form of what is signed is the protocol package's own: this page imports
// recurrence-proof.js from it, and the canonical serializer under that. Only
// the cryptography differs, which the browser's Web Crypto does here (Ed25519
// and SHA-256). apps/resolver/test/demo-subscription.test.js checks that the
// protocol accepts what this file signs.
//
// The import is a relative path on purpose. The resolver serves the package's
// files at the path they have in the repository, and a browser drops the ".."
// segments that would climb above the site's root, so the same line names the
// same file from /subscription.js as it does from this file on disk.
import { recurrenceSigningText, subscriptionIdFromKeyHash } from "../../../packages/protocol/src/recurrence-proof.js";

const encoder = new TextEncoder();

// Generates the subscription's key pair. The private key stays in this page.
async function createSubscription() {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const keyHash = new Uint8Array(await crypto.subtle.digest("SHA-256", spki));
  return {
    privateKey: keys.privateKey,
    publicKeyPem: toPem(spki),
    approval_id: subscriptionIdFromKeyHash(toHex(keyHash))
  };
}

// Returns the cycle request with its subscription proof attached.
//
// `request.asset` is one of the offer's own `assets` entries, which are in
// canonical form already. The resolver checks the signature against the
// canonical form of what it is sent, so an asset spelled any other way would
// not verify.
async function signCycle(subscription, offer, request) {
  const fields = {
    amount: String(request.amount),
    asset: request.asset,
    recurrence_cycle: request.recurrence_cycle,
    approval_id: subscription.approval_id
  };
  if (request.scheduled_for !== undefined) fields.scheduled_for = request.scheduled_for;
  const text = recurrenceSigningText(offer.offer_id, fields);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, subscription.privateKey, encoder.encode(text));
  return {
    ...request,
    ...fields,
    subscriber_public_key: subscription.publicKeyPem,
    subscriber_signature: toBase64Url(new Uint8Array(signature))
  };
}

function toPem(der) {
  const base64 = toBase64(der);
  const lines = base64.match(/.{1,64}/g).join("\n");
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----\n`;
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toBase64Url(bytes) {
  return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// app.js is a classic script and reads the helper from here.
globalThis.FiberOfferSubscription = { createSubscription, signCycle };
