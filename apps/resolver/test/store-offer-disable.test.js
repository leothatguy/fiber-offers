// An operator's switch-off of an offer, kept apart from the signed revocation
// that only the offer's own key can make. Every case runs against the
// in-memory store and, when TEST_DATABASE_URL is set, against PostgreSQL.
import assert from "node:assert/strict";
import test from "node:test";
import { offerUnavailable } from "../src/store.js";
import { ckb, connectionString, eachBackend as each, postgresSkip, registerOffer } from "./helpers/store-backends.js";
import { isolatedPostgresStore } from "./helpers/isolated-postgres.js";
import { encodeOffer } from "../../../packages/protocol/src/index.js";

const request = { request: { amount: "1000", asset: ckb } };
// What the store keeps of a signed revocation; its signature is checked by the
// server before the store is asked.
const revocation = () => ({ offer_id: "x", revoked_at: Math.floor(Date.now() / 1000), signature: "sig" });
const who = { key_id: "key_aaaaaaaaaaaaaaaa", key_name: "shop backend", reason: "lifecycle key lost" };

each("a switched-off offer takes no invoice requests until it is switched on", async ({ store }) => {
  const offer = await registerOffer(store);
  const off = await store.disableOffer(offer.offer_id, who);
  assert.equal(off.disabled, true);
  assert.equal(off.revoked_at, undefined);
  assert.deepEqual(Object.keys(off.operator_disabled).sort(), ["disabled_at", "key_id", "key_name", "reason"]);
  assert.equal(off.operator_disabled.key_name, "shop backend");
  assert.ok(Date.parse(off.operator_disabled.disabled_at) > 0);
  assert.deepEqual(offerUnavailable(off), { code: "OFFER_DISABLED", message: "offer has been switched off by its merchant" });

  await assert.rejects(() => store.reserveInvoiceAttempt(offer.offer_id, request), { code: "OFFER_DISABLED", status: 410 });

  // Switching it off again keeps the first record.
  const again = await store.disableOffer(offer.offer_id, { key_id: "key_bbbbbbbbbbbbbbbb", reason: "other" });
  assert.deepEqual(again.operator_disabled, off.operator_disabled);

  const on = await store.enableOffer(offer.offer_id);
  assert.equal(on.disabled, false);
  assert.equal(on.operator_disabled, undefined);
  assert.equal(offerUnavailable(on), undefined);
  const { record } = await store.reserveInvoiceAttempt(offer.offer_id, request);
  assert.equal(record.status, "invoice_pending");

  // Switching on an offer that is on changes nothing.
  assert.equal((await store.enableOffer(offer.offer_id)).disabled, false);
});

each("the offer's key can still revoke a switched-off offer, and a revocation cannot be switched back on", async ({ store }) => {
  const offer = await registerOffer(store);
  await store.disableOffer(offer.offer_id, who);
  const revoked = await store.revokeOffer(offer.offer_id, revocation());
  assert.equal(revoked.disabled, true);
  assert.ok(revoked.revoked_at);
  assert.equal(offerUnavailable(revoked).code, "OFFER_REVOKED");
  await assert.rejects(() => store.reserveInvoiceAttempt(offer.offer_id, request), { code: "OFFER_REVOKED", status: 410 });

  await assert.rejects(() => store.enableOffer(offer.offer_id), { code: "OFFER_REVOKED", status: 409 });
  await assert.rejects(() => store.revokeOffer(offer.offer_id, revocation()), { code: "OFFER_REVOKED", status: 409 });
  assert.equal((await store.getOffer(offer.offer_id)).disabled, true);

  const other = await registerOffer(store);
  await store.revokeOffer(other.offer_id, revocation());
  await assert.rejects(() => store.disableOffer(other.offer_id, who), { code: "OFFER_REVOKED", status: 409 });
});

each("registering a switched-off offer again keeps it off, with its record", async ({ store }) => {
  const offer = await registerOffer(store);
  const off = await store.disableOffer(offer.offer_id, who);
  const again = await store.upsertOffer(offer, encodeOffer(offer));
  assert.equal(again.disabled, true);
  assert.deepEqual(again.operator_disabled, off.operator_disabled);
  await assert.rejects(() => store.reserveInvoiceAttempt(offer.offer_id, request), { code: "OFFER_DISABLED" });
});

each("an offer flagged unpayable before the switch existed stays revoked", async ({ store, pool }) => {
  const offer = await registerOffer(store);
  // As an operator could only do it before: set the flag by hand.
  if (pool) await pool.query("UPDATE fiber_offers SET disabled = true WHERE offer_id = $1", [offer.offer_id]);
  else store.state.offers[offer.offer_id].disabled = true;

  await assert.rejects(() => store.disableOffer(offer.offer_id, who), { code: "OFFER_REVOKED", status: 409 });
  await assert.rejects(() => store.enableOffer(offer.offer_id), { code: "OFFER_REVOKED", status: 409 });
  const after = await store.getOffer(offer.offer_id);
  assert.equal(after.disabled, true);
  assert.equal(after.operator_disabled, undefined);
  await assert.rejects(() => store.reserveInvoiceAttempt(offer.offer_id, request), { code: "OFFER_REVOKED", status: 410 });
});

each("an unknown offer cannot be switched either way", async ({ store }) => {
  const missing = `0x${"9".repeat(64)}`;
  await assert.rejects(() => store.disableOffer(missing, who), { code: "OFFER_NOT_FOUND", status: 404 });
  await assert.rejects(() => store.enableOffer(missing), { code: "OFFER_NOT_FOUND", status: 404 });
});

test("an offer flagged disabled before the switch existed still reads as revoked", () => {
  assert.equal(offerUnavailable({ disabled: true }).code, "OFFER_REVOKED");
  assert.equal(offerUnavailable({ disabled: false }), undefined);
});

test("postgresql: switching an offer on waits for a revocation in progress and then refuses", { skip: postgresSkip }, async () => {
  const database = await isolatedPostgresStore(connectionString);
  try {
    const { store, pool } = database;
    const offer = await registerOffer(store);
    await store.disableOffer(offer.offer_id, who);

    // A revocation holds the row while the switch-on is asked for.
    const revoking = await pool.connect();
    try {
      await revoking.query("BEGIN");
      await revoking.query(
        "UPDATE fiber_offers SET disabled = true, revoked_at = now(), revocation = '{}'::jsonb WHERE offer_id = $1",
        [offer.offer_id]
      );
      const enabling = store.enableOffer(offer.offer_id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await revoking.query("COMMIT");
      await assert.rejects(enabling, { code: "OFFER_REVOKED", status: 409 });
    } finally {
      revoking.release();
    }
    const after = await store.getOffer(offer.offer_id);
    assert.equal(after.disabled, true);
    assert.ok(after.revoked_at);
  } finally {
    await database.close();
  }
});
