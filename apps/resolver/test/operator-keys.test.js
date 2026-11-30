// Named operator keys, sign-in sessions and the operator's switch for an offer,
// as the resolver serves them. Which route needs which scope is checked route
// by route in route-access.test.js.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createOfferRevocation,
  createSignedOffer,
  encodeOffer,
  generateOfferKeyPair
} from "../../../packages/protocol/src/index.js";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";
import { createServer, InMemoryOfferStore } from "../src/server.js";

const ROOT_KEY = "operator-keys-test-root-key";
const ckb = { asset_type: "ckb", symbol: "CKB" };

test("the root key makes named keys whose token is shown once and stored only as a hash", async () => {
  await withResolver({}, async ({ baseUrl, store }) => {
    const created = await send(baseUrl, "POST", "/operator/keys", { name: "shop backend", scope: "manage" }, root());
    assert.equal(created.status, 201);
    assert.match(created.body.token, /^fok_[a-z2-7]{16}_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.body.key.id, `key_${created.body.token.slice(4, 20)}`);
    assert.equal(created.body.key.name, "shop backend");
    assert.equal(created.body.key.scope, "manage");
    assert.equal(created.body.key.created_by, "key_env");
    assert.equal(created.body.key.secret_hash, undefined);
    assert.doesNotMatch(JSON.stringify(store.state.api_keys), new RegExp(created.body.token.slice(21)));

    const listed = await send(baseUrl, "GET", "/operator/keys", undefined, root());
    assert.deepEqual(listed.body.keys[0], { id: "key_env", name: "RESOLVER_API_KEY", scope: "admin", from_environment: true });
    assert.equal(listed.body.keys[1].id, created.body.key.id);
    assert.equal(listed.body.keys[1].usable, true);
    assert.doesNotMatch(JSON.stringify(listed.body), /fok_|secret_hash/);

    // Both header forms carry it, and the resolver says who is calling.
    const bearer = { authorization: `Bearer ${created.body.token}` };
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer)).status, 200);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { "x-api-key": created.body.token })).status, 200);
    const whoami = await send(baseUrl, "GET", "/operator/session", undefined, bearer);
    assert.deepEqual(whoami.body.key, { id: created.body.key.id, name: "shop backend" });
    assert.equal(whoami.body.scope, "manage");
    // Its use is noted, for knowing when a replaced key has gone quiet.
    assert.ok(store.state.api_keys[created.body.key.id].last_used_at);
  });
});

test("bad key input is refused, and RESOLVER_API_KEY cannot be revoked over HTTP", async () => {
  await withResolver({}, async ({ baseUrl }) => {
    const make = (body) => send(baseUrl, "POST", "/operator/keys", body, root());
    assert.equal((await make({ name: "", scope: "read" })).body.error.code, "INVALID_KEY_NAME");
    assert.equal((await make({ name: "x".repeat(65), scope: "read" })).body.error.code, "INVALID_KEY_NAME");
    assert.equal((await make({ name: "ok", scope: "owner" })).body.error.code, "INVALID_KEY_SCOPE");
    assert.equal((await make({ name: "ok", scope: "read", expires_at: "2001-01-01T00:00:00Z" })).body.error.code, "INVALID_KEY_EXPIRY");
    assert.equal((await make({ name: "ok", scope: "read", expires_at: "soon" })).body.error.code, "INVALID_KEY_EXPIRY");

    const revokeRoot = await send(baseUrl, "DELETE", "/operator/keys/key_env", undefined, root());
    assert.equal(revokeRoot.status, 409);
    assert.equal(revokeRoot.body.error.code, "ENV_KEY_NOT_REVOCABLE");
    assert.equal((await send(baseUrl, "DELETE", "/operator/keys/key_aaaaaaaaaaaaaaaa", undefined, root())).status, 404);
  });
});

