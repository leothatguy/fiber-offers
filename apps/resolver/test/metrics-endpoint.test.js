import assert from "node:assert/strict";
import test from "node:test";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";
import { createServer, InMemoryOfferStore } from "../src/server.js";

const API_KEY = "metrics-test-root-key";
const asset = { asset_type: "ckb", symbol: "CKB" };

test("the metrics need a read key, which Prometheus sends as a bearer token", async () => {
  await withResolver({ apiKey: API_KEY }, async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}/metrics`)).status, 401);
    const key = await postJson(`${baseUrl}/operator/keys`, { name: "prometheus", scope: "read" }, { "x-api-key": API_KEY });
    assert.equal(key.status, 201);

    const response = await fetch(`${baseUrl}/metrics`, { headers: { authorization: `Bearer ${key.body.token}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain; version=0.0.4; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    assert.match(text, /^fiber_offers_resolver_info\{version="\d+\.\d+\.\d+",invoice_mode="mock"\} 1$/m);
    assert.match(text, /^process_start_time_seconds \d+$/m);
  });
});

test("requests are counted and timed by route pattern and status", async () => {
  await withResolver({ demoMode: true }, async ({ baseUrl }) => {
    const created = await postJson(`${baseUrl}/demo/offers`, { amount: "1000" });
    for (let index = 0; index < 2; index += 1) {
      assert.equal((await postJson(`${baseUrl}/offers/${created.body.offer_id}/invoice`, { amount: "1000", asset })).status, 201);
    }
    assert.equal((await postJson(`${baseUrl}/offers/${created.body.offer_id}/invoice`, { amount: "1", asset })).status, 422);
    await (await fetch(`${baseUrl}/no-such-route`)).arrayBuffer();

    const samples = await scrape(baseUrl);
    const invoiceRoute = 'route="POST /offers/:offerId/invoice"';
    assert.equal(samples.get(`fiber_offers_http_requests_total{${invoiceRoute},code="201"}`), 2);
    assert.equal(samples.get(`fiber_offers_http_requests_total{${invoiceRoute},code="422"}`), 1);
    assert.equal(samples.get('fiber_offers_http_requests_total{route="unmatched",code="404"}'), 1);
    assert.equal(samples.get(`fiber_offers_http_request_duration_seconds_count{${invoiceRoute}}`), 3);
    assert.equal(samples.get(`fiber_offers_http_request_duration_seconds_bucket{${invoiceRoute},le="+Inf"}`), 3);
    // No path, and so no offer or resolution ID, becomes a label.
    assert.equal([...samples.keys()].some((name) => name.includes(created.body.offer_id)), false);
  });
});

test("invoice latency and the node's failures are measured per operation and kind", async () => {
  const adapter = new ScriptedAdapter();
  await withResolver({ demoMode: true, invoiceAdapter: adapter }, async ({ baseUrl }) => {
    const created = await postJson(`${baseUrl}/demo/offers`, { amount: "1000" });
    const invoiceUrl = `${baseUrl}/offers/${created.body.offer_id}/invoice`;
    assert.equal((await postJson(invoiceUrl, { amount: "1000", asset })).status, 201);
    adapter.failures.push(Object.assign(new Error("Fiber RPC new_invoice timed out"), { kind: "timeout", code: "FIBER_RPC_TIMEOUT", retryable: true }));
    assert.equal((await postJson(invoiceUrl, { amount: "1000", asset })).status, 503);
    adapter.failures.push(new Error("no type script is registered for this token"));
    assert.ok((await postJson(invoiceUrl, { amount: "1000", asset })).status >= 500);
    // The node cannot be reached when the health check probes it.
    adapter.probeAnswer = { mode: "fiber-rpc", reachable: false, status: "error", error: { code: "FIBER_RPC_UNREACHABLE", kind: "transport" } };
    await (await fetch(`${baseUrl}/health`)).arrayBuffer();

    const samples = await scrape(baseUrl);
    assert.equal(samples.get('fiber_offers_fiber_rpc_duration_seconds_count{operation="create_invoice"}'), 3);
    assert.equal(samples.get('fiber_offers_fiber_rpc_errors_total{operation="create_invoice",kind="timeout"}'), 1);
    assert.equal(samples.get('fiber_offers_fiber_rpc_errors_total{operation="create_invoice",kind="other"}'), 1);
    assert.equal(samples.get('fiber_offers_fiber_rpc_errors_total{operation="probe",kind="transport"}'), 1);
    assert.equal(samples.get('fiber_offers_dependency_up{dependency="invoice_source"}'), 0);
    assert.equal(samples.get('fiber_offers_dependency_up{dependency="store"}'), 1);
  });
});

