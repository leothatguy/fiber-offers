// Operator keys and sign-in sessions as the stores keep them. Every case runs
// against the in-memory store and, when TEST_DATABASE_URL is set, against
// PostgreSQL in a schema of its own.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JsonOfferStore } from "../src/store.js";
import { eachBackend as each, tick } from "./helpers/store-backends.js";

const hash = (label) => label.padEnd(64, "0").slice(0, 64);
const keyInput = (suffix, extra = {}) => ({
  id: `key_${suffix.padEnd(16, "a")}`,
  name: `key ${suffix}`,
  scope: "read",
  secret_hash: hash(suffix),
  created_by: "key_env",
  ...extra
});
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

each("a key is kept with its hash, and listed and returned without it", async ({ store }) => {
  const created = await store.createApiKey(keyInput("first", { scope: "manage" }));
  await tick();
  await store.createApiKey(keyInput("second", { expires_at: "2030-01-01T00:00:00.000Z" }));

  assert.equal(created.id, "key_firstaaaaaaaaaaa");
  assert.equal(created.secret_hash, undefined);
  assert.equal(created.scope, "manage");
  assert.equal(created.created_by, "key_env");
  assert.ok(Date.parse(created.created_at) > 0);

  const listed = await store.listApiKeys();
  assert.deepEqual(listed.map((key) => key.id), ["key_firstaaaaaaaaaaa", "key_secondaaaaaaaaaa"]);
  assert.ok(listed.every((key) => key.secret_hash === undefined));
  assert.equal(listed[1].expires_at, "2030-01-01T00:00:00.000Z");

  const full = await store.getApiKey("key_firstaaaaaaaaaaa");
  assert.equal(full.secret_hash, hash("first"));
  assert.equal(await store.getApiKey("key_missingaaaaaaaa"), undefined);

  await assert.rejects(() => store.createApiKey(keyInput("first")), { code: "KEY_ID_TAKEN", status: 409 });
});

each("revoking a key records when and by whom, once", async ({ store }) => {
  await store.createApiKey(keyInput("revoked"));
  const revoked = await store.revokeApiKey("key_revokedaaaaaaaaa", { revokedBy: "key_env" });
  assert.ok(Date.parse(revoked.revoked_at) > 0);
  assert.equal(revoked.revoked_by, "key_env");
  assert.equal(revoked.secret_hash, undefined);

  await tick();
  const again = await store.revokeApiKey("key_revokedaaaaaaaaa", { revokedBy: "key_other" });
  assert.equal(again.revoked_at, revoked.revoked_at);
  assert.equal(again.revoked_by, "key_env");

  // Still listed: a key is never deleted.
  assert.equal((await store.listApiKeys()).length, 1);
  await assert.rejects(() => store.revokeApiKey("key_missingaaaaaaaa"), { code: "KEY_NOT_FOUND", status: 404 });
});

each("a key's last use is noted at most once a minute", async ({ store }) => {
  await store.createApiKey(keyInput("used"));
  assert.equal((await store.getApiKey("key_usedaaaaaaaaaaaa")).last_used_at, undefined);

  await store.touchApiKey("key_usedaaaaaaaaaaaa");
  const first = (await store.getApiKey("key_usedaaaaaaaaaaaa")).last_used_at;
  assert.ok(Date.parse(first) > 0);
  await tick();
  await store.touchApiKey("key_usedaaaaaaaaaaaa");
  assert.equal((await store.getApiKey("key_usedaaaaaaaaaaaa")).last_used_at, first);
  // An unknown key is ignored.
  await store.touchApiKey("key_missingaaaaaaaa");
});