test("without a root key the resolver is open, and makes no keys for whoever asks first", async () => {
  await withResolver({ apiKey: undefined }, async ({ baseUrl }) => {
    assert.equal((await send(baseUrl, "GET", "/offers")).status, 200);
    const refused = await send(baseUrl, "POST", "/operator/keys", { name: "first", scope: "admin" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "AUTH_NOT_CONFIGURED");
  });
});

test("a revoked or expired key stops working at once, and so do its sessions", async () => {
  await withResolver({}, async ({ baseUrl, store }) => {
    const key = await makeKey(baseUrl, "read");
    const cookie = await signIn(baseUrl, key.token);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 200);

    const revoked = await send(baseUrl, "DELETE", `/operator/keys/${key.id}`, undefined, root());
    assert.equal(revoked.status, 200);
    assert.ok(revoked.body.key.revoked_at);
    assert.equal(revoked.body.key.revoked_by, "key_env");
    assert.equal(revoked.body.key.usable, false);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(key.token))).status, 401);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 401);
    assert.equal((await send(baseUrl, "POST", "/operator/session", { api_key: key.token })).status, 401);

    const expiring = await makeKey(baseUrl, "read", { expires_at: new Date(Date.now() + 60_000).toISOString() });
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(expiring.token))).status, 200);
    store.state.api_keys[expiring.id].expires_at = new Date(Date.now() - 1000).toISOString();
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(expiring.token))).status, 401);
  });
});

test("signing out ends the session on the resolver, not just in the browser", async () => {
  await withResolver({}, async ({ baseUrl }) => {
    const key = await makeKey(baseUrl, "read");
    const cookie = await signIn(baseUrl, key.token);
    const whoami = await send(baseUrl, "GET", "/operator/session", undefined, { cookie });
    assert.deepEqual([whoami.body.authenticated, whoami.body.scope, whoami.body.key.name], [true, "read", "read key"]);

    const out = await fetch(`${baseUrl}/operator/session`, { method: "DELETE", headers: { cookie, origin: baseUrl } });
    assert.equal(out.status, 204);
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
    // The same cookie, replayed, no longer works.
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 401);
  });
});

test("an admin can end every session at once", async () => {
  await withResolver({}, async ({ baseUrl }) => {
    const reader = await signIn(baseUrl, (await makeKey(baseUrl, "read")).token);
    const rootSession = await signIn(baseUrl, ROOT_KEY);
    const ended = await fetch(`${baseUrl}/operator/sessions`, { method: "DELETE", headers: { cookie: rootSession, origin: baseUrl } });
    assert.equal(ended.status, 200);
    assert.deepEqual(await ended.json(), { ended: 2 });
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie: reader })).status, 401);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie: rootSession })).status, 401);
  });
});

test("changing RESOLVER_API_KEY ends the sessions opened with the old value", async () => {
  const store = new InMemoryOfferStore();
  let cookie;
  await withResolver({ store }, async ({ baseUrl }) => {
    cookie = await signIn(baseUrl, ROOT_KEY);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 200);
  });
  await withResolver({ store, apiKey: `${ROOT_KEY}-replaced` }, async ({ baseUrl }) => {
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 401);
  });
  // The same value again, as on another replica, still accepts it.
  await withResolver({ store }, async ({ baseUrl }) => {
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 200);
  });
});

test("credentials that do not check out are looked up a limited number of times", async () => {
  const store = new InMemoryOfferStore();
  let lookups = 0;
  const getApiKey = store.getApiKey.bind(store);
  store.getApiKey = async (id) => {
    lookups += 1;
    return getApiKey(id);
  };
  await withResolver({ store }, async ({ baseUrl }) => {
    // Not a key at all: refused without asking the store.
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer("not-a-key"))).status, 401);
    assert.equal(lookups, 0);

    const guess = (index) => bearer(`fok_${"a".repeat(15)}${"bcdefghijklmnopqrstuvwxyz"[index % 25]}_${"x".repeat(43)}`);
    const statuses = [];
    for (let index = 0; index < 25; index += 1) statuses.push((await send(baseUrl, "GET", "/offers", undefined, guess(index))).status);
    // 19 more failures reach the limit of 20; after that the client is
    // refused before any lookup.
    assert.deepEqual(statuses.slice(0, 19), Array(19).fill(401));
    assert.ok(statuses.slice(20).every((status) => status === 429), statuses.join(","));
    assert.equal(lookups, 20);
    // A public read with a bad key is still served, as an anonymous one.
    assert.equal((await send(baseUrl, "GET", "/health", undefined, guess(0))).status, 200);
    // The root key is checked in memory and still works.
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, root())).status, 200);
  });
});

