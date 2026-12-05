import { readFileSync } from "node:fs";
import { MetricsRegistry } from "./metrics.js";

// What the resolver measures, served at GET /metrics (see "Metrics" in
// docs/deployment.md). Counters and histograms are this process's own since it
// started; the gauges read from the store are the same on every replica.

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// How a call to the Fiber node failed, as the shared RPC client classifies it
// (packages/sdk/src/fiber-rpc.js). "other" is a failure outside the call
// itself, such as a token offer with no registered type script.
const RPC_ERROR_KINDS = new Set(["transport", "timeout", "http", "rpc", "invalid_response"]);

export function createResolverMetrics({ invoiceMode }) {
  const registry = new MetricsRegistry();

  registry
    .gauge("fiber_offers_resolver_info", "The resolver's version and invoice mode. Always 1.", ["version", "invoice_mode"])
    .set({ version: VERSION, invoice_mode: invoiceMode }, 1);
  registry
    .gauge("process_start_time_seconds", "When this process started, in seconds since the Unix epoch.")
    .set({}, Math.round(Date.now() / 1000 - process.uptime()));

  const httpRequests = registry.counter(
    "fiber_offers_http_requests_total",
    "Requests answered, by route pattern and status code (aborted when the client left before an answer).",
    ["route", "code"]
  );
  const httpDuration = registry.histogram(
    "fiber_offers_http_request_duration_seconds",
    "Time to answer a request, by route pattern.",
    ["route"]
  );
  const rpcDuration = registry.histogram(
    "fiber_offers_fiber_rpc_duration_seconds",
    "Time the merchant's Fiber node took, by operation: create_invoice (the invoice latency), sync_invoice and probe.",
    ["operation"]
  );
  const rpcErrors = registry.counter(
    "fiber_offers_fiber_rpc_errors_total",
    "Failed calls to the merchant's Fiber node, by operation and kind: timeout, transport, http, rpc, invalid_response or other.",
    ["operation", "kind"]
  );
  const rateLimiterErrors = registry.counter(
    "fiber_offers_rate_limiter_errors_total",
    "Times the rate limiter's store (Redis) could not be asked."
  );
  const passes = registry.counter(
    "fiber_offers_background_passes_total",
    "Settlement and webhook passes this process ran, by outcome.",
    ["worker", "outcome"]
  );
  const dependencyUp = registry.gauge(
    "fiber_offers_dependency_up",
    "Whether a dependency passed its last health check: 1 or 0.",
    ["dependency"]
  );
  const readyChannels = registry.gauge(
    "fiber_offers_fiber_ready_channels",
    "The merchant node's ready, enabled channels, by asset (CKB, or a token's name or type script hash).",
    ["asset"]
  );
  const inbound = registry.gauge(
    "fiber_offers_fiber_inbound_liquidity",
    "What the merchant's node can receive over those channels, by asset, in the asset's smallest unit (shannons for CKB).",
    ["asset"]
  );
  const largestInbound = registry.gauge(
    "fiber_offers_fiber_inbound_liquidity_largest_channel",
    "What the merchant's node can receive over its best single channel, by asset: the largest payment one path can bring.",
    ["asset"]
  );
  const inboundMinimum = registry.gauge(
    "fiber_offers_fiber_inbound_liquidity_minimum",
    "FIBER_MIN_INBOUND_CKB in shannons, when it is set.",
    ["asset"]
  );
  const openInvoices = registry.gauge("fiber_offers_open_invoices", "Invoices issued and still awaiting an outcome.");
  const settlementLag = registry.gauge(
    "fiber_offers_settlement_lag_seconds",
    "How long the open invoice asked about longest ago has gone without the node being asked. 0 when none is open."
  );
  const deliveries = registry.gauge(
    "fiber_offers_webhook_deliveries",
    "Webhook deliveries not yet made, by state: due, retry_scheduled or dead (given up on).",
    ["state"]
  );
  const deliveryLag = registry.gauge(
    "fiber_offers_webhook_delivery_lag_seconds",
    "How long the delivery due longest has been due. 0 when none is due."
  );

  return {
    registry,

    requestAnswered(route, code, seconds) {
      httpRequests.inc({ route, code });
      httpDuration.observe({ route }, seconds);
    },

    // Runs one call to the Fiber node, timing it and counting it if it fails.
    // `failureOf` finds a failure in an answer that reports one instead of
    // throwing, as the probe does.
    async nodeCall(operation, call, failureOf = () => undefined) {
      const startedAt = performance.now();
      try {
        const result = await call();
        const failure = failureOf(result);
        if (failure) rpcErrors.inc({ operation, kind: kindOf(failure) });
        return result;
      } catch (error) {
        rpcErrors.inc({ operation, kind: kindOf(error) });
        throw error;
      } finally {
        rpcDuration.observe({ operation }, (performance.now() - startedAt) / 1000);
      }
    },

    rateLimiterFailed() {
      rateLimiterErrors.inc();
    },

    passFinished(worker, ok) {
      passes.inc({ worker, outcome: ok ? "ok" : "failed" });
    },

    // From the health check's answer: { store: { ok }, rate_limiter: ..., invoice_source: ... }.
    setDependencies(dependencies) {
      dependencyUp.clear();
      for (const [name, status] of Object.entries(dependencies ?? {})) {
        dependencyUp.set({ dependency: name }, status?.ok ? 1 : 0);
      }
    },

    // From the health check's invoice_source: its per-asset `inbound` and
    // `inbound_minimum`. A check that did not see the channels leaves these
    // gauges without a sample rather than with an old one.
    setInboundLiquidity(source) {
      for (const gauge of [readyChannels, inbound, largestInbound, inboundMinimum]) gauge.clear();
      if (!Array.isArray(source?.inbound)) return;
      for (const entry of source.inbound) {
        readyChannels.set({ asset: entry.asset }, entry.channels);
        inbound.set({ asset: entry.asset }, Number(entry.total));
        largestInbound.set({ asset: entry.asset }, Number(entry.largest));
      }
      // No CKB channel is no CKB inbound, which the minimum must be compared with.
      if (!source.inbound.some((entry) => entry.asset === "CKB")) {
        readyChannels.set({ asset: "CKB" }, 0);
        inbound.set({ asset: "CKB" }, 0);
        largestInbound.set({ asset: "CKB" }, 0);
      }
      if (source.inbound_minimum) inboundMinimum.set({ asset: "CKB" }, Number(source.inbound_minimum.minimum));
    },

    // From the store's backlogSnapshot(); undefined when it could not be read,
    // which leaves these gauges without a sample rather than with an old one.
    setBacklog(snapshot) {
      for (const gauge of [openInvoices, settlementLag, deliveries, deliveryLag]) gauge.clear();
      if (!snapshot) return;
      openInvoices.set({}, snapshot.open_invoices);
      settlementLag.set({}, snapshot.settlement_lag_seconds);
      for (const [state, count] of Object.entries(snapshot.webhook_deliveries)) deliveries.set({ state }, count);
      deliveryLag.set({}, snapshot.webhook_delivery_lag_seconds);
    }
  };
}

function kindOf(error) {
  return RPC_ERROR_KINDS.has(error?.kind) ? error.kind : "other";
}