each("a session is read with the key it was opened with", async ({ store }) => {
  await store.createApiKey(keyInput("signin", { scope: "admin" }));
  const opened = await store.createOperatorSession({
    id: "ses_aaaaaaaaaaaaaaaa",
    key_id: "key_signinaaaaaaaaaa",
    secret_hash: hash("session"),
    expires_at: inAnHour()
  });
  assert.equal(opened.id, "ses_aaaaaaaaaaaaaaaa");

  const read = await store.getOperatorSession("ses_aaaaaaaaaaaaaaaa");
  assert.equal(read.key_id, "key_signinaaaaaaaaaa");
  assert.equal(read.secret_hash, hash("session"));
  assert.equal(read.key.id, "key_signinaaaaaaaaaa");
  assert.equal(read.key.scope, "admin");
  assert.equal(read.key.name, "key signin");
  assert.equal(read.key.secret_hash, undefined);
  assert.equal(read.revoked_at, undefined);

  // The key's state is read live, not copied into the session.
  await store.revokeApiKey("key_signinaaaaaaaaaa");
  assert.ok((await store.getOperatorSession("ses_aaaaaaaaaaaaaaaa")).key.revoked_at);

  // A session opened with RESOLVER_API_KEY has no stored key.
  await store.createOperatorSession({
    id: "ses_bbbbbbbbbbbbbbbb",
    key_id: "key_env",
    key_fingerprint: hash("fingerprint"),
    secret_hash: hash("env"),
    expires_at: inAnHour()
  });
  const env = await store.getOperatorSession("ses_bbbbbbbbbbbbbbbb");
  assert.equal(env.key, undefined);
  assert.equal(env.key_fingerprint, hash("fingerprint"));
  assert.equal(await store.getOperatorSession("ses_cccccccccccccccc"), undefined);
});

each("sessions end one at a time or all at once, and expired ones are cleared", async ({ store }) => {
  const open = (id, expires_at = inAnHour()) =>
    store.createOperatorSession({ id, key_id: "key_env", key_fingerprint: hash("f"), secret_hash: hash(id), expires_at });
  await open("ses_expiredaaaaaaaaa", new Date(Date.now() - 1000).toISOString());
  await open("ses_oneaaaaaaaaaaaaa");
  // Opening a session clears the ones that have expired.
  assert.equal(await store.getOperatorSession("ses_expiredaaaaaaaaa"), undefined);
  await open("ses_twoaaaaaaaaaaaaa");
  await open("ses_threeaaaaaaaaaaa");

  assert.equal(await store.revokeOperatorSession("ses_oneaaaaaaaaaaaaa"), true);
  assert.equal(await store.revokeOperatorSession("ses_oneaaaaaaaaaaaaa"), false);
  assert.equal(await store.revokeOperatorSession("ses_missingaaaaaaaaa"), false);
  assert.ok((await store.getOperatorSession("ses_oneaaaaaaaaaaaaa")).revoked_at);

  assert.equal(await store.revokeOperatorSessions(), 2);
  assert.equal(await store.revokeOperatorSessions(), 0);
  assert.ok((await store.getOperatorSession("ses_threeaaaaaaaaaaa")).revoked_at);
});

test("json: keys and sessions survive a restart, and a file written before them still loads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fiber-offers-keys-"));
  try {
    const path = join(directory, "offers.json");
    const store = new JsonOfferStore(path);
    await store.createApiKey(keyInput("kept", { scope: "manage" }));
    await store.touchApiKey("key_keptaaaaaaaaaaaa");
    await store.createOperatorSession({ id: "ses_keptaaaaaaaaaaaa", key_id: "key_keptaaaaaaaaaaaa", secret_hash: hash("s"), expires_at: inAnHour() });
    await store.close();

    const reopened = new JsonOfferStore(path);
    const key = await reopened.getApiKey("key_keptaaaaaaaaaaaa");
    assert.equal(key.secret_hash, hash("kept"));
    // Last use is written with the next change, here the session.
    assert.ok(key.last_used_at);
    assert.equal((await reopened.getOperatorSession("ses_keptaaaaaaaaaaaa")).key.scope, "manage");
    const onDisk = JSON.parse(await readFile(path, "utf8"));
    assert.equal(onDisk.api_keys.key_keptaaaaaaaaaaaa.secret_hash, hash("kept"));

    const older = join(directory, "older.json");
    await writeFile(older, JSON.stringify({ offers: {}, usernames: {}, resolutions: {}, webhooks: {}, webhook_events: {} }));
    const legacy = new JsonOfferStore(older);
    assert.deepEqual(await legacy.listApiKeys(), []);
    assert.equal(await legacy.getOperatorSession("ses_keptaaaaaaaaaaaa"), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