test("junk from an address does not shut out the good keys and sessions it shares that address with", async () => {
  const store = new InMemoryOfferStore();
  await withResolver({ store }, async ({ baseUrl }) => {
    const backend = await makeKey(baseUrl, "manage");
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(backend.token))).status, 200);

    // Someone else behind the same address sends junk until it is blocked.
    for (let index = 0; index < 25; index += 1) {
      await send(baseUrl, "GET", "/health", undefined, bearer(`fok_${"b".repeat(15)}${"cdefghijklmnopqrstuvwxyz2"[index]}_${"y".repeat(43)}`));
    }
    const unknown = `fok_${"c".repeat(16)}_${"z".repeat(43)}`;
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(unknown))).status, 429);

    // The key seen working is still served, and still checked: revoking it
    // stops it at once.
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(backend.token))).status, 200);
    // So is a session opened now, on this resolver.
    const cookie = await signIn(baseUrl, backend.token);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 200);
    await send(baseUrl, "DELETE", `/operator/keys/${backend.id}`, undefined, root());
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(backend.token))).status, 401);
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, { cookie })).status, 401);
  });
});

test("an ended session's cookie is cleared, and repeating it costs one lookup", async () => {
  const store = new InMemoryOfferStore();
  let lookups = 0;
  const getOperatorSession = store.getOperatorSession.bind(store);
  store.getOperatorSession = async (id) => {
    lookups += 1;
    return getOperatorSession(id);
  };
  await withResolver({ store }, async ({ baseUrl, offerId }) => {
    const cookie = await signIn(baseUrl, (await makeKey(baseUrl, "read")).token);
    await fetch(`${baseUrl}/operator/sessions`, { method: "DELETE", headers: { ...root() } });
    lookups = 0;

    // A tab left open keeps polling a public read with the dead cookie.
    const first = await fetch(`${baseUrl}/offers/${offerId}`, { headers: { cookie } });
    assert.equal(first.status, 200);
    assert.match(first.headers.get("set-cookie"), /^fiber_offers_operator=; .*Max-Age=0/);
    for (let index = 0; index < 30; index += 1) {
      assert.equal((await fetch(`${baseUrl}/offers/${offerId}`, { headers: { cookie } })).status, 200);
    }
    assert.equal(lookups, 1);
    // It never counted as more than one failure, so a key never seen before
    // from this address is still looked up and served.
    const fresh = await makeKey(baseUrl, "read");
    assert.equal((await send(baseUrl, "GET", "/offers", undefined, bearer(fresh.token))).status, 200);
  });
});

test("a credential the store cannot check grants nothing", async () => {
  const store = new InMemoryOfferStore();
  await withResolver({ store }, async ({ baseUrl }) => {
    const key = await makeKey(baseUrl, "admin");
    store.getApiKey = async () => {
      throw new Error("database is down");
    };
    const refused = await send(baseUrl, "GET", "/offers", undefined, bearer(key.token));
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error.code, "AUTH_UNAVAILABLE");
    assert.equal(refused.body.error.details.retryable, true);
    assert.equal((await send(baseUrl, "GET", "/health", undefined, bearer(key.token))).body.dependencies, undefined);
  });
});

test("every change an operator makes is logged with the key that made it", async () => {
  const lines = [];
  await withResolver({ logger: { error() {}, warn() {}, info: (line) => lines.push(line) } }, async ({ baseUrl, offerId }) => {
    const key = await makeKey(baseUrl, "manage");
    await send(baseUrl, "POST", `/offers/${offerId}/disable`, { reason: "testing" }, bearer(key.token));
    await signIn(baseUrl, key.token);
    await send(baseUrl, "GET", "/offers", undefined, bearer(key.token));
  });
  const actions = lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === "operator_action");
  const disabled = actions.find((entry) => entry.action === "POST /offers/:offerId/disable");
  assert.equal(disabled.key_name, "manage key");
  assert.equal(disabled.via, "key");
  assert.equal(disabled.status, 200);
  assert.ok(disabled.params.offerId);
  assert.equal(actions.find((entry) => entry.action === "session.opened").key_name, "manage key");
  assert.equal(actions.filter((entry) => entry.action.startsWith("GET")).length, 0);
});