test("the backlog gauges follow the store, and are left empty when it cannot answer", async () => {
  const lines = [];
  const store = new InMemoryOfferStore();
  let snapshot = {
    open_invoices: 4,
    settlement_lag_seconds: 2.5,
    webhook_deliveries: { due: 3, retry_scheduled: 2, dead: 1 },
    webhook_delivery_lag_seconds: 12
  };
  store.backlogSnapshot = async () => {
    if (!snapshot) throw new Error("the database went away");
    return snapshot;
  };
  const logger = { info() {}, warn() {}, error: (line) => lines.push(JSON.parse(line)) };
  await withResolver({ store, logger }, async ({ baseUrl }) => {
    let samples = await scrape(baseUrl);
    assert.equal(samples.get("fiber_offers_open_invoices"), 4);
    assert.equal(samples.get("fiber_offers_settlement_lag_seconds"), 2.5);
    assert.equal(samples.get('fiber_offers_webhook_deliveries{state="due"}'), 3);
    assert.equal(samples.get('fiber_offers_webhook_deliveries{state="retry_scheduled"}'), 2);
    assert.equal(samples.get('fiber_offers_webhook_deliveries{state="dead"}'), 1);
    assert.equal(samples.get("fiber_offers_webhook_delivery_lag_seconds"), 12);

    snapshot = undefined;
    samples = await scrape(baseUrl);
    for (const name of [
      "fiber_offers_open_invoices",
      "fiber_offers_settlement_lag_seconds",
      'fiber_offers_webhook_deliveries{state="due"}',
      "fiber_offers_webhook_delivery_lag_seconds"
    ]) {
      assert.equal(samples.has(name), false, `${name} kept a stale value`);
    }
    // Everything counted in the process is still served.
    assert.ok(samples.has("fiber_offers_rate_limiter_errors_total"));
    assert.equal(lines.filter((line) => line.event === "metrics_collect_failed").length, 1);
  });
});

test("background passes and rate limiter failures are counted", async () => {
  const store = new InMemoryOfferStore();
  const brokenLimiter = {
    take: async () => {
      throw new Error("redis is down");
    },
    healthCheck: async () => ({ ok: false, backend: "redis" })
  };
  await withResolver({ store, demoMode: true, rateLimiter: brokenLimiter, rateLimitFailOpen: true }, async ({ baseUrl, server }) => {
    await server.backgroundWorkers.runSettlementSyncPass();
    await server.backgroundWorkers.runWebhookDeliveryPass();
    const prune = store.pruneStaleReservations;
    store.pruneStaleReservations = async () => {
      throw new Error("store unavailable");
    };
    await server.backgroundWorkers.runSettlementSyncPass();
    store.pruneStaleReservations = prune;

    // A limited route goes on without its limit, as configured, and is counted.
    const created = await postJson(`${baseUrl}/demo/offers`, { amount: "1000" });
    assert.equal((await postJson(`${baseUrl}/offers/${created.body.offer_id}/invoice`, { amount: "1000", asset })).status, 201);

    const samples = await scrape(baseUrl);
    assert.equal(samples.get('fiber_offers_background_passes_total{worker="settlement_sync",outcome="ok"}'), 1);
    assert.equal(samples.get('fiber_offers_background_passes_total{worker="settlement_sync",outcome="failed"}'), 1);
    assert.equal(samples.get('fiber_offers_background_passes_total{worker="webhook_delivery",outcome="ok"}'), 1);
    assert.equal(samples.get("fiber_offers_rate_limiter_errors_total"), 1);
    assert.equal(samples.get('fiber_offers_dependency_up{dependency="rate_limiter"}'), 0);
  });
});

test("a node that does not answer its health check does not hold up a scrape", async () => {
  const adapter = new ScriptedAdapter();
  adapter.probeAnswer = new Promise(() => {});
  await withResolver({ invoiceAdapter: adapter }, async ({ baseUrl }) => {
    const started = Date.now();
    const samples = await scrape(baseUrl);
    const waited = Date.now() - started;
    assert.ok(waited >= 1900 && waited < 5000, `the scrape took ${waited} ms`);
    // Never checked yet, so not reported, rather than reported up.
    assert.equal(samples.has('fiber_offers_dependency_up{dependency="invoice_source"}'), false);
    assert.equal(samples.get("fiber_offers_open_invoices"), 0);
  });
});

