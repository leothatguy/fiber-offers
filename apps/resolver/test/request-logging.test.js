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