test("only an admin says an invoice was paid by hand, unless the invoice is a mock", async () => {
  const fiberInvoices = {
    mode: "fiber-rpc",
    async createInvoice(input) {
      return {
        mode: "fiber-rpc",
        invoice: `fibt1${input.resolution_id ?? Date.now()}`,
        payment_hash: `0x${"5".repeat(63)}${Math.floor(Math.random() * 10)}`,
        expires_at: new Date(Date.now() + 900_000).toISOString()
      };
    }
  };
  await withResolver({ invoiceAdapter: fiberInvoices }, async ({ baseUrl, offerId }) => {
    const manage = await makeKey(baseUrl, "manage");
    const admin = await makeKey(baseUrl, "admin");
    const invoice = async () => (await send(baseUrl, "POST", `/offers/${offerId}/invoice`, { amount: "1000", asset: ckb })).body.resolution_id;
    const setStatus = (id, body, token) => send(baseUrl, "POST", `/offers/${offerId}/resolutions/${id}/status`, body, bearer(token));

    const first = await invoice();
    for (const status of ["invoice_paid", "invoice_received"]) {
      const refused = await setStatus(first, { status }, manage.token);
      assert.equal(refused.status, 403, status);
      assert.deepEqual(refused.body.error.details, { required_scope: "admin", scope: "manage" });
    }
    // Other outcomes are a shop's to set.
    assert.equal((await setStatus(first, { status: "invoice_cancelled" }, manage.token)).status, 200);

    const second = await invoice();
    const paid = await setStatus(second, { status: "invoice_paid", source: "fiber-rpc", details: { by: "accounts" } }, admin.token);
    assert.equal(paid.status, 200);
    const entry = paid.body.status_history.at(-1);
    // The record says it was set by hand, whatever the caller called itself.
    assert.equal(entry.source, "manual");
    assert.deepEqual(entry.details, { by: "accounts", reported_source: "fiber-rpc" });
  });

  // A mock invoice moves no money; the demo's "mark paid" stays open to manage.
  await withResolver({}, async ({ baseUrl, offerId }) => {
    const manage = await makeKey(baseUrl, "manage");
    const id = (await send(baseUrl, "POST", `/offers/${offerId}/invoice`, { amount: "1000", asset: ckb })).body.resolution_id;
    assert.equal((await send(baseUrl, "POST", `/offers/${offerId}/resolutions/${id}/status`, { status: "invoice_paid" }, bearer(manage.token))).status, 200);
  });
});

