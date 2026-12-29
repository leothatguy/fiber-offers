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

test("each API request is logged once by its route pattern, never by its path", async () => {
  const lines = [];
  const logger = { info: (line) => lines.push(line), warn() {}, error() {} };
  let resolutionId;
  await withResolver({ demoMode: true, logger }, async ({ baseUrl }) => {
    const created = await postJson(`${baseUrl}/demo/offers`, { amount: "1000" });
    const invoice = await postJson(`${baseUrl}/offers/${created.body.offer_id}/invoice`, {
      amount: "1000",
      asset: { asset_type: "ckb", symbol: "CKB" }
    });
    resolutionId = invoice.body.resolution_id;
    const read = await fetch(`${baseUrl}/offers/${created.body.offer_id}/resolutions/${resolutionId}`);
    await read.arrayBuffer();
    // Left out unless they fail: pages, preflights and health checks.
    for (const path of ["/", "/health"]) {
      for (const method of ["GET", "HEAD"]) await (await fetch(`${baseUrl}${path}`, { method })).arrayBuffer();
    }
    await (await fetch(`${baseUrl}/offers`, { method: "OPTIONS" })).arrayBuffer();
    // A HEAD is logged as one, under the GET route that answers it.
    await fetch(`${baseUrl}/offers/${created.body.offer_id}`, { method: "HEAD" });
    await (await fetch(`${baseUrl}/no-such-route`)).arrayBuffer();

    const requests = await settledRequestLines(lines, 5);
    assert.deepEqual(
      requests.map(({ method, route, status }) => `${method} ${route} ${status}`),
      [
        "POST POST /demo/offers 201",
        "POST POST /offers/:offerId/invoice 201",
        "GET GET /offers/:offerId/resolutions/:resolutionId 200",
        "HEAD GET /offers/:offerId 200",
        "GET unmatched 404"
      ]
    );
    const readLine = requests[2];
    assert.equal(readLine.request_id, read.headers.get("x-request-id"));
    assert.equal(readLine.level, "info");
    assert.ok(Number.isInteger(readLine.duration_ms) && readLine.duration_ms >= 0);
  });
  // The resolution ID in the path works as a password: no access line holds it.
  assert.ok(resolutionId);
  const accessLines = lines.filter((line) => JSON.parse(line).event === "http_request");
  assert.equal(accessLines.filter((line) => line.includes(resolutionId)).length, 0);
});

test("the access log can be turned off", async () => {
  const lines = [];
  const logger = { info: (line) => lines.push(line), warn() {}, error() {} };
  await withResolver({ accessLog: false, logger }, async ({ baseUrl }) => {
    await (await fetch(`${baseUrl}/no-such-route`)).arrayBuffer();
    await (await fetch(`${baseUrl}/offers`)).arrayBuffer();
  });
  assert.equal(lines.filter((line) => JSON.parse(line).event === "http_request").length, 0);
});

// The line is written when the response closes, which can be just after the
// client has read it.
async function settledRequestLines(lines, expected) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const requests = lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === "http_request");
    if (requests.length >= expected) return requests;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === "http_request");
}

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
