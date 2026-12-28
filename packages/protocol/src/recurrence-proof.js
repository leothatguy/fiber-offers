// The form of a recurring cycle's subscription proof: what a subscriber signs,
// and how a subscription is named. Nothing here does cryptography, so this
// file imports no library and a web page can load it as it is, with
// canonical.js and errors.js beside it.
//
// The demo page does (apps/demo/public/subscription.js): the resolver serves
// these three files, and the page signs with the browser's Web Crypto in the
// form defined here. Keep them free of package imports; a test checks it.
import { canonicalStringify } from "./canonical.js";

export const RECURRENCE_REQUEST_SCHEME = "fiberoffer-recurrence-v1";

// Everything the subscriber commits to for one cycle, as the text that is
// signed (its UTF-8 bytes). Binding the offer ID means a signature cannot be
// replayed against another offer.
export function recurrenceSigningText(offerId, fields) {
  return canonicalStringify({
    scheme: RECURRENCE_REQUEST_SCHEME,
    offer_id: offerId,
    approval_id: fields.approval_id,
    recurrence_cycle: fields.recurrence_cycle,
    amount: fields.amount,
    asset: fields.asset,
    scheduled_for: fields.scheduled_for
  });
}

// A subscription's identifier, from the SHA-256, in hex, of its key: the
// subscriber's Ed25519 public key as SPKI DER, followed by the ML-DSA-65 public
// key when the subscription is hybrid.
export function subscriptionIdFromKeyHash(sha256Hex) {
  return `sub_${sha256Hex.slice(0, 40)}`;
}