test("an operator switches an offer off and on, apart from its signed revocation", async () => {
  await withResolver({}, async ({ baseUrl, offerId, offerKeys, offer }) => {
    const manage = await makeKey(baseUrl, "manage");
    const reader = await makeKey(baseUrl, "read");

    const badReason = await send(baseUrl, "POST", `/offers/${offerId}/disable`, { reason: "x".repeat(201) }, bearer(manage.token));
    assert.equal(badReason.body.error.code, "INVALID_REASON");

    const off = await send(baseUrl, "POST", `/offers/${offerId}/disable`, { reason: "lifecycle key lost" }, bearer(manage.token));
    assert.equal(off.status, 200);
    assert.equal(off.body.disabled, true);
    assert.equal(off.body.revoked_at, undefined);
    assert.equal(off.body.operator_disabled.key_name, "manage key");
    assert.equal(off.body.operator_disabled.reason, "lifecycle key lost");

    // A payer is told it is switched off, not revoked, and nothing more.
    const invoice = await send(baseUrl, "POST", `/offers/${offerId}/invoice`, { amount: "1000", asset: ckb });
    assert.equal(invoice.status, 410);
    assert.equal(invoice.body.error.code, "OFFER_DISABLED");
    const check = await send(baseUrl, "POST", `/offers/${offerId}/check`, { amount: "1000", asset: ckb });
    assert.equal(check.body.checks.find((item) => item.id === "offer_state").code, "OFFER_DISABLED");
    const publicView = await send(baseUrl, "GET", `/offers/${offerId}`);
    assert.equal(publicView.body.disabled, true);
    assert.equal(publicView.body.operator_disabled, undefined);
    const status = await send(baseUrl, "GET", `/offers/${offerId}/recurrence-status`, undefined, bearer(reader.token));
    assert.deepEqual([status.body.revoked, status.body.disabled], [false, true]);
    // The merchant sees who and why.
    const operatorView = await send(baseUrl, "GET", `/offers/${offerId}`, undefined, bearer(reader.token));
    assert.equal(operatorView.body.operator_disabled.reason, "lifecycle key lost");
    const listed = await send(baseUrl, "GET", "/offers", undefined, bearer(reader.token));
    assert.equal(listed.body.offers[0].operator_disabled.key_name, "manage key");

    const on = await send(baseUrl, "POST", `/offers/${offerId}/enable`, {}, bearer(manage.token));
    assert.equal(on.body.disabled, false);
    assert.equal(on.body.operator_disabled, undefined);
    assert.equal((await send(baseUrl, "POST", `/offers/${offerId}/invoice`, { amount: "1000", asset: ckb })).status, 201);

    // Switched off, the offer's own key can still revoke it, and then it
    // cannot be switched back on.
    await send(baseUrl, "POST", `/offers/${offerId}/disable`, {}, bearer(manage.token));
    const revocation = createOfferRevocation(offer, offerKeys.privateKeyPem);
    assert.equal((await send(baseUrl, "DELETE", `/offers/${offerId}`, revocation)).status, 200);
    const refused = await send(baseUrl, "POST", `/offers/${offerId}/enable`, {}, bearer(manage.token));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "OFFER_REVOKED");
    const revokedStatus = await send(baseUrl, "GET", `/offers/${offerId}/recurrence-status`, undefined, bearer(reader.token));
    assert.deepEqual([revokedStatus.body.revoked, revokedStatus.body.disabled], [true, true]);
    assert.equal((await send(baseUrl, "POST", `/offers/${offerId}/invoice`, { amount: "1000", asset: ckb })).body.error.code, "OFFER_REVOKED");
  });
});

// ---- helpers -----------------------------------------------------------------

function root() {
  return { "x-api-key": ROOT_KEY };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

async function makeKey(baseUrl, scope, extra = {}) {
  const created = await send(baseUrl, "POST", "/operator/keys", { name: `${scope} key`, scope, ...extra }, root());
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { id: created.body.key.id, token: created.body.token };
}

async function signIn(baseUrl, apiKey) {
  const login = await fetch(`${baseUrl}/operator/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey })
  });
  assert.equal(login.status, 204);
  return login.headers.get("set-cookie").split(";")[0];
}

async function send(baseUrl, method, path, body, headers = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

// A resolver with a root key and one registered offer.
async function withResolver(options, callback) {
  const store = options.store ?? new InMemoryOfferStore();
  const server = createServer({
    store,
    invoiceAdapter: options.invoiceAdapter ?? new MockInvoiceAdapter(),
    apiKey: "apiKey" in options ? options.apiKey : ROOT_KEY,
    topologyClient: false,
    enforceNodeOwnership: false,
    workers: false,
    rateLimitMax: 0,
    logger: options.logger ?? { error() {}, warn() {}, info() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const offerKeys = generateOfferKeyPair();
    const offer = createSignedOffer(
      {
        node_id: `02${"d".repeat(64)}`,
        public_key: offerKeys.publicKeyPem,
        resolver_url: baseUrl,
        description: "Operator keys fixture",
        network: "testnet",
        assets: [ckb],
        amount_min: "1000",
        amount_max: "5000"
      },
      offerKeys.privateKeyPem
    );
    await store.upsertOffer(offer, encodeOffer(offer));
    await callback({ baseUrl, store, server, offerId: offer.offer_id, offer, offerKeys });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
