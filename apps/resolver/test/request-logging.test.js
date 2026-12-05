import assert from "node:assert/strict";
import test from "node:test";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";
import { createServer, InMemoryOfferStore } from "../src/server.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("every response carries a request ID of its own, errors and preflights included", async () => {
  await withResolver({}, async ({ baseUrl }) => {
    const health = await fetch(`${baseUrl}/health`);
    const missing = await fetch(`${baseUrl}/no-such-route`);
    const unknownOffer = await fetch(`${baseUrl}/offers/0x${"a".repeat(64)}/invoice`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{"
    });
    const preflight = await fetch(`${baseUrl}/offers`, { method: "OPTIONS" });
    const page = await fetch(`${baseUrl}/`);

    const ids = [health, missing, unknownOffer, preflight, page].map((response) => response.headers.get("x-request-id"));
    for (const id of ids) assert.match(id, UUID);
    assert.equal(new Set(ids).size, ids.length, "each request gets its own ID");
    assert.equal(missing.status, 404);
    assert.equal(unknownOffer.status, 404);
    // A wallet on another site may read it.
    assert.match(health.headers.get("access-control-expose-headers"), /\bx-request-id\b/);
  });
});

test("a request ID set by a trusted proxy is kept, and one from anyone else is replaced", async () => {
  const presented = "4f1c2b9e8d7a6b5c4d3e2f1a0b9c8d7e";
  await withResolver({ trustedProxyHops: 1 }, async ({ baseUrl }) => {
    assert.equal(await requestIdOf(baseUrl, presented), presented);
    assert.equal(await requestIdOf(baseUrl, "trace-1:a=b+c/d_e.f"), "trace-1:a=b+c/d_e.f");
    // Anything but a plain token of 8 to 128 characters is replaced.
    for (const unusable of ["short", "x".repeat(129), "has space in it", "quote\"inside", "comma,separated,ids"]) {
      assert.match(await requestIdOf(baseUrl, unusable), UUID, unusable);
    }
  });
  // With no trusted proxy, the header is the client's own and is not used.
  await withResolver({ trustedProxyHops: 0 }, async ({ baseUrl }) => {
    assert.match(await requestIdOf(baseUrl, presented), UUID);
  });
});

test("log lines are JSON objects that carry the ID of the request they were written for", async () => {
  const lines = [];
  const logger = { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) };
  await withResolver({ demoMode: true, logger }, async ({ baseUrl }) => {
    const created = await postJson(`${baseUrl}/demo/offers`, { amount: "1000" });
    const invoice = await fetch(`${baseUrl}/offers/${created.body.offer_id}/invoice`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: "1000", asset: { asset_type: "ckb", symbol: "CKB" } })
    });
    assert.equal(invoice.status, 201);
    const requestId = invoice.headers.get("x-request-id");

    const entries = lines.map((line) => JSON.parse(line));
    const resolution = entries.find((entry) => entry.event === "fiber_offer_resolution");
    assert.equal(resolution.request_id, requestId);
    assert.equal(resolution.level, "info");
    assert.equal(resolution.outcome, "invoice_created");
    assert.equal(resolution.offer_id, created.body.offer_id);
    assert.ok(!Number.isNaN(Date.parse(resolution.at)));
    assert.deepEqual(Object.keys(resolution).slice(0, 4), ["at", "level", "event", "request_id"]);
  });
});

test("an unexpected error is logged once, with its stack, under the failed request's ID", async () => {
  const lines = [];
  const store = new InMemoryOfferStore();
  store.listOffersPage = async () => {
    throw Object.assign(new Error("the database went away"), { code: "ECONNRESET" });
  };
  const logger = { info() {}, warn() {}, error: (line) => lines.push(line) };
  await withResolver({ store, logger }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/offers`);
    const body = await response.json();
    assert.equal(response.status, 500);
    // The caller learns nothing about the cause, only the ID to quote.
    assert.equal(body.error.message, "internal server error");

    const errors = lines.map((line) => JSON.parse(line));
    assert.equal(errors.length, 1);
    const [failure] = errors;
    assert.equal(failure.event, "request_failed");
    assert.equal(failure.level, "error");
    assert.equal(failure.status, 500);
    assert.equal(failure.request_id, response.headers.get("x-request-id"));
    assert.equal(failure.error.message, "the database went away");
    assert.equal(failure.error.code, "ECONNRESET");
    assert.match(failure.error.stack, /listOffersPage|the database went away/);
  });
});

test("a failed background pass is logged with its worker and no request ID", async () => {
  const lines = [];
  const store = new InMemoryOfferStore();
  store.pruneStaleReservations = async () => {
    throw new Error("store unavailable");
  };
  const logger = { info() {}, warn() {}, error: (line) => lines.push(line) };
  await withResolver({ store, logger }, async ({ server }) => {
    const result = await server.backgroundWorkers.runSettlementSyncPass();
    assert.equal(result.failed, true);
  });
  const [failure] = lines.map((line) => JSON.parse(line));
  assert.equal(failure.event, "background_pass_failed");
  assert.equal(failure.worker, "settlement_sync");
  assert.equal(failure.error.message, "store unavailable");
  assert.equal("request_id" in failure, false);
});

test("a log line whose fields cannot be written as JSON is still written", async () => {
  const { logEvent } = await import("../src/log.js");
  const lines = [];
  logEvent({ info: (line) => lines.push(line) }, "info", "odd_fields", { amount: 10n });
  const [entry] = lines.map((line) => JSON.parse(line));
  assert.equal(entry.event, "odd_fields");
  assert.equal(entry.unserializable_fields, true);
  // A logger without the level's method is skipped, not an error.
  logEvent({}, "warn", "nowhere");
});

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function requestIdOf(baseUrl, presented) {
  const response = await fetch(`${baseUrl}/health`, { headers: { "x-request-id": presented } });
  await response.arrayBuffer();
  return response.headers.get("x-request-id");
}

async function withResolver(options, callback) {
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    topologyClient: false,
    workers: false,
    logger: { error() {}, info() {}, warn() {} },
    ...options
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await callback({ baseUrl: `http://127.0.0.1:${server.address().port}`, server });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