// A mock node whose next invoice requests fail with the queued errors, and
// whose probe gives `probeAnswer` when one is set.
test("the node's inbound liquidity is a gauge per asset, beside its minimum", async () => {
  const adapter = new ScriptedAdapter();
  adapter.probeAnswer = reachableNode({
    inbound: [
      { asset: "CKB", channels: 2, total: "105000000000", largest: "90000000000" },
      { asset: "RUSD", type_script_hash: "0x" + "ab".repeat(32), channels: 1, total: "1000", largest: "1000" }
    ],
    inbound_minimum: { asset: "CKB", ok: true, total: "105000000000", minimum: "20000000000" }
  });
  await withResolver({ invoiceAdapter: adapter }, async ({ baseUrl }) => {
    const samples = await scrape(baseUrl);
    assert.equal(samples.get('fiber_offers_fiber_ready_channels{asset="CKB"}'), 2);
    assert.equal(samples.get('fiber_offers_fiber_inbound_liquidity{asset="CKB"}'), 105000000000);
    assert.equal(samples.get('fiber_offers_fiber_inbound_liquidity_largest_channel{asset="CKB"}'), 90000000000);
    assert.equal(samples.get('fiber_offers_fiber_inbound_liquidity_minimum{asset="CKB"}'), 20000000000);
    assert.equal(samples.get('fiber_offers_fiber_inbound_liquidity{asset="RUSD"}'), 1000);
    assert.equal(samples.has('fiber_offers_fiber_inbound_liquidity_minimum{asset="RUSD"}'), false);
  });
});

test("a node with no channel reports no CKB inbound; one that cannot be asked reports nothing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const adapter = new ScriptedAdapter();
  adapter.probeAnswer = reachableNode({ inbound: [] });
  await withResolver({ invoiceAdapter: adapter }, async ({ baseUrl }) => {
    let samples = await scrape(baseUrl);
    assert.equal(samples.get('fiber_offers_fiber_ready_channels{asset="CKB"}'), 0);
    assert.equal(samples.get('fiber_offers_fiber_inbound_liquidity{asset="CKB"}'), 0);
    assert.equal(samples.has('fiber_offers_fiber_inbound_liquidity_minimum{asset="CKB"}'), false);

    adapter.probeAnswer = { mode: "fiber-rpc", reachable: false, status: "error", error: { code: "FIBER_RPC_UNREACHABLE", kind: "transport" } };
    t.mock.timers.tick(10_000);
    samples = await scrape(baseUrl);
    assert.equal([...samples.keys()].some((name) => name.startsWith("fiber_offers_fiber_inbound_liquidity")), false);
  });
});

test("inbound liquidity under the minimum is logged once when it falls and once when it recovers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const lines = [];
  const capture = (line) => lines.push(JSON.parse(line));
  const adapter = new ScriptedAdapter();
  const minimumAt = (total) =>
    reachableNode({
      inbound: [{ asset: "CKB", channels: 1, total, largest: total }],
      inbound_minimum: { asset: "CKB", ok: BigInt(total) >= 20_000_000_000n, total, minimum: "20000000000" }
    });
  const check = async (total) => {
    adapter.probeAnswer = minimumAt(total);
    t.mock.timers.tick(10_000);
    await (await fetch(`${baseUrlOf.value}/health`)).arrayBuffer();
  };
  const baseUrlOf = {};
  await withResolver({ invoiceAdapter: adapter, logger: { info: capture, warn: capture, error() {} } }, async ({ baseUrl }) => {
    baseUrlOf.value = baseUrl;
    await check("90000000000"); // above: nothing to say on the first check
    await check("15000000000"); // falls under
    await check("10000000000"); // still under: said already
    await check("20000000000"); // back at the minimum
    await check("30000000000");
  });

  const events = lines.filter((line) => line.event?.startsWith("inbound_liquidity"));
  assert.deepEqual(
    events.map(({ level, event, asset, inbound_ckb, minimum_ckb }) => ({ level, event, asset, inbound_ckb, minimum_ckb })),
    [
      { level: "warn", event: "inbound_liquidity_low", asset: "CKB", inbound_ckb: "150", minimum_ckb: "200" },
      { level: "info", event: "inbound_liquidity_restored", asset: "CKB", inbound_ckb: "200", minimum_ckb: "200" }
    ]
  );
});

function reachableNode(fields) {
  return { mode: "fiber-rpc", configured: true, reachable: true, status: "ok", node: { pubkey: "02merchant" }, ...fields };
}

class ScriptedAdapter extends MockInvoiceAdapter {
  constructor() {
    super();
    this.failures = [];
    this.probeAnswer = undefined;
  }

  async createInvoice(input) {
    const failure = this.failures.shift();
    if (failure) throw failure;
    return super.createInvoice(input);
  }

  async probe() {
    return this.probeAnswer ?? super.probe();
  }
}

// Every sample line, by its name and labels.
async function scrape(baseUrl, headers = {}) {
  const response = await fetch(`${baseUrl}/metrics`, { headers });
  assert.equal(response.status, 200);
  const samples = new Map();
  for (const line of (await response.text()).split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const space = line.lastIndexOf(" ");
    samples.set(line.slice(0, space), Number(line.slice(space + 1)));
  }
  return samples;
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function withResolver(options, callback) {
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: new MockInvoiceAdapter(),
    topologyClient: false,
    workers: false,
    rateLimitMax: 0,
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
