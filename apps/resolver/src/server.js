import { createServer as createHttpServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzePaymentReadiness, FiberTopologyClient } from "../../../packages/sdk/src/index.js";
import {
  createOfferProof,
  createSignedOffer,
  decodeOffer,
  encodeOffer,
  FiberOfferError,
  generateOfferKeyPair,
  OFFER_LIMITS,
  validateResolutionRequest,
  verifyOffer,
  verifyOfferRevocation,
  verifyRecurrenceRequest
} from "../../../packages/protocol/src/index.js";
import { createInvoiceAdapter } from "./invoice-adapter.js";
import { classifyInvoiceFailure } from "./invoice-errors.js";
import { formatCkb } from "./inbound-liquidity.js";
import { logError, logEvent } from "./log.js";
import { CONTENT_TYPE as METRICS_CONTENT_TYPE } from "./metrics.js";
import { PostgresOfferStore } from "./postgres-store.js";
import { assertProductionConfiguration } from "./production-guard.js";
import { renderOfferQrSvg } from "./qr.js";
import { RedisRateLimiter } from "./redis-rate-limiter.js";
import { requestIdFor, withRequestId } from "./request-id.js";
import { createResolverMetrics } from "./resolver-metrics.js";
import {
  assertSingleUseCapacity,
  canTransition,
  countedResolutions,
  isConsumed,
  PUBLIC_RESOLUTION_STATUSES,
  recurrenceReservation,
  resolutionUnderCheck,
  subscriptionStatus,
  TERMINAL_RESOLUTION_STATUSES
} from "./resolution-rules.js";
import {
  CredentialMemory,
  ENV_KEY_ID,
  ENV_KEY_NAME,
  envKeyFingerprint,
  KEY_NAME,
  keyUsable,
  newApiKeyToken,
  newSessionToken,
  parseApiKeyToken,
  parseCookies,
  parseSessionToken,
  presentedKey,
  safeSecretEqual,
  sameOriginRequest,
  SCOPES,
  scopeAllows,
  sessionCookieHeader,
  sessionCookieName
} from "./operator-auth.js";
import { InMemoryOfferStore, JsonOfferStore, normalizeUsername, offerUnavailable } from "./store.js";
import { deliverWebhookEvent } from "./webhook-delivery.js";
import { assertWebhookUrlAllowed } from "./webhook-target.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const defaultStaticRoot = resolve(currentDir, "../../demo/public");
// The files of the protocol package that the demo page loads as they are: the
// form of a subscription proof and the canonical serializer under it. They are
// served at the path they have in the repository, so the page's relative
// import names the same files in a browser as in the tests.
const protocolSourceRoot = resolve(currentDir, "../../../packages/protocol/src");
const PROTOCOL_PAGE_MODULES = new Set(["recurrence-proof.js", "canonical.js", "errors.js"]);
const PROTOCOL_PAGE_PREFIX = "/packages/protocol/src/";
const defaultDataPath = resolve(currentDir, "../data/offers.json");
const maxJsonBytes = 1024 * 1024;
const resolutionStatuses = new Set(PUBLIC_RESOLUTION_STATUSES);
const terminalResolutionStatuses = new Set(TERMINAL_RESOLUTION_STATUSES);
// Statuses that say money arrived.
const PAYMENT_STATUSES = new Set(["invoice_received", "invoice_paid"]);
const webhookSubscriptionEventTypes = new Set([
  "invoice.created",
  "invoice.received",
  "invoice.paid",
  "invoice.expired",
  "invoice.failed",
  "invoice.cancelled"
]);
const webhookEventTypes = new Set([...webhookSubscriptionEventTypes, "webhook.test"]);
// A client that presents this many credentials that do not check out within a
// rate-limit window is not looked up again until the window ends.
const authFailureLimit = 20;
// The demo webhook inbox keeps the most recent deliveries only.
const demoInboxLimits = { entries: 50, entryBytes: 64 * 1024, totalBytes: 512 * 1024 };
// How long one dependency probe answers /health, so anonymous health checks
// cannot be used to hammer the Fiber node, the database or Redis.
const healthCacheMs = 5000;

export { InMemoryOfferStore, JsonOfferStore, PostgresOfferStore, createRateLimiter as createMemoryRateLimiter };

// The store the environment configures: PostgreSQL when DATABASE_URL is set,
// the JSON file otherwise. Also used by rotate-secrets.js, so the rotation
// command always works on the store the resolver itself would open.
export function createStoreFromEnv(env = process.env, options = {}) {
  const encryption = {
    encryptionKey: options.encryptionKey ?? env.RESOLVER_SECRET_ENCRYPTION_KEY,
    // Still accepted for reading while secrets are re-encrypted under a new key.
    previousEncryptionKey: options.previousEncryptionKey ?? env.RESOLVER_SECRET_ENCRYPTION_KEY_PREVIOUS
  };
  return env.DATABASE_URL
    ? new PostgresOfferStore({
        connectionString: env.DATABASE_URL,
        maxConnections: env.DATABASE_POOL_MAX,
        ...encryption
      })
    : new JsonOfferStore(options.dataPath ?? env.RESOLVER_DATA_PATH ?? defaultDataPath, encryption);
}

export function createServer(options = {}) {
  const store = options.store ?? createStoreFromEnv(process.env, options);
  const invoiceAdapter = options.invoiceAdapter ?? createInvoiceAdapter(process.env);
  const staticRoot = options.staticRoot ?? defaultStaticRoot;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const apiKey = options.apiKey ?? process.env.RESOLVER_API_KEY;
  const logger = options.logger ?? console;
  // Demo mode switches on everything that exists for the public demo and has no
  // place on a merchant's resolver: the /demo routes, operator access for every
  // visitor, and route checks on the operator's payer node for anonymous callers.
  const demoMode = options.demoMode ?? booleanEnv(process.env.RESOLVER_DEMO_MODE);
  const publicOperatorAccessRequested =
    options.publicOperatorAccess ?? booleanEnv(process.env.RESOLVER_PUBLIC_OPERATOR_ACCESS);
  if (publicOperatorAccessRequested && !demoMode) {
    logEvent(logger, "warn", "setting_ignored", {
      setting: "RESOLVER_PUBLIC_OPERATOR_ACCESS",
      message: "RESOLVER_PUBLIC_OPERATOR_ACCESS is ignored because RESOLVER_DEMO_MODE is not enabled"
    });
  }
  const publicOperatorAccess = Boolean(demoMode && publicOperatorAccessRequested);
  const operatorSessionTtlSeconds = positiveInteger(
    options.operatorSessionTtlSeconds ?? process.env.RESOLVER_ADMIN_SESSION_TTL_SECONDS,
    28800
  );
  const topologyClient = options.topologyClient ?? createTopologyClientFromEnv(process.env, fetchImpl);
  const demoWebhookInbox = { entries: [], sizes: [], bytes: 0, sequence: 0 };
  const publicOrigin = normalizePublicOrigin(options.publicOrigin ?? process.env.RESOLVER_PUBLIC_URL);
  // The merchant's other resolvers, on the same node and store, that offers
  // made here list as fallbacks (specification 2.8).
  const fallbackResolverUrls = normalizeFallbackResolverUrls(
    options.fallbackResolverUrls ?? process.env.RESOLVER_FALLBACK_URLS,
    publicOrigin
  );
  // How many reverse proxies this resolver sits behind. Forwarding headers are
  // believed only from that many trusted hops; with 0 they are ignored.
  const trustedProxyHops = positiveInteger(
    options.trustedProxyHops ?? process.env.RESOLVER_TRUSTED_PROXY_HOPS,
    0
  );
  const webhookDeliveryTimeoutMs = positiveInteger(
    options.webhookDeliveryTimeoutMs ?? process.env.RESOLVER_WEBHOOK_TIMEOUT_MS,
    10000
  );
  const metrics = createResolverMetrics({ invoiceMode: invoiceAdapter.mode ?? "custom" });
  const context = {
    store,
    invoiceAdapter,
    metrics,
    staticRoot,
    fetchImpl,
    apiKey,
    demoMode,
    publicOperatorAccess,
    operatorSessionTtlSeconds,
    topologyClient,
    demoWebhookInbox,
    logger,
    publicOrigin,
    fallbackResolverUrls,
    trustedProxyHops,
    rateLimitFailOpen:
      options.rateLimitFailOpen ??
      (process.env.RESOLVER_RATE_LIMIT_FAIL_OPEN === undefined
        ? true
        : booleanEnv(process.env.RESOLVER_RATE_LIMIT_FAIL_OPEN)),
    webhookDeliveryTimeoutMs,
    // One log line per request answered; RESOLVER_ACCESS_LOG=false turns it off.
    accessLog:
      options.accessLog ??
      (process.env.RESOLVER_ACCESS_LOG === undefined ? true : booleanEnv(process.env.RESOLVER_ACCESS_LOG)),
    // A DNS lookup to use for webhook targets in place of the system's (tests).
    webhookLookup: options.webhookLookup,
    allowPrivateWebhookTargets:
      options.allowPrivateWebhookTargets ??
      (process.env.RESOLVER_ALLOW_PRIVATE_WEBHOOKS === undefined
        ? process.env.NODE_ENV !== "production"
        : booleanEnv(process.env.RESOLVER_ALLOW_PRIVATE_WEBHOOKS)),
    rateLimiter: options.rateLimiter ?? (process.env.REDIS_URL
      ? new RedisRateLimiter({
          url: process.env.REDIS_URL,
          prefix: process.env.REDIS_KEY_PREFIX ?? "fiber-offers",
          windowMs: positiveInteger(options.rateLimitWindowMs ?? process.env.RESOLVER_RATE_LIMIT_WINDOW_MS, 60000),
          max: positiveInteger(options.rateLimitMax ?? process.env.RESOLVER_RATE_LIMIT_MAX, 120)
        })
      : createRateLimiter({
      windowMs: positiveInteger(options.rateLimitWindowMs ?? process.env.RESOLVER_RATE_LIMIT_WINDOW_MS, 60000),
      max: positiveInteger(options.rateLimitMax ?? process.env.RESOLVER_RATE_LIMIT_MAX, 120)
        })),
    // Public reads (an offer, a resolution, a receipt, a Fiber Address) get a
    // looser limit than requests that do work: five times as many by default.
    readRateLimitMax: positiveInteger(
      options.readRateLimitMax ?? process.env.RESOLVER_READ_RATE_LIMIT_MAX,
      positiveInteger(options.rateLimitMax ?? process.env.RESOLVER_RATE_LIMIT_MAX, 120) * 5
    ),
    enforceNodeOwnership: options.enforceNodeOwnership ?? invoiceAdapter.mode === "fiber-rpc",
    invoiceLocks: new Map(),
    // Client address -> until when credentials it has not shown to be good
    // are not looked up.
    authFailureBlocks: new Map(),
    credentialMemory: new CredentialMemory()
  };
  const backgroundWorkers = createBackgroundWorkers(context, {
    ...backgroundWorkerOptionsFromEnv(process.env),
    ...(options.workers === true ? { enabled: true } : options.workers === false ? { enabled: false } : (options.workers ?? {}))
  });
  context.backgroundWorkers = backgroundWorkers;
  // Read at each scrape of GET /metrics: the dependencies' health and what
  // waits in the store. A store that cannot answer leaves its gauges empty.
  metrics.registry.beforeRender(async () => {
    const dependencies = await dependencyHealthForMetrics(context);
    metrics.setDependencies(dependencies);
    metrics.setInboundLiquidity(dependencies?.invoice_source);
    try {
      metrics.setBacklog(await store.backlogSnapshot?.());
    } catch (error) {
      metrics.setBacklog(undefined);
      logError(logger, error, { event: "metrics_collect_failed" });
    }
  });

  const server = createHttpServer((request, response) => {
    // Sent back on every response, errors included, so a caller can quote it.
    const requestId = requestIdFor(request, context);
    response.setHeader("x-request-id", requestId);
    observeWhenAnswered(request, response, context, requestId);
    return withRequestId(requestId, async () => {
      try {
        await handleRequest(request, response, context);
      } catch (error) {
        sendError(response, error, logger);
      }
    });
  });

  server.store = store;
  server.invoiceAdapter = invoiceAdapter;
  server.metrics = metrics;
  server.demoMode = demoMode;
  server.publicOperatorAccess = publicOperatorAccess;
  server.backgroundWorkers = backgroundWorkers;
  server.startBackgroundWorkers = () => backgroundWorkers.start();
  server.stopBackgroundWorkers = () => backgroundWorkers.stop();
  // Stops the workers, lets a pass that is already running finish, then closes
  // the rate limiter and the store. Runs once however it is reached.
  let resourcesClosed;
  const closeResources = () =>
    (resourcesClosed ??= (async () => {
      backgroundWorkers.stop();
      await backgroundWorkers.idle();
      const results = await Promise.allSettled([context.rateLimiter.close?.(), store.close?.()]);
      for (const result of results) {
        if (result.status === "rejected") logError(logger, result.reason, { event: "shutdown_failed" });
      }
    })());
  server.on("close", closeResources);

  // Graceful stop: take no new connections, let requests in progress finish
  // (for at most `timeoutMs`), then close everything behind them.
  server.shutdown = async ({ timeoutMs = 8000 } = {}) => {
    backgroundWorkers.stop();
    const closed = new Promise((resolveClosed) => server.close(() => resolveClosed()));
    // A connection that is idle now, or becomes idle when its request ends, is
    // closed; one still waiting on a response is left to finish.
    const sweep = setInterval(() => server.closeIdleConnections(), 50);
    const deadline = setTimeout(() => server.closeAllConnections(), timeoutMs);
    server.closeIdleConnections();
    try {
      await closed;
    } finally {
      clearInterval(sweep);
      clearTimeout(deadline);
    }
    await closeResources();
  };
  if (backgroundWorkers.enabled) backgroundWorkers.start();
  return server;
}

// ---- Routes ----------------------------------------------------------------
//
// Every HTTP route is declared in ROUTES with who may call it. The dispatcher
// enforces that before the handler runs, so a handler cannot forget the check,
// and apps/resolver/test/route-access.test.js fails when a route is added
// without its access being stated there too.
//
//   access "public"    anyone: the payment path itself, or a read addressed by
//                      an ID only its holder knows
//   access "read"      a key or session with at least that scope (see
//   access "manage"    operator-auth.js): read for the merchant's own records,
//   access "admin"     manage to change them, admin for keys and sessions
//   demo: true         the route exists only when RESOLVER_DEMO_MODE=true
//   query              the route applies only when this query parameter is given
//   offer: true        `:offerId` must name a stored offer (404 otherwise)
//   rateLimit          per-client limit, applied before anything is looked up;
//                      with `reads`, the looser limit for reads

const PATH_PARAMETERS = {
  offerId: "0x[0-9a-f]{64}",
  resolutionId: "res_[a-z0-9-]+",
  webhookId: "wh_[a-z0-9-]+",
  eventId: "evt_[a-z0-9-]+",
  username: "[^/]+",
  format: "json|csv",
  keyId: "key_(?:env|[a-z2-7]{16})"
};

const ROUTES = [
  route("GET", "/health", { access: "public" }, getHealth),
  route("GET", "/diagnostics", { access: "read" }, async ({ response, context }) => {
    sendJson(response, 200, await createDiagnostics(context));
  }),
  route("GET", "/topology", { access: "read" }, async ({ response, context }) => {
    sendJson(response, 200, await createTopologyReport(context));
  }),
  // For Prometheus and the collectors that read its format, with a read key.
  route("GET", "/metrics", { access: "read" }, async ({ response, context }) => {
    const body = await context.metrics.registry.render();
    response.writeHead(200, { "content-type": METRICS_CONTENT_TYPE, "cache-control": "no-store" });
    response.end(body);
  }),

  route("GET", "/operator/session", { access: "public" }, getOperatorSession),
  route("POST", "/operator/session", { access: "public" }, loginOperator),
  // Any key or session may end its own session.
  route("DELETE", "/operator/session", { access: "read" }, logoutOperator),
  route("DELETE", "/operator/sessions", { access: "admin" }, endOperatorSessions),
  route("GET", "/operator/keys", { access: "admin" }, listApiKeys),
  route("POST", "/operator/keys", { access: "admin" }, createApiKey),
  route("DELETE", "/operator/keys/:keyId", { access: "admin" }, revokeApiKey),

  route("POST", "/demo/offers", { access: "manage", demo: true }, async ({ request, response, context, origin }) => {
    const body = await readJsonBody(request);
    sendJson(response, 201, await createDemoOffer(body, origin, context));
  }),
  route("POST", "/demo/webhook-receiver", { access: "public", demo: true }, receiveDemoWebhook),
  route("GET", "/demo/webhook-receiver", { access: "read", demo: true }, ({ response, context }) => {
    sendJson(response, 200, { received: context.demoWebhookInbox.entries });
  }),

  route("GET", "/offers", { access: "read" }, listOffers),
  route("POST", "/offers", { access: "manage" }, registerOffer),
  route("POST", "/fiber-addresses", { access: "manage" }, bindFiberAddress),
  route(
    "GET",
    "/.well-known/fiberoffer/:username",
    { access: "public", rateLimit: { scope: "address-read", reads: true } },
    lookupFiberAddress
  ),

  route("GET", "/offers/:offerId", { access: "public", offer: true, rateLimit: { scope: "offer-read", reads: true } }, async ({ request, response, context, entry, origin }) => {
    const username = await context.store.getUsernameForOffer(entry.offer.offer_id);
    sendJson(response, 200, offerResponse(entry, origin, username, { operator: await isOperator(request, context) }));
  }),
  // The merchant's own switch, apart from the signed revocation below: the
  // offer takes no invoice requests until it is switched on again.
  route("POST", "/offers/:offerId/disable", { access: "manage", offer: true }, disableOffer),
  route("POST", "/offers/:offerId/enable", { access: "manage", offer: true }, enableOffer),
  // Revocation carries its own proof: a signature by the offer's key.
  route(
    "DELETE",
    "/offers/:offerId",
    { access: "public", offer: true, rateLimit: { scope: "offer-revoke" } },
    revokeOffer
  ),
  route(
    "GET",
    "/offers/:offerId/qr.svg",
    { access: "public", offer: true, rateLimit: { scope: "offer-qr" } },
    async ({ response, entry, origin, url }) => {
      const qr = await renderOfferQrSvg(entry, origin, url.searchParams.get("payload") ?? "link");
      sendSvg(response, 200, qr.svg);
    }
  ),
  route(
    "POST",
    "/offers/:offerId/check",
    { access: "public", offer: true, rateLimit: { scope: "offer-check" } },
    checkOffer
  ),
  route(
    "POST",
    "/offers/:offerId/invoice",
    { access: "public", offer: true, rateLimit: { scope: "invoice-create" } },
    async ({ request, response, context, entry, origin }) => {
      const body = await readJsonBody(request);
      const idempotencyKey = invoiceRequestIdempotencyKey(request, body);
      const result = await resolveInvoice(entry, body, context, origin, { idempotencyKey });
      sendJson(response, result.idempotent_replay ? 200 : 201, result);
    }
  ),
  // Where one subscription stands, for its payer: the subscription ID is derived
  // from a key only that payer holds. The same path without it is the summary
  // across every subscriber, which is the merchant's.
  route(
    "GET",
    "/offers/:offerId/recurrence-status",
    { access: "public", offer: true, query: "approval_id", rateLimit: { scope: "recurrence-status" } },
    async ({ response, context, url, entry, origin }) => {
      const approvalId = url.searchParams.get("approval_id");
      // The payer asks which cycle to request next. Bring the subscription's
      // open invoice up to date first, so a payment the node has already seen
      // is counted. If the node cannot be asked, answer from what is stored.
      await settleOpenResolutions(context, entry, origin, approvalId).catch(() => {});
      sendJson(response, 200, await recurrenceStatus(entry, context.store, approvalId));
    }
  ),
  route(
    "GET",
    "/offers/:offerId/recurrence-status",
    { access: "read", offer: true },
    async ({ response, context, entry }) => {
      sendJson(response, 200, await recurrenceStatus(entry, context.store));
    }
  ),

  // One resolution and its receipt are addressed by the resolution ID, which
  // only the payer who requested that invoice (and the merchant) holds.
  route(
    "GET",
    "/offers/:offerId/resolutions/:resolutionId",
    { access: "public", offer: true, rateLimit: { scope: "resolution-read", reads: true } },
    async ({ response, context, params, origin }) => {
      const resolution = await storedResolution(context, params);
      sendJson(response, 200, publicResolution(resolution, origin, params.offerId));
    }
  ),
  route(
    "GET",
    "/offers/:offerId/resolutions/:resolutionId/receipt.json",
    { access: "public", offer: true, rateLimit: { scope: "receipt-read", reads: true } },
    async ({ response, context, params, entry, origin }) => {
      const resolution = await storedResolution(context, params);
      sendJson(response, 200, receiptResponse(entry, resolution, origin));
    }
  ),

  // The offer ID is in every payment link, so anything listing an offer's
  // payments is the merchant's payment history and needs operator access.
  route(
    "GET",
    "/offers/:offerId/resolutions",
    { access: "read", offer: true },
    async ({ response, context, params, origin, url }) => {
      const page = await context.store.listResolutionsPage(params.offerId, pageOptions(url, "asc"));
      sendJson(response, 200, {
        offer_id: params.offerId,
        resolutions: page.items.map((resolution) => publicResolution(resolution, origin, params.offerId)),
        ...nextCursor(page)
      });
    }
  ),
  route(
    "GET",
    "/offers/:offerId/reconciliation.:format",
    { access: "read", offer: true },
    async ({ response, context, params, origin, url }) => {
      if (params.format === "csv") {
        // The export is the whole history, read and sent a page at a time.
        await sendReconciliationCsv(response, context.store, params.offerId, origin);
        return;
      }
      sendJson(response, 200, await createReconciliationReport(context.store, params.offerId, origin, pageOptions(url, "asc")));
    }
  ),
  route(
    "POST",
    "/offers/:offerId/resolutions/sync",
    { access: "manage", offer: true },
    async ({ request, response, context, params, origin }) => {
      const body = await readJsonBody(request);
      const result = await syncOfferResolutions(context, params.offerId, origin, {
        includeTerminal: Boolean(body.include_terminal)
      });
      sendJson(response, 200, result);
    }
  ),
  route(
    "POST",
    "/offers/:offerId/resolutions/:resolutionId/sync",
    { access: "manage", offer: true },
    async ({ response, context, params, origin }) => {
      sendJson(
        response,
        200,
        await syncResolutionFromInvoiceSource(context, params.offerId, params.resolutionId, origin)
      );
    }
  ),
  route(
    "POST",
    "/offers/:offerId/resolutions/:resolutionId/status",
    { access: "manage", offer: true },
    async ({ request, response, context, params, origin }) => {
      const body = await readJsonBody(request);
      const resolution = await updateResolutionStatus(context, params.offerId, params.resolutionId, body, origin, {
        operator: await operatorOf(request, context)
      });
      sendJson(response, 200, publicResolution(resolution, origin, params.offerId));
    }
  ),

  route(
    "GET",
    "/offers/:offerId/webhooks",
    { access: "read", offer: true },
    async ({ response, context, params }) => {
      sendJson(response, 200, {
        offer_id: params.offerId,
        webhooks: (await context.store.listWebhooks(params.offerId)).map((webhook) => publicWebhook(webhook))
      });
    }
  ),
  route(
    "POST",
    "/offers/:offerId/webhooks",
    { access: "manage", offer: true },
    async ({ request, response, context, params }) => {
      const body = await readJsonBody(request);
      const webhook = await context.store.addWebhook(params.offerId, normalizeWebhookInput(body, context));
      sendJson(response, 201, publicWebhook(webhook, { includeSecret: true }));
    }
  ),
  route(
    "PATCH",
    "/offers/:offerId/webhooks/:webhookId",
    { access: "manage", offer: true },
    async ({ request, response, context, params }) => {
      await storedWebhook(context, params);
      const body = await readJsonBody(request);
      const updated = await context.store.updateWebhook(
        params.offerId,
        params.webhookId,
        normalizeWebhookUpdate(body, context)
      );
      sendJson(response, 200, publicWebhook(updated));
    }
  ),
  route(
    "DELETE",
    "/offers/:offerId/webhooks/:webhookId",
    { access: "manage", offer: true },
    async ({ response, context, params }) => {
      await storedWebhook(context, params);
      await context.store.deleteWebhook(params.offerId, params.webhookId);
      sendJson(response, 200, { offer_id: params.offerId, webhook_id: params.webhookId, deleted: true });
    }
  ),
  route(
    "POST",
    "/offers/:offerId/webhooks/:webhookId/rotate-secret",
    { access: "manage", offer: true },
    async ({ response, context, params }) => {
      await storedWebhook(context, params);
      const updated = await context.store.updateWebhook(params.offerId, params.webhookId, {
        secret: createWebhookSigningSecret()
      });
      sendJson(response, 200, publicWebhook(updated, { includeSecret: true }));
    }
  ),
  route("POST", "/offers/:offerId/webhooks/:webhookId/test", { access: "manage", offer: true }, sendTestWebhook),
  route(
    "GET",
    "/offers/:offerId/webhook-events",
    { access: "read", offer: true },
    async ({ response, context, params, url }) => {
      const page = await context.store.listWebhookEventsPage(params.offerId, pageOptions(url, "asc"));
      sendJson(response, 200, {
        offer_id: params.offerId,
        events: page.items.map(publicWebhookEvent),
        ...nextCursor(page)
      });
    }
  ),
  route("POST", "/offers/:offerId/webhook-events/deliver", { access: "manage", offer: true }, deliverWebhookEvents),
  route(
    "POST",
    "/offers/:offerId/webhook-events/:eventId/deliver",
    { access: "manage", offer: true },
    deliverWebhookEvents
  )
];

// The route table without its handlers, for the access test and for documentation.
export function describeRoutes() {
  return ROUTES.map((route) => ({
    method: route.method,
    path: routePath(route),
    access: route.access,
    demo: route.demo
  }));
}

// A route's path pattern, with the query parameter that narrows it.
function routePath({ path, query }) {
  return query ? `${path}?${query}=:${query}` : path;
}

function route(method, path, options, handler) {
  const names = [];
  const source = path
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([a-zA-Z]+)/g, (_match, name) => {
      if (!PATH_PARAMETERS[name]) throw new Error(`route ${path} uses an unknown parameter :${name}`);
      names.push(name);
      return `(${PATH_PARAMETERS[name]})`;
    });
  if (options.access !== "public" && !SCOPES.includes(options.access)) {
    throw new Error(`route ${method} ${path} must declare access as "public" or one of ${SCOPES.join(", ")}`);
  }
  return {
    method,
    path,
    access: options.access,
    demo: Boolean(options.demo),
    offer: Boolean(options.offer),
    rateLimit: options.rateLimit,
    query: options.query,
    pattern: new RegExp(`^${source}$`),
    names,
    handler
  };
}

// The first route that fits wins, so a route narrowed by `query` is listed
// before the same path without it.
function matchRoute(method, url) {
  for (const candidate of ROUTES) {
    if (candidate.method !== method) continue;
    if (candidate.query && !url.searchParams.get(candidate.query)) continue;
    const match = candidate.pattern.exec(url.pathname);
    if (!match) continue;
    const params = {};
    candidate.names.forEach((name, index) => {
      params[name] = match[index + 1];
    });
    return { route: candidate, params };
  }
  return undefined;
}

async function handleRequest(request, response, context) {
  // Decided once per request from configuration and trusted hops, so no later
  // code reads a forwarding header a client could have set.
  request.resolverOrigin = resolveRequestOrigin(request, context);
  request.clientAddress = resolveClientAddress(request, context);
  setCorsHeaders(response);
  setSecurityHeaders(response, request);
  if (request.method === "OPTIONS") {
    request.routeLabel = "preflight";
    response.writeHead(204);
    response.end();
    return;
  }

  let url;
  try {
    url = new URL(request.url, requestOrigin(request));
  } catch {
    throw httpError(400, "INVALID_HOST", "request host header is invalid");
  }
  // HEAD asks for what GET would answer, without the body: it takes the same
  // route, with the same access and rate limit, and Node leaves the body out.
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (method === "GET" && (await serveStatic(url.pathname, request, response, context.staticRoot))) {
    return;
  }

  const matched = matchRoute(method, url);
  // On a resolver that is not in demo mode, a demo route does not exist.
  if (!matched || (matched.route.demo && !context.demoMode)) {
    throw httpError(404, "NOT_FOUND", "route was not found");
  }

  const { route: selected, params } = matched;
  request.routeLabel = `${selected.method} ${routePath(selected)}`;
  if (sessionCookieOf(request) && (await operatorOf(request, context)).stale_cookie) {
    response.setHeader("set-cookie", sessionCookieHeader("", 0, isSecureRequest(request)));
  }
  const operator = selected.access === "public" ? undefined : await requireScope(request, context, selected.access);
  if (selected.rateLimit?.reads) {
    // A read is limited loosely, and not at all for the operator, whose
    // backend reads resolutions as fast as webhooks announce them.
    if (!(await isOperator(request, context))) {
      await enforceRateLimit(request, context, selected.rateLimit.scope, { max: context.readRateLimitMax });
    }
  } else if (selected.rateLimit) {
    await enforceRateLimit(request, context, selected.rateLimit.scope, { max: selected.rateLimit.max });
  }

  const call = { request, response, context, url, params, origin: requestOrigin(request) };
  if (selected.offer) {
    call.entry = await context.store.getOffer(params.offerId);
    if (!call.entry) throw httpError(404, "OFFER_NOT_FOUND", "offer_id was not found");
  }
  await selected.handler(call);
  // Every change an operator makes is logged with the key that made it.
  if (operator && method !== "GET") {
    logOperatorAction(context, request, operator, `${selected.method} ${selected.path}`, {
      params,
      status: response.statusCode
    });
  }
}

// Anyone may ask whether the resolver is up. Which dependency is down, and the
// node behind it, are told to operators only.
async function getHealth({ request, response, context }) {
  const dependencies = await cachedDependencyHealth(context);
  const ok = Object.values(dependencies).every((dependency) => dependency.ok);
  const body = {
    ok,
    service: "fiber-offers-resolver",
    invoice_mode: context.invoiceAdapter.mode
  };
  if (await isOperator(request, context)) {
    Object.assign(body, {
      auth_required: Boolean(context.apiKey),
      demo_mode: context.demoMode,
      public_operator_access: Boolean(context.apiKey && context.publicOperatorAccess),
      dependencies
    });
  }
  sendJson(response, ok ? 200 : 503, body);
}

// Whether the caller is signed in, and with which key and scope.
async function getOperatorSession({ request, response, context }) {
  const operator = await operatorOf(request, context);
  sendJson(response, 200, {
    auth_required: operator.authRequired,
    authenticated: Boolean(operator.scope),
    scope: operator.scope ?? null,
    key: operator.key_id ? { id: operator.key_id, name: operator.key_name } : null,
    public_operator_access: operator.via === "public",
    demo_mode: context.demoMode
  });
}

// Opens a session for the browser workspace with RESOLVER_API_KEY or a named
// key. The session has that key's scope and lasts while the key does.
async function loginOperator({ request, response, context }) {
  if (!context.apiKey) {
    sendJson(response, 200, { authenticated: true, auth_required: false });
    return;
  }
  // Each attempt is a guess at a key.
  await enforceRateLimit(request, context, "operator-login", { max: 10 });
  const body = await readJsonBody(request);
  const operator = await identifyKey(context, body.api_key);
  if (!operator) throw httpError(401, "UNAUTHORIZED", "valid API key is required");

  const session = newSessionToken();
  const ttl = context.operatorSessionTtlSeconds;
  await context.store.createOperatorSession({
    id: session.id,
    key_id: operator.key_id,
    key_fingerprint: operator.key_id === ENV_KEY_ID ? envKeyFingerprint(context.apiKey, session.id) : undefined,
    secret_hash: session.secret_hash,
    expires_at: new Date(Date.now() + ttl * 1000).toISOString()
  });
  context.credentialMemory.rememberValid(CredentialMemory.fingerprint("session", session.value));
  logOperatorAction(context, request, operator, "session.opened", { session_id: session.id });
  response.writeHead(204, {
    "cache-control": "no-store",
    "set-cookie": sessionCookieHeader(session.value, ttl, isSecureRequest(request))
  });
  response.end();
}

async function logoutOperator({ request, response, context }) {
  const operator = await operatorOf(request, context);
  if (operator.session_id) await context.store.revokeOperatorSession(operator.session_id);
  response.writeHead(204, {
    "cache-control": "no-store",
    "set-cookie": sessionCookieHeader("", 0, isSecureRequest(request))
  });
  response.end();
}

// Ends every session still open, the caller's own included.
async function endOperatorSessions({ request, response, context }) {
  const ended = await context.store.revokeOperatorSessions();
  response.setHeader("set-cookie", sessionCookieHeader("", 0, isSecureRequest(request)));
  sendJson(response, 200, { ended });
}

// RESOLVER_API_KEY is listed too, so the list shows every key that works.
async function listApiKeys({ response, context }) {
  const stored = await context.store.listApiKeys();
  sendJson(response, 200, {
    keys: [
      ...(context.apiKey ? [{ id: ENV_KEY_ID, name: ENV_KEY_NAME, scope: "admin", from_environment: true }] : []),
      ...stored.map((key) => ({ ...key, usable: keyUsable(key) }))
    ]
  });
}

// The new key is in the answer once and never again: only its hash is kept.
async function createApiKey({ request, response, context }) {
  if (!context.apiKey) {
    // Without RESOLVER_API_KEY every caller is the operator, so the first
    // caller would choose the keys. Keys are made once a root key is set.
    throw httpError(409, "AUTH_NOT_CONFIGURED", "set RESOLVER_API_KEY before making named keys");
  }
  const body = await readJsonBody(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!KEY_NAME.test(name)) {
    throw httpError(400, "INVALID_KEY_NAME", "name must be 1-64 characters: letters, numbers, space, dot, underscore or dash, starting with a letter or number");
  }
  if (!SCOPES.includes(body.scope)) {
    throw httpError(400, "INVALID_KEY_SCOPE", `scope must be one of ${SCOPES.join(", ")}`, { supported_scopes: SCOPES });
  }
  let expiresAt;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    const time = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
    if (!Number.isFinite(time) || time <= Date.now()) {
      throw httpError(400, "INVALID_KEY_EXPIRY", "expires_at must be a date and time in the future");
    }
    expiresAt = new Date(time).toISOString();
  }
  const operator = await operatorOf(request, context);
  const token = newApiKeyToken();
  const key = await context.store.createApiKey({
    id: token.id,
    name,
    scope: body.scope,
    secret_hash: token.secret_hash,
    created_by: operator.key_id,
    expires_at: expiresAt
  });
  sendJson(response, 201, { key, token: token.token });
}

// A revoked key stops working on every replica at once, and so do the
// sessions opened with it.
async function revokeApiKey({ request, response, context, params }) {
  if (params.keyId === ENV_KEY_ID) {
    throw httpError(409, "ENV_KEY_NOT_REVOCABLE", "RESOLVER_API_KEY is replaced by changing it on every replica");
  }
  const operator = await operatorOf(request, context);
  const key = await context.store.revokeApiKey(params.keyId, { revokedBy: operator.key_id });
  sendJson(response, 200, { key: { ...key, usable: false } });
}

async function disableOffer({ request, response, context, params, origin }) {
  const body = await readJsonBody(request);
  if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 200)) {
    throw httpError(400, "INVALID_REASON", "reason must be text of at most 200 characters");
  }
  const operator = await operatorOf(request, context);
  const entry = await context.store.disableOffer(params.offerId, {
    key_id: operator.key_id,
    key_name: operator.key_name,
    reason: body.reason || undefined
  });
  const username = await context.store.getUsernameForOffer(params.offerId);
  sendJson(response, 200, offerResponse(entry, origin, username, { operator: await isOperator(request, context) }));
}

async function enableOffer({ request, response, context, params, origin }) {
  const entry = await context.store.enableOffer(params.offerId);
  const username = await context.store.getUsernameForOffer(params.offerId);
  sendJson(response, 200, offerResponse(entry, origin, username, { operator: await isOperator(request, context) }));
}

// The demo page points its sample webhook here. Entries are trimmed to what
// the page shows, and the inbox is bounded by count and by size.
async function receiveDemoWebhook({ request, response, context }) {
  const body = await readJsonBody(request, demoInboxLimits.entryBytes);
  const inbox = context.demoWebhookInbox;
  inbox.sequence += 1;
  const entry = {
    id: `demo_inbox_${inbox.sequence}`,
    received_at: new Date().toISOString(),
    signed: typeof request.headers["x-fiber-offers-signature"] === "string",
    body
  };
  const bytes = Buffer.byteLength(JSON.stringify(entry));
  inbox.entries.push(entry);
  inbox.sizes.push(bytes);
  inbox.bytes += bytes;
  while (inbox.entries.length > demoInboxLimits.entries || inbox.bytes > demoInboxLimits.totalBytes) {
    inbox.entries.shift();
    inbox.bytes -= inbox.sizes.shift();
  }
  response.writeHead(204, { "cache-control": "no-store" });
  response.end();
}

async function listOffers({ request, response, context, origin, url }) {
  const page = await context.store.listOffersPage(pageOptions(url, "desc"));
  const names = await context.store.getUsernamesForOffers(page.items.map((entry) => entry.offer.offer_id));
  // A demo's public visitors may read the list, but not who switched an offer off.
  const operator = await isOperator(request, context);
  sendJson(response, 200, {
    offers: page.items.map((entry) => offerListItem(entry, origin, names.get(entry.offer.offer_id), { operator })),
    ...nextCursor(page)
  });
}

// What a list route reads from its query: `limit` (1 to 500, 100 when absent),
// `cursor` (the next_cursor of the page before) and `order` ("asc" or "desc",
// by time of creation).
const PAGE_LIMIT_DEFAULT = 100;
const PAGE_LIMIT_MAX = 500;

function pageOptions(url, defaultOrder) {
  const limitText = url.searchParams.get("limit");
  let limit = PAGE_LIMIT_DEFAULT;
  if (limitText !== null) {
    if (!/^[1-9][0-9]{0,2}$/.test(limitText) || Number(limitText) > PAGE_LIMIT_MAX) {
      throw httpError(400, "INVALID_LIMIT", `limit must be an integer from 1 to ${PAGE_LIMIT_MAX}`);
    }
    limit = Number(limitText);
  }
  const order = url.searchParams.get("order") ?? defaultOrder;
  if (order !== "asc" && order !== "desc") {
    throw httpError(400, "INVALID_ORDER", 'order must be "asc" or "desc"');
  }
  return { limit, order, cursor: url.searchParams.get("cursor") ?? undefined };
}

// next_cursor is present only when another page follows.
function nextCursor(page) {
  return page.next_cursor ? { next_cursor: page.next_cursor } : {};
}

async function registerOffer({ request, response, context, origin }) {
  const body = await readJsonBody(request);
  const { offer, encodedOffer } = submittedOffer(body);
  // A hybrid offer is registered only with its valid post-quantum proof, so
  // that this resolver never serves one a wallet could not verify.
  const pqProof = body.pq_proof ?? undefined;
  const verification = verifyOffer(offer, { pqProof });
  if (!verification.ok) {
    throw httpError(400, verification.code, verification.message);
  }

  // Registering is rare and its answer is stored, so the node is asked now.
  const ownership = await verifyOfferNodeOwnership(offer, context, { fresh: true });
  await assertOfferAssetsSupported(offer, context);

  const entry = await context.store.upsertOffer(offer, encodedOffer, {
    username: body.username,
    ownership,
    ...(verification.post_quantum ? { pqProof } : {})
  });
  const username = body.username ?? (await context.store.getUsernameForOffer(entry.offer.offer_id));

  sendJson(response, 201, offerResponse(entry, origin, username, { operator: await isOperator(request, context) }));
}

async function bindFiberAddress({ request, response, context, origin }) {
  const body = await readJsonBody(request);
  if (!body.offer_id) throw httpError(400, "MISSING_OFFER_ID", "offer_id is required");

  const binding = await context.store.bindUsername(body.username, body.offer_id);
  sendJson(response, 201, {
    ...binding,
    address: `${binding.username}@${hostOnly(request)}`,
    lookup_url: `${origin}/.well-known/fiberoffer/${binding.username}`
  });
}

async function lookupFiberAddress({ request, response, context, params, origin }) {
  let username;
  try {
    username = decodeURIComponent(params.username);
  } catch {
    // A stray "%" in the path is a malformed name, not a fault of the resolver.
    throw httpError(400, "INVALID_USERNAME", "username is not valid percent-encoding");
  }
  const result = await context.store.getByUsername(username);
  if (!result) throw httpError(404, "FIBER_ADDRESS_NOT_FOUND", "Fiber Address was not found");

  sendJson(response, 200, {
    username: result.username,
    address: `${result.username}@${hostOnly(request)}`,
    ...offerResponse(result.entry, origin, result.username)
  });
}

async function revokeOffer({ request, response, context, params, entry }) {
  const body = await readJsonBody(request);
  const verification = verifyOfferRevocation(entry.offer, body.revocation ?? body);
  if (!verification.ok) throw httpError(400, verification.code, verification.message);
  const revoked = await context.store.revokeOffer(params.offerId, body.revocation ?? body);
  sendJson(response, 200, { offer_id: params.offerId, revoked: true, revoked_at: revoked.revoked_at });
}

async function checkOffer({ request, response, context, entry, origin }) {
  const body = await readJsonBody(request);
  const idempotencyKey = invoiceRequestIdempotencyKey(request, body);
  const result = await checkOfferReadiness(entry, body, context, origin, {
    idempotencyKey,
    // A route check runs on the operator's own payer node and reports its
    // channels, so it is for operators, or for everyone on a demo resolver.
    includeTopology: context.demoMode || (await isOperator(request, context))
  });
  sendJson(response, 200, result);
}

async function sendTestWebhook({ response, context, params }) {
  const webhook = await storedWebhook(context, params);
  if (webhook.disabled) throw httpError(409, "WEBHOOK_DISABLED", "resume this webhook before sending a test event");
  const event = await context.store.addWebhookEvent(
    params.offerId,
    {
      type: "webhook.test",
      payload: {
        offer_id: params.offerId,
        webhook_id: params.webhookId,
        message: "Fiber Offers webhook test"
      }
    },
    { webhookIds: [params.webhookId] }
  );
  const delivery = await drainWebhookEvents(context, params.offerId, { eventId: event.id });
  sendJson(response, 200, { event_id: event.id, ...delivery });
}

async function deliverWebhookEvents({ request, response, context, params }) {
  const body = await readJsonBody(request);
  const result = await drainWebhookEvents(context, params.offerId, {
    eventId: params.eventId,
    retryFailed: Boolean(body.retry_failed)
  });
  sendJson(response, 200, result);
}

async function storedResolution(context, params) {
  const resolution = await context.store.getResolution(params.offerId, params.resolutionId);
  if (!resolution) throw httpError(404, "RESOLUTION_NOT_FOUND", "resolution_id was not found");
  return resolution;
}

async function storedWebhook(context, params) {
  const webhook = await context.store.getWebhook(params.offerId, params.webhookId);
  if (!webhook) throw httpError(404, "WEBHOOK_NOT_FOUND", "webhook subscription was not found");
  return webhook;
}

async function createDemoOffer(body, origin, context) {
  // A hybrid key, Ed25519 and ML-DSA-65 (specification 2.9), unless the
  // request asks for a classical offer with post_quantum: false.
  const keys = generateOfferKeyPair({ postQuantum: body.post_quantum !== false });
  const username = optionalUsername(body.username);
  const assets = body.assets ?? [{ asset_type: body.asset_type ?? "ckb", symbol: body.symbol ?? "CKB" }];
  const pricing = demoOfferPricing(body);
  const nodeIdentity = await configuredNodeIdentity(context, { fresh: true });
  const resolverUrl = body.resolver_url ?? origin;
  // The other resolvers configured here, except the one this offer names
  // first. A list given in the request is left as it is, for the protocol
  // package to accept or refuse.
  const fallbacks =
    body.fallback_resolvers !== undefined
      ? body.fallback_resolvers
      : (context.fallbackResolverUrls ?? []).filter((url) => resolverAddress(url) !== resolverAddress(resolverUrl));
  const offer = createSignedOffer(
    {
      node_id: nodeIdentity?.node_id ?? body.node_id ?? demoNodeId(),
      public_key: keys.publicKeyPem,
      resolver_url: resolverUrl,
      ...(Array.isArray(fallbacks) && fallbacks.length === 0 ? {} : { extensions: { fallback_resolvers: fallbacks } }),
      description: body.description ?? "Demo merchant offer",
      network: body.network ?? nodeIdentity?.network ?? "testnet",
      assets,
      amount_min: pricing.amount_min,
      amount_max: pricing.amount_max,
      expiry: body.expiry,
      single_use: Boolean(body.single_use ?? false),
      recurrence: body.recurrence,
      metadata: {
        demo: true,
        ...(body.metadata ?? {}),
        pricing_type: pricing.type
      }
    },
    keys.privateKeyPem
  );
  const encodedOffer = encodeOffer(offer);
  const pqProof = offer.extensions?.pq_key ? createOfferProof(offer, keys.privateKeyPem) : undefined;
  const ownership = await verifyOfferNodeOwnership(offer, context);
  await assertOfferAssetsSupported(offer, context);
  const entry = await context.store.upsertOffer(offer, encodedOffer, { username, ownership, pqProof });

  return {
    ...offerResponse(entry, origin, username),
    public_key_pem: keys.publicKeyPem,
    offer_private_key_pem: keys.privateKeyPem
  };
}

function demoOfferPricing(body) {
  const requestedType = body.pricing_type;
  const fixedAmount = body.amount ?? body.amount_min ?? body.amount_max ?? "1000";

  if (requestedType === "fixed" || (requestedType === undefined && body.amount !== undefined)) {
    return { type: "fixed", amount_min: fixedAmount, amount_max: fixedAmount };
  }

  if (requestedType === "open") {
    return { type: "open", amount_min: body.amount_min ?? body.amount ?? "1000", amount_max: undefined };
  }

  if (requestedType === "range") {
    return {
      type: "range",
      amount_min: body.amount_min ?? "1000",
      amount_max: body.amount_max ?? "1000000"
    };
  }

  if (requestedType !== undefined) {
    throw new FiberOfferError("pricing_type must be fixed, open, or range", "INVALID_PRICING_TYPE");
  }

  const amountMin = body.amount_min ?? "1000";
  const amountMax = body.amount_max ?? "1000000";
  return {
    type: String(amountMin) === String(amountMax) ? "fixed" : "range",
    amount_min: amountMin,
    amount_max: amountMax
  };
}

async function resolveInvoice(entry, body, context, origin, options = {}) {
  return withOfferInvoiceLock(context, entry.offer.offer_id, async () => {
    const startedAt = Date.now();
    assertOfferActive(entry);
    // A stored offer can stop passing verification when the rules tighten
    // between versions. That is the offer's fault, not the payer's request.
    const verification = safeVerifyOffer(entry);
    if (!verification.ok) {
      throw httpError(
        409,
        "OFFER_INVALID",
        "this offer does not pass verification and cannot be paid; ask the merchant for a new one",
        { cause_code: verification.code, cause: verification.message, retryable: false }
      );
    }

    await verifyOfferNodeOwnership(entry.offer, context);

    const request = {
      ...validateResolutionRequest(entry.offer, body),
      recurrence_cycle: body?.recurrence_cycle,
      scheduled_for: body?.scheduled_for,
      approval_id: body?.approval_id
    };
    assertSubscriptionProof(entry.offer, body);
    const idempotencyFingerprint = options.idempotencyKey ? invoiceRequestFingerprint(request) : undefined;
    // Whether this offer can issue another invoice depends on what became of
    // the earlier ones, so their outcomes are brought up to date first.
    await settleOpenResolutions(context, entry, origin, request.approval_id);
    const reservation = await context.store.reserveInvoiceAttempt(entry.offer.offer_id, {
      request,
      idempotencyKey: options.idempotencyKey,
      idempotencyFingerprint
    });
    if (reservation.replay) {
      return invoiceResolutionResponse(entry.offer.offer_id, reservation.record, { idempotentReplay: true });
    }

    let invoice;
    try {
      invoice = await context.metrics.nodeCall("create_invoice", () =>
        context.invoiceAdapter.createInvoice({
          offer: entry.offer,
          amount: request.amount,
          asset: request.asset,
          resolutionId: reservation.record.id,
          request: body
        })
      );
    } catch (error) {
      await context.store.abandonInvoiceReservation(entry.offer.offer_id, reservation.record.id).catch(() => {});
      const failure = classifyInvoiceFailure(error);
      logResolution(context.logger, {
        outcome: "failed",
        offer_id: entry.offer.offer_id,
        amount: request.amount,
        asset: request.asset,
        code: failure.cause_code ?? failure.code,
        error_code: failure.code,
        error_kind: error.kind,
        error_message: error.message,
        retryable: failure.retryable,
        duration_ms: Date.now() - startedAt
      });
      if (failure.unclassified) {
        logError(context.logger, error, { event: "invoice_request_failed", offer_id: entry.offer.offer_id });
      }
      throw httpError(failure.status, failure.code, failure.message, {
        ...(failure.details ?? {}),
        retryable: failure.retryable,
        ...(failure.cause_code !== undefined ? { cause_code: failure.cause_code } : {})
      });
    }

    const record = await context.store.finalizeInvoiceReservation(entry.offer.offer_id, reservation.record.id, invoice);
    const webhookEvent = await appendWebhookEvent(context.store, entry.offer.offer_id, "invoice.created", {
      offer_id: entry.offer.offer_id,
      resolution: publicResolution(record, origin, entry.offer.offer_id)
    });

    logResolution(context.logger, {
      outcome: "invoice_created",
      offer_id: entry.offer.offer_id,
      resolution_id: record.id,
      amount: request.amount,
      asset: request.asset,
      invoice_mode: invoice.mode,
      recurrence_cycle: record.recurrence?.cycle,
      duration_ms: Date.now() - startedAt
    });

    return invoiceResolutionResponse(entry.offer.offer_id, record, { webhookEvent });
  });
}

function invoiceResolutionResponse(offerId, record, options = {}) {
  const invoice = record.invoice ?? {};
  return {
    offer_id: offerId,
    resolution_id: record.id,
    status: record.status,
    status_history: record.status_history,
    amount: record.amount,
    asset: record.asset,
    invoice: invoice.invoice,
    payment_request: invoice.payment_request ?? invoice.invoice,
    payment_hash: invoice.payment_hash,
    expires_at: invoice.expires_at,
    invoice_mode: invoice.mode,
    mocked: invoice.mocked,
    recurrence: record.recurrence,
    ...(record.idempotency_key ? { idempotency_key: record.idempotency_key } : {}),
    ...(options.idempotentReplay ? { idempotent_replay: true } : {}),
    ...(options.webhookEvent
      ? {
          webhook_event_id: options.webhookEvent.id,
          webhook_delivery_count: options.webhookEvent.deliveries.length
        }
      : {})
  };
}

function invoiceRequestIdempotencyKey(request, body) {
  const headerValue = request.headers["idempotency-key"];
  const headerKey = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const bodyKey = body?.idempotency_key ?? body?.idempotencyKey;

  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw httpError(400, "IDEMPOTENCY_KEY_MISMATCH", "idempotency key header and body value must match");
  }

  return normalizeIdempotencyKey(headerKey ?? bodyKey);
}

function normalizeIdempotencyKey(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw httpError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "idempotency key must be 1-128 characters using letters, numbers, dot, underscore, colon, or dash"
    );
  }
  return value;
}

function invoiceRequestFingerprint(request) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        amount: request.amount,
        asset: request.asset,
        recurrence_cycle: request.recurrence_cycle,
        scheduled_for: request.scheduled_for,
        approval_id: request.approval_id
      })
    )
    .digest("hex");
}

async function withOfferInvoiceLock(context, offerId, operation) {
  const previous = context.invoiceLocks.get(offerId) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  context.invoiceLocks.set(offerId, tail);

  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (context.invoiceLocks.get(offerId) === tail) context.invoiceLocks.delete(offerId);
  }
}

// An operator (or an external settlement source) sets a resolution's status.
// Saying an invoice was received or paid needs the admin scope, unless the
// invoice is a mock: a manage key is what a shop's backend holds, and a "paid"
// it could set would send a genuine signed webhook for money never received.
// The record says "manual" whatever the caller names as its source.
async function updateResolutionStatus(context, offerId, resolutionId, body, origin, options = {}) {
  const current = await context.store.getResolution(offerId, resolutionId);
  if (!current) throw httpError(404, "RESOLUTION_NOT_FOUND", "resolution_id was not found");

  const nextStatus = normalizeResolutionStatus(body.status);
  const from = current.status ?? "invoice_created";
  if (
    PAYMENT_STATUSES.has(nextStatus) &&
    current.invoice?.mode !== "mock" &&
    options.operator &&
    !scopeAllows(options.operator.scope, "admin")
  ) {
    throw httpError(403, "INSUFFICIENT_SCOPE", "only a key with the admin scope can say an invoice was paid", {
      required_scope: "admin",
      scope: options.operator.scope
    });
  }
  // Repeating the current status changes nothing and announces nothing.
  if (from === nextStatus) return current;
  if (!canTransition(from, nextStatus)) {
    throw httpError(
      409,
      "INVALID_STATUS_TRANSITION",
      terminalResolutionStatuses.has(from)
        ? "terminal resolution status cannot be changed"
        : "resolution status can only move forward",
      { current_status: from, next_status: nextStatus }
    );
  }

  // What the caller names as its source is kept in the details, as its claim.
  let details = body.details;
  if (body.source !== undefined && body.source !== "manual") {
    const plain = details !== null && typeof details === "object" && !Array.isArray(details);
    details = { ...(plain ? details : details === undefined ? {} : { value: details }), reported_source: body.source };
  }
  const result = await applyResolutionTransition(context, offerId, current, nextStatus, origin, {
    source: "manual",
    note: body.note,
    settlement: normalizeSettlement(body),
    details
  });
  if (!result.applied) {
    throw httpError(409, "RESOLUTION_STATUS_CHANGED", "resolution status changed while this update was being applied", {
      current_status: result.record.status
    });
  }
  return result.record;
}

// The one place a resolution changes status. The transition must be allowed by
// the state machine and is applied only if the resolution is still in the
// status the caller saw, so when a manual update, a node sync and a background
// pass race, exactly one of them wins and exactly one webhook event is emitted.
async function applyResolutionTransition(context, offerId, current, nextStatus, origin, update = {}, eventPayload = {}) {
  const from = current.status ?? "invoice_created";
  if (from === nextStatus) return { applied: false, reason: "unchanged", record: current };
  if (!canTransition(from, nextStatus)) return { applied: false, reason: "not_allowed", record: current };

  const { applied, record } = await context.store.transitionResolution(offerId, current.id, {
    ...update,
    from,
    status: nextStatus
  });
  if (!applied) return { applied: false, reason: "lost_race", record };

  const webhookEvent = await appendWebhookEvent(context.store, offerId, webhookEventTypeForStatus(nextStatus), {
    offer_id: offerId,
    resolution: publicResolution(record, origin, offerId),
    ...eventPayload
  });
  return { applied: true, record, webhookEvent, previous_status: from };
}

// `known` is the resolution when the caller has just read it.
async function syncResolutionFromInvoiceSource(context, offerId, resolutionId, origin, known = undefined) {
  const current = known ?? (await context.store.getResolution(offerId, resolutionId));
  if (!current) throw httpError(404, "RESOLUTION_NOT_FOUND", "resolution_id was not found");

  const paymentHash = current.invoice?.payment_hash ?? current.payment_hash;
  if (!paymentHash) {
    throw httpError(409, "MISSING_PAYMENT_HASH", "resolution does not have a payment_hash to sync");
  }

  if (typeof context.invoiceAdapter.syncInvoice !== "function") {
    throw httpError(409, "INVOICE_SYNC_UNSUPPORTED", "configured invoice adapter does not support invoice sync");
  }

  const invoiceSource = await context.metrics.nodeCall("sync_invoice", () => context.invoiceAdapter.syncInvoice(paymentHash));
  const nextStatus = normalizeResolutionStatus(invoiceSource.status);
  const result = await applyResolutionTransition(
    context,
    offerId,
    current,
    nextStatus,
    origin,
    {
      source: "fiber-rpc",
      note: `Fiber invoice status: ${invoiceSource.fiber_status}`,
      settlement: settlementFromInvoiceSync(invoiceSource, nextStatus),
      details: {
        fiber_status: invoiceSource.fiber_status,
        get_invoice_method: invoiceSource.get_invoice_method,
        amount: invoiceSource.amount,
        currency: invoiceSource.currency
      }
    },
    { invoice_source: publicInvoiceSyncSource(invoiceSource) }
  );

  // Nothing to record: the node agrees with the resolver, someone else already
  // recorded the change, or the node reports a status the resolution has
  // already moved past (it never goes backwards).
  if (!result.applied) {
    return {
      offer_id: offerId,
      resolution_id: resolutionId,
      changed: false,
      ...(result.reason === "not_allowed" ? { ignored_status: nextStatus } : {}),
      invoice_source: publicInvoiceSyncSource(invoiceSource),
      resolution: publicResolution(result.record, origin, offerId)
    };
  }

  return {
    offer_id: offerId,
    resolution_id: resolutionId,
    changed: true,
    previous_status: result.previous_status,
    next_status: nextStatus,
    invoice_source: publicInvoiceSyncSource(invoiceSource),
    webhook_event_id: result.webhookEvent.id,
    webhook_delivery_count: result.webhookEvent.deliveries.length,
    resolution: publicResolution(result.record, origin, offerId)
  };
}

// Records the outcome of invoices whose lifetime has run out, so the stored
// status, cap accounting and webhooks all agree with what a reader is shown.
// A live invoice is settled by asking the node, which is the authority on
// whether it expired or was paid at the last moment. A mock invoice has no
// node, so the clock decides.
async function settleOverdueResolutions(context, offerId, origin, records) {
  const now = Date.now();
  let expired = 0;
  for (const record of records) {
    if (!["invoice_created", "invoice_received"].includes(record.status)) continue;
    const expiresAt = Date.parse(record.invoice?.expires_at ?? "");
    if (!Number.isFinite(expiresAt) || expiresAt > now) continue;

    if (canSyncFromInvoiceSource(context, record)) {
      const synced = await syncResolutionFromInvoiceSource(context, offerId, record.id, origin);
      if (synced.changed && synced.next_status === "invoice_expired") expired += 1;
      continue;
    }
    const result = await applyResolutionTransition(context, offerId, record, "invoice_expired", origin, {
      source: "resolver",
      note: "invoice lifetime elapsed",
      expired_at: record.invoice.expires_at
    });
    if (result.applied) expired += 1;
  }
  return expired;
}

// Before deciding whether a limited offer (single-use or recurring) can issue
// another invoice, find out what became of the invoices still open on it: paid
// uses the offer up, expired or cancelled gives the capacity back. A live
// invoice is settled by asking the node; a mock one by the clock. A plain
// reusable offer is not limited by its history, so nothing is asked.
async function settleOpenResolutions(context, entry, origin, approvalId = undefined) {
  if (!entry.offer.single_use && !entry.offer.recurrence) return;
  const offerId = entry.offer.offer_id;
  // A recurring offer is limited per subscription, so only the requesting
  // subscription's invoices matter, however many subscribers the offer has.
  const onlySubscription = entry.offer.recurrence && !entry.offer.single_use;
  // Only the open ones are read, and of a subscription only its own, so the
  // cost does not grow with the offer's history or its number of subscribers.
  const open = (
    await context.store.getOpenResolutions(offerId, onlySubscription && approvalId !== undefined ? { approvalId } : {})
  ).filter((record) => !onlySubscription || record.recurrence?.approval_id === approvalId);
  if (open.length === 0) return;

  const overdue = [];
  for (const record of open) {
    if (!canSyncFromInvoiceSource(context, record)) {
      overdue.push(record);
      continue;
    }
    try {
      await syncResolutionFromInvoiceSource(context, offerId, record.id, origin);
    } catch (error) {
      const failure = classifyInvoiceFailure(error);
      throw httpError(failure.status, failure.code, failure.message, {
        retryable: failure.retryable,
        ...(failure.cause_code !== undefined ? { cause_code: failure.cause_code } : {})
      });
    }
  }
  if (overdue.length > 0) await settleOverdueResolutions(context, offerId, origin, overdue);
}

function canSyncFromInvoiceSource(context, record) {
  return (
    typeof context.invoiceAdapter.syncInvoice === "function" &&
    context.invoiceAdapter.mode !== "mock" &&
    record.invoice?.mocked !== true &&
    Boolean(record.invoice?.payment_hash) &&
    (!record.invoice?.mode || record.invoice.mode === context.invoiceAdapter.mode)
  );
}

async function syncOfferResolutions(context, offerId, origin, options = {}) {
  const resolutions = await context.store.getResolutions(offerId);
  const results = [];

  for (const resolution of resolutions) {
    const status = resolution.status ?? "invoice_created";
    if (!options.includeTerminal && terminalResolutionStatuses.has(status)) {
      results.push({
        resolution_id: resolution.id,
        skipped: true,
        reason: "terminal_status",
        status
      });
      continue;
    }

    const invoiceMode = resolution.invoice?.mode;
    if (resolution.invoice?.mocked === true || (invoiceMode && invoiceMode !== context.invoiceAdapter.mode)) {
      results.push({
        resolution_id: resolution.id,
        skipped: true,
        reason: "invoice_source_mismatch",
        status,
        invoice_mode: invoiceMode ?? "unknown",
        active_invoice_mode: context.invoiceAdapter.mode
      });
      continue;
    }

    if (!resolution.invoice?.payment_hash) {
      results.push({
        resolution_id: resolution.id,
        skipped: true,
        reason: "missing_payment_hash",
        status
      });
      continue;
    }

    try {
      results.push(await syncResolutionFromInvoiceSource(context, offerId, resolution.id, origin));
    } catch (error) {
      results.push({
        resolution_id: resolution.id,
        failed: true,
        status,
        error: {
          code: error.code ?? "INVOICE_SYNC_FAILED",
          message: error.message,
          details: error.details
        }
      });
    }
  }

  return {
    offer_id: offerId,
    checked: resolutions.length,
    changed: results.filter((result) => result.changed).length,
    skipped: results.filter((result) => result.skipped).length,
    failed: results.filter((result) => result.failed).length,
    results
  };
}

async function checkOfferReadiness(entry, body, context, origin, options = {}) {
  const checks = [];
  const verification = safeVerifyOffer(entry);

  const unavailable = offerUnavailable(entry);
  if (unavailable) {
    checks.push(
      failCheck(
        "offer_state",
        unavailable.code === "OFFER_DISABLED" ? "Offer has been switched off by its merchant" : "Offer has been revoked",
        unavailable.code
      )
    );
  } else {
    checks.push(passCheck("offer_state", "Offer is active"));
  }

  checks.push(
    verification.ok
      ? passCheck("signature", "Offer signature is valid")
      : failCheck("signature", verification.message ?? "Offer signature is invalid", verification.code)
  );

  let request;
  if (verification.ok) {
    try {
      request = validateResolutionRequest(entry.offer, body);
      checks.push(passCheck("request", "Amount and asset are accepted by this offer"));
      const assetIssue = await assetSupportIssue(request.asset, context);
      if (assetIssue) checks.push(failCheck("asset_source", assetIssue.message, assetIssue.code));
    } catch (error) {
      checks.push(failCheck("request", error.message, error.code ?? "INVALID_REQUEST"));
    }
  } else {
    checks.push(failCheck("request", "Request cannot be checked until the offer signature is valid", "SIGNATURE_REQUIRED"));
  }

  // Bring earlier invoices up to date first, as the invoice endpoint does, so
  // the two never disagree. If the node cannot be asked, the check carries on
  // with what is stored and says so.
  try {
    await settleOpenResolutions(context, entry, origin, body?.approval_id);
  } catch (error) {
    checks.push(
      warnCheck("settlement", "Earlier invoices could not be brought up to date with the Fiber node", error.code)
    );
  }
  // Only what the rules need is read, never the offer's whole history: a plain
  // reusable offer is not limited by earlier invoices at all, a single-use
  // offer by those that did not end unpaid, a recurring one by those of the
  // requesting subscription.
  const offerId = entry.offer.offer_id;
  const onlySubscription = entry.offer.recurrence && !entry.offer.single_use && body?.approval_id !== undefined;
  const priorResolutions =
    entry.offer.single_use || entry.offer.recurrence
      ? await context.store.getCountedResolutions(offerId, onlySubscription ? { approvalId: body.approval_id } : {})
      : [];
  const suppliedInvoice = invoiceFromReadinessBody(body);
  // The check may be about an invoice this offer already issued (the post-invoice
  // check) or an idempotent retry of an earlier request. Neither is a new use of
  // the offer, so that resolution must not be counted against itself.
  const underCheck = resolutionUnderCheck(
    [
      typeof suppliedInvoice === "string" ? await context.store.findResolutionByInvoice(offerId, suppliedInvoice) : undefined,
      options.idempotencyKey ? await context.store.findResolutionByIdempotencyKey(offerId, options.idempotencyKey) : undefined
    ].filter(Boolean),
    { invoice: suppliedInvoice, idempotencyKey: options.idempotencyKey }
  );
  const current = underCheck?.resolution;

  if (suppliedInvoice) {
    checks.push(
      underCheck?.matched_by === "invoice"
        ? passCheck("invoice_match", "Invoice was issued by this resolver for this offer")
        : warnCheck(
            "invoice_match",
            "Invoice was not issued by this resolver for this offer",
            "INVOICE_NOT_ISSUED_FOR_OFFER"
          )
    );
  }

  let replayAllowed = Boolean(current);
  if (underCheck?.matched_by === "idempotency_key" && request) {
    const fingerprint = invoiceRequestFingerprint({
      ...request,
      recurrence_cycle: body?.recurrence_cycle,
      scheduled_for: body?.scheduled_for,
      approval_id: body?.approval_id
    });
    if (current.idempotency_fingerprint !== fingerprint) {
      replayAllowed = false;
      checks.push(
        failCheck(
          "idempotency",
          "Idempotency key was already used for a different invoice request",
          "IDEMPOTENCY_KEY_REUSED"
        )
      );
    } else {
      checks.push(passCheck("idempotency", "Request replays an invoice this offer already issued"));
    }
  }

  // The same rules the stores apply when reserving an invoice, minus the
  // resolution this check is about.
  const excluding = { excludeId: replayAllowed ? current.id : undefined };
  try {
    assertSingleUseCapacity(entry.offer, priorResolutions, excluding);
    checks.push(
      passCheck(
        "single_use",
        entry.offer.single_use && replayAllowed
          ? "This is the invoice issued for this single-use offer"
          : "Offer can produce another invoice"
      )
    );
  } catch (error) {
    checks.push(failCheck("single_use", error.message, error.code));
  }

  if (entry.offer.recurrence) {
    try {
      assertSubscriptionProof(entry.offer, body);
      checks.push(passCheck("subscription", "Request is signed by the subscription's key"));
    } catch (error) {
      checks.push(failCheck("subscription", error.message, error.code));
    }
    try {
      if (replayAllowed && current.recurrence) {
        assertReplayedRecurrenceCycle(current, body);
      } else if (!suppliedInvoice) {
        recurrenceReservation(entry.offer, { ...body, amount: request?.amount ?? body?.amount }, priorResolutions, excluding);
      }
      checks.push(passCheck("recurrence", "Recurring cycle is within the approved caps"));
    } catch (error) {
      checks.push(failCheck("recurrence", error.message, error.code ?? "RECURRENCE_BLOCKED"));
    }
  }

  checks.push(
    context.invoiceAdapter.mode === "mock"
      ? warnCheck("invoice_source", "Resolver is in mock invoice mode")
      : passCheck("invoice_source", "Resolver is configured for Fiber RPC invoices")
  );

  const topology = options.includeTopology ? await createReadinessTopologyReport(context, body) : undefined;

  return analyzePaymentReadiness({
    offer_id: entry.offer.offer_id,
    amount: request?.amount ?? body?.amount,
    asset: request?.asset ?? body?.asset,
    invoice_mode: context.invoiceAdapter.mode,
    payment_link: paymentLink(entry.offer, origin),
    invoice: invoiceFromReadinessBody(body),
    checks,
    topology
  });
}

async function createReadinessTopologyReport(context, body) {
  if (!context.topologyClient) return undefined;

  const invoice = invoiceFromReadinessBody(body);
  try {
    if (invoice) {
      return await context.topologyClient.checkInvoiceRoute(invoice, paymentRouteOptionsFromBody(body));
    }

    return await context.topologyClient.inspectPair();
  } catch (error) {
    return {
      ok: false,
      configured: true,
      status: "error",
      summary: "Fiber readiness topology check failed.",
      error: {
        code: error.code ?? "FIBER_READINESS_CHECK_FAILED",
        message: error.message,
        details: error.details
      },
      next_actions: ["Check Fiber RPC connectivity and retry the readiness check."]
    };
  }
}

function invoiceFromReadinessBody(body = {}) {
  return body.invoice ?? body.payment_request ?? body.paymentRequest;
}

function paymentRouteOptionsFromBody(body = {}) {
  return cleanUndefined({
    timeoutSeconds: body.timeout_seconds ?? body.timeoutSeconds,
    maxFeeAmount: body.max_fee_amount ?? body.maxFeeAmount,
    maxFeeRate: body.max_fee_rate ?? body.maxFeeRate,
    maxParts: body.max_parts ?? body.maxParts,
    trampolineHops: body.trampoline_hops ?? body.trampolineHops,
    hopHints: body.hop_hints ?? body.hopHints,
    udtTypeScript: body.udt_type_script ?? body.udtTypeScript,
    allowSelfPayment: body.allow_self_payment ?? body.allowSelfPayment,
    customRecords: body.custom_records ?? body.customRecords
  });
}

function publicResolution(record, origin, offerId) {
  const status = effectiveResolutionStatus(record);
  return {
    id: record.id,
    offer_id: offerId,
    status,
    amount: record.amount,
    asset: record.asset,
    invoice: publicInvoice(record.invoice),
    payment_hash: record.invoice?.payment_hash,
    invoice_url: `${origin}/offers/${offerId}/resolutions/${record.id}`,
    receipt_url: `${origin}/offers/${offerId}/resolutions/${record.id}/receipt.json`,
    created_at: record.created_at,
    updated_at: record.updated_at,
    received_at: record.received_at,
    settled_at: record.settled_at,
    expired_at: status === "invoice_expired" ? (record.expired_at ?? record.invoice?.expires_at) : record.expired_at,
    failed_at: record.failed_at,
    cancelled_at: record.cancelled_at,
    settlement: record.settlement,
    recurrence: record.recurrence,
    status_history: record.status_history ?? []
  };
}

// What a payer needs from a stored invoice. The request sent to the Fiber node
// and its raw answer stay in the store.
function publicInvoice(invoice) {
  if (!invoice) return undefined;
  return cleanUndefined({
    mode: invoice.mode,
    invoice: invoice.invoice,
    payment_request: invoice.payment_request,
    payment_hash: invoice.payment_hash,
    expiry_seconds: invoice.expiry_seconds,
    expires_at: invoice.expires_at,
    mocked: invoice.mocked
  });
}

function publicInvoiceSyncSource(invoiceSource) {
  return {
    mode: invoiceSource.mode,
    payment_hash: invoiceSource.payment_hash,
    status: invoiceSource.status,
    fiber_status: invoiceSource.fiber_status,
    get_invoice_method: invoiceSource.get_invoice_method,
    amount: invoiceSource.amount,
    currency: invoiceSource.currency,
    invoice: invoiceSource.invoice,
    raw_result: invoiceSource.raw_result
  };
}

function settlementFromInvoiceSync(invoiceSource, nextStatus) {
  if (nextStatus !== "invoice_paid") return {};

  return {
    settlement_reference: invoiceSource.payment_hash,
    paid_amount: invoiceSource.amount
  };
}

async function appendWebhookEvent(store, offerId, type, payload) {
  if (!webhookEventTypes.has(type)) {
    throw httpError(500, "INVALID_WEBHOOK_EVENT", "internal webhook event type is not supported", { type });
  }

  return store.addWebhookEvent(offerId, {
    type,
    payload
  });
}

function webhookEventTypeForStatus(status) {
  const normalizedStatus = status ?? "invoice_created";
  return `invoice.${normalizedStatus.replace(/^invoice_/, "")}`;
}

function normalizeWebhookInput(body, context) {
  const url = normalizeWebhookUrl(body.url, context);
  const events = normalizeWebhookEvents(body.events);
  const supplied = typeof body.secret === "string" && body.secret.length > 0 ? body.secret : undefined;
  // "enc:" marks a value the store has already encrypted.
  if (supplied?.startsWith("enc:")) {
    throw httpError(400, "INVALID_WEBHOOK_SECRET", "a webhook secret must not start with \"enc:\"");
  }
  return { url, events, secret: supplied ?? createWebhookSigningSecret() };
}

function normalizeWebhookUpdate(body, context) {
  const update = {};
  if (body.url !== undefined) update.url = normalizeWebhookUrl(body.url, context);
  if (body.events !== undefined) update.events = normalizeWebhookEvents(body.events);
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") {
      throw httpError(400, "INVALID_WEBHOOK_STATE", "disabled must be a boolean");
    }
    update.disabled = body.disabled;
  }
  if (Object.keys(update).length === 0) {
    throw httpError(400, "EMPTY_WEBHOOK_UPDATE", "provide url, events, or disabled to update the webhook");
  }
  return update;
}

function createWebhookSigningSecret() {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

function publicWebhook(webhook, options = {}) {
  const { secret, ...publicFields } = webhook;
  return {
    ...publicFields,
    ...(options.includeSecret && secret ? { signing_secret: secret } : {})
  };
}

// Delivery history as recorded. Response bodies were stored by earlier
// versions; they are not returned. Nor is the worker's hold on a delivery.
function publicWebhookEvent(event) {
  return {
    ...event,
    deliveries: (event.deliveries ?? []).map(({ response_body: _body, locked_until: _lease, ...delivery }) => delivery)
  };
}

// An operator's request to deliver one offer's events now, whatever their
// schedule: those never attempted and, with `retryFailed`, those that failed
// or were given up on. Deliveries a worker is making at this moment are left
// to it.
async function drainWebhookEvents(context, offerId, options = {}) {
  if (options.eventId && !(await context.store.getWebhookEvent(offerId, options.eventId))) {
    throw httpError(404, "WEBHOOK_EVENT_NOT_FOUND", "webhook event was not found");
  }

  const policy = context.backgroundWorkers.config;
  const limit = policy.webhookBatchSize;
  const claims = await context.store.claimPendingDeliveries(limit, {
    offerId,
    eventId: options.eventId,
    statuses: options.retryFailed ? ["pending", "failed", "dead"] : ["pending"],
    ignoreSchedule: true,
    leaseMs: webhookLeaseMs(context, policy)
  });
  const deliveries = await mapWithConcurrency(claims, policy.webhookConcurrency, (claim) =>
    attemptWebhookDelivery(context, claim, policy)
  );

  return {
    offer_id: offerId,
    ...webhookDeliveryCounts(deliveries),
    // More were due than one call takes; call again for the rest.
    has_more: claims.length === limit,
    deliveries
  };
}

// Makes one attempt at one claimed delivery and records the outcome, which
// also releases the claim. A failure is retried later, each wait twice the
// last; after `webhookMaxAttempts` attempts the delivery is marked dead and
// left for an operator.
async function attemptWebhookDelivery(context, claim, policy) {
  const { offer_id: offerId, event, delivery, webhook } = claim;
  let outcome;
  if (!webhook || webhook.disabled) {
    // There is nobody to deliver to, and retrying will not change that.
    outcome = { status: "dead", error: { message: "webhook subscription is missing or disabled" } };
  } else {
    outcome = await deliverWebhookEvent(event, webhook, delivery, {
      timeoutMs: context.webhookDeliveryTimeoutMs,
      allowPrivateTargets: context.allowPrivateWebhookTargets,
      lookup: context.webhookLookup
    });
    if (outcome.status === "failed") {
      const attempts = (delivery.attempts ?? 0) + 1;
      if (attempts >= policy.webhookMaxAttempts) outcome = { ...outcome, status: "dead" };
      else outcome = { ...outcome, next_attempt_at: new Date(Date.now() + webhookRetryDelayMs(attempts, policy)).toISOString() };
    }
  }
  const updated = await context.store.updateWebhookDelivery(offerId, event.id, delivery.webhook_id, outcome);
  return publicDeliveryResult(event.id, updated);
}

// How long to wait after the given number of failed attempts: the base delay,
// doubled for each attempt after the first, up to a ceiling. Up to a quarter is
// added at random so that deliveries which failed together do not all come
// back at the same instant.
export function webhookRetryDelayMs(attempts, policy, random = Math.random) {
  const doubled = policy.webhookRetryMinAgeMs * 2 ** Math.min(attempts - 1, 30);
  const delay = Math.min(doubled, policy.webhookRetryMaxDelayMs);
  return Math.round(delay * (1 + random() * 0.25));
}

// A claim must outlast the slowest way through a batch: every delivery ahead
// of it in its lane timing out.
function webhookLeaseMs(context, policy) {
  const lanes = Math.max(1, policy.webhookConcurrency);
  return context.webhookDeliveryTimeoutMs * Math.ceil(policy.webhookBatchSize / lanes) + 30000;
}

function webhookDeliveryCounts(deliveries) {
  const count = (status) => deliveries.filter((delivery) => delivery.status === status).length;
  return {
    attempted: deliveries.length,
    delivered: count("delivered"),
    // Not delivered by this attempt: to be retried, or given up on.
    failed: count("failed") + count("dead"),
    dead: count("dead")
  };
}

// Runs `task` over `items`, at most `concurrency` at a time, and returns the
// results in the order of the items.
async function mapWithConcurrency(items, concurrency, task) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

function publicDeliveryResult(eventId, delivery) {
  return {
    event_id: eventId,
    webhook_id: delivery.webhook_id,
    url: delivery.url,
    status: delivery.status,
    attempts: delivery.attempts,
    response_status: delivery.response_status,
    error: delivery.error,
    next_attempt_at: delivery.next_attempt_at,
    updated_at: delivery.updated_at
  };
}

// Checked here as far as the URL's text allows, so the operator hears about a
// refused target when registering it. The check that counts is made on the
// resolved address at every delivery; see webhook-target.js.
function normalizeWebhookUrl(value, context) {
  if (typeof value !== "string" || value.trim() === "") {
    throw httpError(400, "INVALID_WEBHOOK_URL", "webhook url is required");
  }

  try {
    return assertWebhookUrlAllowed(value, { allowPrivateTargets: context?.allowPrivateWebhookTargets }).toString();
  } catch (error) {
    throw httpError(400, "INVALID_WEBHOOK_URL", "webhook url must be a public HTTP(S) URL", {
      cause: error.message,
      cause_code: error.code
    });
  }
}

function normalizeWebhookEvents(events) {
  if (events === undefined || events === null) return Array.from(webhookSubscriptionEventTypes);
  if (!Array.isArray(events) || events.length === 0) {
    throw httpError(400, "INVALID_WEBHOOK_EVENTS", "events must be a non-empty array");
  }

  const normalized = [...new Set(events.map((event) => String(event).trim()))];
  const invalid = normalized.filter((event) => !webhookSubscriptionEventTypes.has(event));
  if (invalid.length > 0) {
    throw httpError(400, "INVALID_WEBHOOK_EVENTS", "events contains unsupported webhook event types", {
      invalid,
      supported_events: Array.from(webhookSubscriptionEventTypes)
    });
  }

  return normalized;
}

// One page of an offer's payment history, with totals over all of it.
async function createReconciliationReport(store, offerId, origin, options) {
  const [groups, page] = await Promise.all([store.resolutionTotals(offerId), store.listResolutionsPage(offerId, options)]);
  return {
    offer_id: offerId,
    generated_at: new Date().toISOString(),
    totals: reconciliationTotals(groups),
    rows: page.items.map((resolution) => reconciliationRow(publicResolution(resolution, origin, offerId))),
    ...nextCursor(page)
  };
}

function reconciliationRow(resolution) {
  return {
    resolution_id: resolution.id,
    offer_id: resolution.offer_id,
    status: resolution.status,
    amount: resolution.amount,
    asset_type: resolution.asset?.asset_type,
    asset_symbol: resolution.asset?.symbol,
    payment_hash: resolution.payment_hash,
    invoice_mode: resolution.invoice?.mode,
    created_at: resolution.created_at,
    updated_at: resolution.updated_at,
    received_at: resolution.received_at,
    settled_at: resolution.settled_at,
    expired_at: resolution.expired_at,
    failed_at: resolution.failed_at,
    cancelled_at: resolution.cancelled_at,
    settlement_reference: resolution.settlement?.settlement_reference,
    invoice_url: resolution.invoice_url,
    receipt_url: resolution.receipt_url
  };
}

// Totals from the store's counts per status and asset.
function reconciliationTotals(groups) {
  const by_status = {};
  const by_asset = {};
  let resolution_count = 0;

  for (const group of groups) {
    resolution_count += group.count;
    by_status[group.status] = (by_status[group.status] ?? 0) + group.count;

    const assetKey = `${group.asset_type}:${group.asset_symbol}`;
    const asset = by_asset[assetKey] ?? {
      asset_type: group.asset_type,
      asset_symbol: group.asset_symbol,
      resolution_count: 0,
      amount_total: "0",
      statuses: {}
    };
    asset.resolution_count += group.count;
    asset.amount_total = (BigInt(asset.amount_total) + BigInt(group.amount_total)).toString();
    asset.statuses[group.status] = (asset.statuses[group.status] ?? 0) + group.count;
    by_asset[assetKey] = asset;
  }

  return { resolution_count, by_status, by_asset };
}

const RECONCILIATION_CSV_COLUMNS = [
  "resolution_id",
  "offer_id",
  "status",
  "amount",
  "asset_type",
  "asset_symbol",
  "payment_hash",
  "invoice_mode",
  "created_at",
  "updated_at",
  "received_at",
  "settled_at",
  "expired_at",
  "failed_at",
  "cancelled_at",
  "settlement_reference",
  "invoice_url",
  "receipt_url"
];

// Sends an offer's whole payment history as CSV, oldest first. It is read
// from the store and written a page at a time, so the resolver never holds
// more than one page of it.
async function sendReconciliationCsv(response, store, offerId, origin) {
  response.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="fiber-offers-${offerId.slice(2, 10)}.csv"`,
    "cache-control": "no-store"
  });
  // A HEAD gets no rows, so none are read for it.
  if (response.req.method === "HEAD") {
    response.end();
    return;
  }
  response.write(`${RECONCILIATION_CSV_COLUMNS.join(",")}\n`);
  let cursor;
  do {
    const page = await store.listResolutionsPage(offerId, { limit: PAGE_LIMIT_MAX, order: "asc", cursor });
    const lines = page.items.map((resolution) => {
      const row = reconciliationRow(publicResolution(resolution, origin, offerId));
      return RECONCILIATION_CSV_COLUMNS.map((column) => csvEscape(row[column])).join(",");
    });
    // Wait when the client reads more slowly than the store answers.
    if (lines.length > 0 && !response.write(`${lines.join("\n")}\n`)) {
      await waitForDrain(response);
    }
    cursor = page.next_cursor;
  } while (cursor && !response.destroyed);
  if (!response.destroyed) response.end();
}

function waitForDrain(response) {
  if (response.destroyed || response.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      response.off("drain", done);
      response.off("close", done);
      response.off("error", done);
      resolve();
    };
    response.once("drain", done);
    response.once("close", done);
    response.once("error", done);
  });
}

function receiptResponse(entry, record, origin) {
  const resolution = publicResolution(record, origin, entry.offer.offer_id);
  const verification = safeVerifyOffer(entry);

  return {
    receipt_id: resolution.id,
    issued_at: new Date().toISOString(),
    resolver: "fiber-offers-resolver",
    offer: {
      offer_id: entry.offer.offer_id,
      description: entry.offer.description,
      network: entry.offer.network,
      node_id: entry.offer.node_id,
      signature_valid: verification.ok
    },
    payment: {
      status: resolution.status,
      amount: resolution.amount,
      asset: resolution.asset,
      payment_hash: resolution.payment_hash,
      invoice: resolution.invoice?.invoice,
      created_at: resolution.created_at,
      received_at: resolution.received_at,
      settled_at: resolution.settled_at,
      expired_at: resolution.expired_at,
      failed_at: resolution.failed_at,
      cancelled_at: resolution.cancelled_at,
      settlement: resolution.settlement
    },
    links: {
      resolution: resolution.invoice_url,
      receipt: resolution.receipt_url
    },
    status_history: resolution.status_history
  };
}

function csvEscape(value) {
  if (value === undefined || value === null) return "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function effectiveResolutionStatus(record) {
  if (
    ["invoice_created", "invoice_received"].includes(record.status) &&
    record.invoice?.expires_at &&
    Date.now() > Date.parse(record.invoice.expires_at)
  ) {
    return "invoice_expired";
  }

  return record.status ?? "invoice_created";
}

function normalizeResolutionStatus(status) {
  if (typeof status !== "string" || !resolutionStatuses.has(status)) {
    throw httpError(400, "INVALID_RESOLUTION_STATUS", "status must be a supported resolution status", {
      supported_statuses: Array.from(resolutionStatuses)
    });
  }

  return status;
}

function normalizeSettlement(body) {
  const settlement = {};

  for (const key of ["payment_preimage", "settlement_tx_hash", "settlement_reference", "paid_amount"]) {
    if (body[key] !== undefined) settlement[key] = body[key];
  }

  return settlement;
}

async function createDiagnostics(context) {
  const [store, invoice_source] = await Promise.all([
    context.store.summary(),
    probeInvoiceSource(context)
  ]);

  return {
    ok: invoice_source.mode === "mock" || invoice_source.reachable === true,
    service: "fiber-offers-resolver",
    now: new Date().toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    runtime: {
      node: process.version,
      platform: process.platform
    },
    auth_required: Boolean(context.apiKey),
    invoice_mode: context.invoiceAdapter.mode,
    invoice_source,
    workers: context.backgroundWorkers?.status(),
    store
  };
}

async function createTopologyReport(context) {
  if (!context.topologyClient) {
    return {
      ok: false,
      configured: false,
      status: "unconfigured",
      service: "fiber-offers-resolver",
      message: "Optional pair topology is unavailable because PAYER_FIBER_RPC_URL is not configured"
    };
  }

  try {
    return {
      configured: true,
      service: "fiber-offers-resolver",
      now: new Date().toISOString(),
      ...(await context.topologyClient.inspectPair())
    };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      status: "error",
      service: "fiber-offers-resolver",
      now: new Date().toISOString(),
      error: {
        code: error.code ?? "FIBER_TOPOLOGY_REPORT_FAILED",
        message: error.message,
        details: error.details
      }
    };
  }
}

function createBackgroundWorkers(context, options = {}) {
  const config = normalizeBackgroundWorkerOptions(options);
  const state = {
    enabled: config.enabled,
    running: false,
    settlement_sync: workerTaskState(config.settlementSyncIntervalMs),
    webhook_delivery: workerTaskState(config.webhookDeliveryIntervalMs)
  };
  let settlementTimer;
  let webhookTimer;
  let startTimer;

  // Passes in progress, so shutdown can wait for them before closing the store.
  const inFlight = new Set();

  async function runTask(name, fn) {
    const task = state[name];
    if (task.running) return task.last_result ?? { skipped: true, reason: "already_running" };
    const pass = executeTask(name, task, fn);
    inFlight.add(pass);
    try {
      return await pass;
    } finally {
      inFlight.delete(pass);
    }
  }

  async function executeTask(name, task, fn) {
    task.running = true;
    task.last_started_at = new Date().toISOString();
    task.last_error = undefined;

    try {
      const result = await fn();
      task.pass_count += 1;
      context.metrics?.passFinished(name, true);
      task.last_result = result;
      task.last_finished_at = new Date().toISOString();
      return result;
    } catch (error) {
      task.error_count += 1;
      task.last_error = {
        code: error.code ?? "BACKGROUND_WORKER_ERROR",
        message: error.message,
        details: error.details
      };
      task.last_finished_at = new Date().toISOString();
      context.metrics?.passFinished(name, false);
      logError(context.logger, error, { event: "background_pass_failed", worker: name });
      return {
        failed: true,
        error: task.last_error
      };
    } finally {
      task.running = false;
    }
  }

  const workers = {
    enabled: config.enabled,
    // The batch sizes and the retry policy, also used by an operator's
    // request to deliver now.
    config,
    start() {
      if (state.running) return;
      state.running = true;
      if (config.settlementSyncIntervalMs > 0) {
        settlementTimer = setInterval(() => workers.runSettlementSyncPass(), config.settlementSyncIntervalMs);
        settlementTimer.unref?.();
      }
      if (config.webhookDeliveryIntervalMs > 0) {
        webhookTimer = setInterval(() => workers.runWebhookDeliveryPass(), config.webhookDeliveryIntervalMs);
        webhookTimer.unref?.();
      }
      if (config.runOnStart) {
        startTimer = setTimeout(() => workers.runOnce(), 0);
        startTimer.unref?.();
      }
    },
    stop() {
      if (startTimer) clearTimeout(startTimer);
      if (settlementTimer) clearInterval(settlementTimer);
      if (webhookTimer) clearInterval(webhookTimer);
      startTimer = undefined;
      settlementTimer = undefined;
      webhookTimer = undefined;
      state.running = false;
    },
    // Resolves when no pass is running.
    async idle() {
      await Promise.allSettled([...inFlight]);
    },
    status() {
      return {
        enabled: state.enabled,
        running: state.running,
        settlement_sync: publicWorkerTaskState(state.settlement_sync),
        webhook_delivery: publicWorkerTaskState(state.webhook_delivery)
      };
    },
    async runOnce() {
      const [settlement_sync, webhook_delivery] = await Promise.all([
        workers.runSettlementSyncPass(),
        workers.runWebhookDeliveryPass()
      ]);
      return {
        settlement_sync,
        webhook_delivery
      };
    },
    async runSettlementSyncPass() {
      return runTask("settlement_sync", () => runSettlementPass(context, config));
    },
    async runWebhookDeliveryPass() {
      return runTask("webhook_delivery", () => runWebhookPass(context, config));
    }
  };

  return workers;
}

// How many per-item results a pass keeps for diagnostics.
const PASS_RESULTS_KEPT = 50;

// One settlement pass: takes the invoices that still await an outcome, the ones
// asked about longest ago first, a bounded batch at a time, and finds out what
// became of each. It goes on to the next batch while batches come back full and
// the pass has time left, so its cost follows what is open, never the number of
// offers or resolutions stored, and it ends before the next pass is due.
// Another worker running at the same time gets different batches.
async function runSettlementPass(context, config) {
  const prunedReservations = await context.store.pruneStaleReservations();
  const origins = new Map();
  const originFor = async (offerId) => {
    if (context.publicOrigin) return context.publicOrigin;
    if (!origins.has(offerId)) origins.set(offerId, (await context.store.getOffer(offerId))?.offer.resolver_url);
    return origins.get(offerId);
  };

  const deadline = Date.now() + passBudgetMs(config.settlementSyncIntervalMs);
  const totals = { claimed: 0, checked: 0, changed: 0, expired: 0, skipped: 0, failed: 0 };
  const kept = [];
  let full;
  do {
    const claimed = await context.store.claimOpenResolutions(config.settlementBatchSize, {
      // Leaves alone what this or another worker asked about within the interval.
      staleMs: Math.floor(config.settlementSyncIntervalMs * 0.9)
    });
    const results = await mapWithConcurrency(claimed, config.settlementConcurrency, async (record) =>
      settleClaimedResolution(context, record, await originFor(record.offer_id))
    );
    const count = (test) => results.filter(test).length;
    totals.claimed += claimed.length;
    // Asked of the node.
    totals.checked += count((result) => result.invoice_source !== undefined || result.failed);
    totals.changed += count((result) => result.changed);
    totals.expired += count((result) => result.changed && result.next_status === "invoice_expired");
    // Nothing to ask and nothing to record yet.
    totals.skipped += count((result) => result.skipped);
    totals.failed += count((result) => result.failed);
    for (const result of results) {
      if (kept.length < PASS_RESULTS_KEPT && (result.changed || result.failed || result.skipped)) kept.push(result);
    }
    full = claimed.length === config.settlementBatchSize;
  } while (full && Date.now() < deadline);

  return {
    invoice_mode: context.invoiceAdapter.mode,
    ...totals,
    pruned_reservations: prunedReservations,
    // The pass ran out of time with invoices still waiting; the next one goes on.
    has_more: full,
    results: kept
  };
}

// How long a pass may keep taking batches: most of its interval, so that it
// has ended when the next one starts. With no interval, one batch.
function passBudgetMs(intervalMs) {
  return Math.floor(intervalMs * 0.8);
}

async function settleClaimedResolution(context, record, origin) {
  const offerId = record.offer_id;
  if (canSyncFromInvoiceSource(context, record)) {
    try {
      const { resolution: _resolution, ...synced } = await syncResolutionFromInvoiceSource(context, offerId, record.id, origin, record);
      return synced;
    } catch (error) {
      return {
        offer_id: offerId,
        resolution_id: record.id,
        failed: true,
        status: record.status,
        error: { code: error.code ?? "INVOICE_SYNC_FAILED", message: error.message, details: error.details }
      };
    }
  }

  // There is no node to ask about this one: a mock invoice, one issued in
  // another mode, or one without a payment hash. Its lifetime still runs out.
  const expiresAt = Date.parse(record.invoice?.expires_at ?? "");
  if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    const result = await applyResolutionTransition(context, offerId, record, "invoice_expired", origin, {
      source: "resolver",
      note: "invoice lifetime elapsed",
      expired_at: record.invoice.expires_at
    });
    if (result.applied) {
      return { offer_id: offerId, resolution_id: record.id, changed: true, previous_status: record.status, next_status: "invoice_expired" };
    }
  }
  return {
    offer_id: offerId,
    resolution_id: record.id,
    skipped: true,
    status: record.status,
    reason: !record.invoice?.payment_hash
      ? "missing_payment_hash"
      : context.invoiceAdapter.mode === "mock" || typeof context.invoiceAdapter.syncInvoice !== "function"
        ? "invoice_sync_unsupported"
        : "invoice_source_mismatch"
  };
}

// One delivery pass: takes the deliveries that are due, a bounded batch at a
// time while batches come back full and the pass has time left, and attempts
// each; then removes events past their retention. Another worker running at
// the same time gets different deliveries.
async function runWebhookPass(context, config) {
  const deadline = Date.now() + passBudgetMs(config.webhookDeliveryIntervalMs);
  const totals = { attempted: 0, delivered: 0, failed: 0, dead: 0 };
  const kept = [];
  let full;
  do {
    const claims = await context.store.claimPendingDeliveries(config.webhookBatchSize, {
      leaseMs: webhookLeaseMs(context, config)
    });
    const deliveries = await mapWithConcurrency(claims, config.webhookConcurrency, (claim) =>
      attemptWebhookDelivery(context, claim, config)
    );
    for (const [key, value] of Object.entries(webhookDeliveryCounts(deliveries))) totals[key] += value;
    kept.push(...deliveries.slice(0, PASS_RESULTS_KEPT - kept.length));
    full = claims.length === config.webhookBatchSize;
  } while (full && Date.now() < deadline);

  const prunedEvents =
    config.webhookEventRetentionMs > 0
      ? await context.store.pruneWebhookEvents({
          before: new Date(Date.now() - config.webhookEventRetentionMs).toISOString(),
          limit: 500
        })
      : 0;

  return {
    ...totals,
    pruned_events: prunedEvents,
    has_more: full,
    deliveries: kept
  };
}

function backgroundWorkerOptionsFromEnv(env) {
  return {
    enabled: booleanEnv(env.RESOLVER_WORKERS_ENABLED),
    runOnStart: booleanEnv(env.RESOLVER_WORKERS_RUN_ON_START),
    settlementSyncIntervalMs: positiveInteger(env.RESOLVER_SETTLEMENT_SYNC_INTERVAL_MS, 3000),
    webhookDeliveryIntervalMs: positiveInteger(env.RESOLVER_WEBHOOK_RETRY_INTERVAL_MS, 30000),
    webhookMaxAttempts: positiveInteger(env.RESOLVER_WEBHOOK_MAX_ATTEMPTS, 8),
    webhookRetryMinAgeMs: positiveInteger(env.RESOLVER_WEBHOOK_RETRY_MIN_AGE_MS, 30000),
    webhookRetryMaxDelayMs: positiveInteger(env.RESOLVER_WEBHOOK_RETRY_MAX_DELAY_MS, 3600000),
    webhookBatchSize: positiveInteger(env.RESOLVER_WEBHOOK_BATCH_SIZE, 50),
    webhookConcurrency: positiveInteger(env.RESOLVER_WEBHOOK_CONCURRENCY, 5),
    webhookEventRetentionMs: positiveInteger(env.RESOLVER_WEBHOOK_EVENT_RETENTION_DAYS, 30) * 86400000,
    settlementBatchSize: positiveInteger(env.RESOLVER_SETTLEMENT_SYNC_BATCH_SIZE, 200),
    settlementConcurrency: positiveInteger(env.RESOLVER_SETTLEMENT_SYNC_CONCURRENCY, 8)
  };
}

function normalizeBackgroundWorkerOptions(options = {}) {
  return {
    enabled: Boolean(options.enabled),
    runOnStart: Boolean(options.runOnStart),
    settlementSyncIntervalMs: positiveInteger(options.settlementSyncIntervalMs, 30000),
    webhookDeliveryIntervalMs: positiveInteger(options.webhookDeliveryIntervalMs, 30000),
    // Attempts before a delivery is given up on.
    webhookMaxAttempts: Math.max(1, positiveInteger(options.webhookMaxAttempts, 8)),
    // The wait after the first failure; each later wait is twice the last.
    webhookRetryMinAgeMs: positiveInteger(options.webhookRetryMinAgeMs, 30000),
    webhookRetryMaxDelayMs: positiveInteger(options.webhookRetryMaxDelayMs, 3600000),
    // How many deliveries one pass takes, and how many it makes at a time.
    webhookBatchSize: Math.max(1, positiveInteger(options.webhookBatchSize, 50)),
    webhookConcurrency: Math.max(1, positiveInteger(options.webhookConcurrency, 5)),
    // Events with nothing left to deliver are removed after this long. 0 keeps them.
    webhookEventRetentionMs: positiveInteger(options.webhookEventRetentionMs, 30 * 86400000),
    // How many open invoices one pass asks about, and how many at a time.
    settlementBatchSize: Math.max(1, positiveInteger(options.settlementBatchSize, 200)),
    settlementConcurrency: Math.max(1, positiveInteger(options.settlementConcurrency, 8))
  };
}

function workerTaskState(intervalMs) {
  return {
    interval_ms: intervalMs,
    running: false,
    pass_count: 0,
    error_count: 0,
    last_started_at: undefined,
    last_finished_at: undefined,
    last_result: undefined,
    last_error: undefined
  };
}

function publicWorkerTaskState(task) {
  return {
    interval_ms: task.interval_ms,
    running: task.running,
    pass_count: task.pass_count,
    error_count: task.error_count,
    last_started_at: task.last_started_at,
    last_finished_at: task.last_finished_at,
    last_result: task.last_result,
    last_error: task.last_error
  };
}

function booleanEnv(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function createRateLimiter(options) {
  const buckets = new Map();
  let takesSinceSweep = 0;
  // Expired buckets are dropped as they are found, and swept periodically, so
  // a caller cycling through keys cannot grow this map without bound.
  const sweep = (now) => {
    takesSinceSweep = 0;
    for (const [key, bucket] of buckets) {
      if (now >= bucket.resetAt) buckets.delete(key);
    }
  };
  return {
    async healthCheck() {
      return { ok: true, backend: "memory" };
    },
    size() {
      return buckets.size;
    },
    take(key, now = Date.now(), limits = {}) {
      const max = limits.max ?? options.max;
      if (max === 0 || options.windowMs === 0) return { allowed: true };
      takesSinceSweep += 1;
      if (takesSinceSweep >= 1000 || buckets.size >= 10000) sweep(now);
      const bucket = buckets.get(key);
      if (!bucket || now >= bucket.resetAt) {
        buckets.set(key, { count: 1, resetAt: now + options.windowMs });
        return { allowed: true, remaining: max - 1, resetAt: now + options.windowMs };
      }
      bucket.count += 1;
      return {
        allowed: bucket.count <= max,
        remaining: Math.max(0, max - bucket.count),
        resetAt: bucket.resetAt
      };
    }
  };
}

async function dependencyHealth(context) {
  const checks = await Promise.allSettled([
    context.store.healthCheck?.() ?? { ok: true, backend: "custom" },
    context.rateLimiter.healthCheck?.() ?? { ok: true, backend: "custom" },
    invoiceSourceHealth(context)
  ]);
  const result = {};
  for (const [index, name] of ["store", "rate_limiter", "invoice_source"].entries()) {
    const check = checks[index];
    result[name] = check.status === "fulfilled"
      ? check.value
      : { ok: false, error: check.reason?.code ?? check.reason?.message ?? "unavailable" };
  }
  return result;
}

async function cachedDependencyHealth(context) {
  const cached = context.healthCache;
  if (cached && Date.now() - cached.at < healthCacheMs) return cached.value;
  const value = await dependencyHealth(context);
  context.healthCache = { at: Date.now(), value };
  noteInboundMinimum(context, value.invoice_source?.inbound_minimum);
  return value;
}

// Logs once when the node's CKB inbound liquidity falls under
// FIBER_MIN_INBOUND_CKB, and once when it is back, so a log alert fires on the
// change rather than on every health check. A check that could not see the
// channels changes nothing.
function noteInboundMinimum(context, check) {
  if (!check) return;
  const low = !check.ok;
  const before = context.inboundLow;
  context.inboundLow = low;
  if (before === low || (before === undefined && !low)) return;
  logEvent(context.logger, low ? "warn" : "info", low ? "inbound_liquidity_low" : "inbound_liquidity_restored", {
    asset: check.asset,
    inbound_ckb: formatCkb(check.total),
    minimum_ckb: formatCkb(check.minimum)
  });
}

async function invoiceSourceHealth(context) {
  const source = await probeInvoiceSource(context);
  return {
    ok: source.mode === "mock" || source.reachable === true,
    backend: source.mode,
    status: source.status,
    node_id: source.node?.pubkey ?? source.result_summary?.pubkey,
    error: source.error?.code,
    // What the node can receive, per asset, and against FIBER_MIN_INBOUND_CKB.
    // Seen by operators only, and read by the metrics.
    inbound: source.inbound,
    inbound_minimum: source.inbound_minimum
  };
}

async function enforceRateLimit(request, context, scope, limits = {}) {
  const address = request.clientAddress ?? request.socket?.remoteAddress ?? "unknown";
  let result;
  try {
    result = await context.rateLimiter.take(`${scope}:${address}`, Date.now(), limits);
  } catch (error) {
    // The limiter's backing store is down. Payments stay available by default;
    // set RESOLVER_RATE_LIMIT_FAIL_OPEN=false to refuse requests instead.
    context.metrics.rateLimiterFailed();
    logError(context.logger, error, { event: "rate_limiter_unavailable", scope, fail_open: context.rateLimitFailOpen });
    if (context.rateLimitFailOpen) return;
    throw httpError(503, "RATE_LIMITER_UNAVAILABLE", "request limiting is temporarily unavailable, try again", {
      retryable: true
    });
  }
  if (!result.allowed) {
    throw httpError(429, "RATE_LIMITED", "too many requests, retry after the current rate-limit window", {
      retry_after_seconds: Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))
    });
  }
}

// Requests the access log leaves out unless they fail: the site's own files,
// CORS preflights, health checks, which a load balancer makes every few
// seconds, and metrics scrapes.
const QUIET_ROUTES = new Set(["static", "preflight", "GET /health", "GET /metrics"]);

// Once a request is answered or abandoned, it is counted in the metrics, and
// logged in one line: the route it matched, as its pattern, never the path
// itself, which can hold a resolution ID that works as a password; the
// status; and how long it took. A request that matched no route is
// "unmatched". The client's address is not logged: a proxy in front of the
// resolver logs it, under the same request ID, if the operator wants it.
function observeWhenAnswered(request, response, context, requestId) {
  const startedAt = performance.now();
  response.once("close", () => {
    const route = request.routeLabel ?? "unmatched";
    const status = response.statusCode;
    const seconds = (performance.now() - startedAt) / 1000;
    context.metrics.requestAnswered(route, response.headersSent ? String(status) : "aborted", seconds);
    if (!context.accessLog || (QUIET_ROUTES.has(route) && status < 500)) return;
    logEvent(context.logger, "info", "http_request", {
      request_id: requestId,
      method: request.method,
      route,
      status,
      duration_ms: Math.round(seconds * 1000),
      ...(response.writableFinished ? {} : { aborted: true })
    });
  });
}

function logResolution(logger, event) {
  logEvent(logger, "info", "fiber_offer_resolution", event);
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function createTopologyClientFromEnv(env, fetchImpl) {
  const merchantUrl = env.MERCHANT_FIBER_RPC_URL ?? env.FIBER_RPC_URL;
  const payerUrl = env.PAYER_FIBER_RPC_URL;

  if (!merchantUrl || !payerUrl) return undefined;

  return new FiberTopologyClient({
    merchant: {
      url: merchantUrl,
      token: env.MERCHANT_FIBER_RPC_TOKEN ?? env.FIBER_RPC_TOKEN,
      username: env.MERCHANT_FIBER_RPC_USERNAME ?? env.FIBER_RPC_USERNAME,
      password: env.MERCHANT_FIBER_RPC_PASSWORD ?? env.FIBER_RPC_PASSWORD,
      timeoutMs: env.FIBER_RPC_TIMEOUT_MS,
      fetchImpl
    },
    payer: {
      url: payerUrl,
      // Never the merchant node's token: the payer node has its own key.
      token: env.PAYER_FIBER_RPC_TOKEN,
      username: env.PAYER_FIBER_RPC_USERNAME ?? env.FIBER_RPC_USERNAME,
      password: env.PAYER_FIBER_RPC_PASSWORD ?? env.FIBER_RPC_PASSWORD,
      timeoutMs: env.FIBER_RPC_TIMEOUT_MS,
      fetchImpl
    }
  });
}

// ---- Operator identity -----------------------------------------------------
//
// Who sent a request, decided once and kept on the request:
//   { authRequired, scope, via, key_id, key_name, session_id }
// `via` is "open" (no RESOLVER_API_KEY: local development, every caller is
// the operator), "key", "session", "public" (a demo resolver giving every
// visitor the manage scope) or "anonymous". A credential that does not check
// out adds `invalid`; one the store could not check adds `unavailable`; a
// client that has presented too many bad ones adds `blocked`.

function operatorOf(request, context) {
  request.operatorIdentity ??= identifyOperator(request, context);
  return request.operatorIdentity;
}

async function identifyOperator(request, context) {
  if (!context.apiKey) return { authRequired: false, scope: "admin", via: "open" };
  const anonymous = context.publicOperatorAccess
    ? { authRequired: true, scope: "manage", via: "public" }
    : { authRequired: true, via: "anonymous" };

  const key = presentedKey(request);
  if (typeof key === "string" && key !== "") {
    // The root key is compared in memory, so it works with the store down.
    if (safeSecretEqual(key, context.apiKey)) return envKeyIdentity("key");
    return lookUpCredential(request, context, anonymous, CredentialMemory.fingerprint("key", key), () => identifyKey(context, key));
  }

  const cookie = sessionCookieOf(request);
  if (cookie) {
    const identity = await lookUpCredential(
      request,
      context,
      anonymous,
      CredentialMemory.fingerprint("session", cookie),
      () => identifySession(context, cookie)
    );
    // A session that has ended is cleared from the browser, so it stops
    // sending a cookie that can only fail.
    return identity.invalid && !identity.unavailable && !identity.blocked ? { ...identity, stale_cookie: true } : identity;
  }
  return anonymous;
}

function sessionCookieOf(request) {
  return parseCookies(request.headers.cookie)[sessionCookieName(isSecureRequest(request))] || undefined;
}

function envKeyIdentity(via) {
  return { authRequired: true, scope: "admin", via, key_id: ENV_KEY_ID, key_name: ENV_KEY_NAME };
}

// RESOLVER_API_KEY or a usable named key, as presented; undefined otherwise.
async function identifyKey(context, value) {
  if (safeSecretEqual(value, context.apiKey)) return envKeyIdentity("key");
  const parsed = parseApiKeyToken(value);
  if (!parsed) return undefined;
  const stored = await context.store.getApiKey(parsed.id);
  if (!keyUsable(stored) || !safeSecretEqual(stored.secret_hash, parsed.hash)) return undefined;
  // Last use is a hint for rotation, never a reason to fail the request.
  Promise.resolve(context.store.touchApiKey?.(stored.id)).catch((error) =>
    logError(context.logger, error, { event: "api_key_touch_failed", key_id: stored.id })
  );
  return { authRequired: true, scope: stored.scope, via: "key", key_id: stored.id, key_name: stored.name };
}

// A session is valid while it is neither ended nor expired and its key still
// works. One opened with RESOLVER_API_KEY ends when the variable changes.
async function identifySession(context, value) {
  const parsed = parseSessionToken(value);
  if (!parsed) return undefined;
  const session = await context.store.getOperatorSession(parsed.id);
  if (!session || session.revoked_at || Date.parse(session.expires_at) <= Date.now()) return undefined;
  if (!safeSecretEqual(session.secret_hash, parsed.hash)) return undefined;
  if (session.key_id === ENV_KEY_ID) {
    if (!safeSecretEqual(session.key_fingerprint, envKeyFingerprint(context.apiKey, session.id))) return undefined;
    return { ...envKeyIdentity("session"), session_id: session.id };
  }
  if (!keyUsable(session.key)) return undefined;
  return {
    authRequired: true,
    scope: session.key.scope,
    via: "session",
    key_id: session.key.id,
    key_name: session.key.name,
    session_id: session.id
  };
}

// Checks a presented credential against the store.
//  - A credential that already failed is refused at once, and not counted again.
//  - A client address that has presented too many new bad credentials gets no
//    more lookups until its window ends, except for credentials this resolver
//    has seen work. Those are still checked, so a revocation applies at once.
//  - A store that cannot answer grants nothing.
async function lookUpCredential(request, context, anonymous, fingerprint, identify) {
  const memory = context.credentialMemory;
  const now = Date.now();
  if (memory.hasFailed(fingerprint, now)) return { ...anonymous, invalid: true };
  const address = clientAddressOf(request);
  const blockedUntil = context.authFailureBlocks.get(address);
  if (blockedUntil > now && !memory.wasValid(fingerprint, now)) {
    return { ...anonymous, invalid: true, blocked: true, retry_at: blockedUntil };
  }
  let identity;
  try {
    identity = await identify();
  } catch (error) {
    logError(context.logger, error, { event: "credential_lookup_failed" });
    return { ...anonymous, invalid: true, unavailable: true };
  }
  if (identity) {
    memory.rememberValid(fingerprint);
    return identity;
  }
  memory.rememberFailure(fingerprint);
  await noteAuthFailure(context, address);
  return { ...anonymous, invalid: true };
}

async function noteAuthFailure(context, address) {
  let result;
  try {
    result = await context.rateLimiter.take(`operator-auth:${address}`, Date.now(), { max: authFailureLimit });
  } catch (error) {
    // Failed sign-ins go uncounted until it is back.
    context.metrics.rateLimiterFailed();
    logError(context.logger, error, { event: "rate_limiter_unavailable", scope: "operator-auth", fail_open: true });
    return;
  }
  if (result.allowed) return;
  const now = Date.now();
  if (context.authFailureBlocks.size >= 10000) {
    for (const [blocked, until] of context.authFailureBlocks) if (until <= now) context.authFailureBlocks.delete(blocked);
  }
  context.authFailureBlocks.set(address, result.resetAt ?? now + 60000);
}

// Lets the request through when the caller's scope covers `required`, and
// returns who the caller is. A write made with the session cookie must come
// from this resolver's own pages.
async function requireScope(request, context, required) {
  const operator = await operatorOf(request, context);
  if (operator.scope && scopeAllows(operator.scope, required)) {
    if (operator.via === "session" && !["GET", "HEAD"].includes(request.method) && !sameOriginRequest(request, requestOrigin(request))) {
      throw httpError(
        403,
        "CROSS_SITE_REQUEST",
        "a change made with the session cookie must come from this resolver's own pages; send the key in a header instead"
      );
    }
    return operator;
  }
  if (operator.unavailable) {
    throw httpError(503, "AUTH_UNAVAILABLE", "the credential could not be checked, try again", { retryable: true });
  }
  if (operator.blocked) {
    throw httpError(429, "RATE_LIMITED", "too many requests with a credential that does not check out", {
      retry_after_seconds: Math.max(1, Math.ceil((operator.retry_at - Date.now()) / 1000))
    });
  }
  if (operator.scope && !operator.invalid) {
    throw httpError(403, "INSUFFICIENT_SCOPE", `this needs a key with the ${required} scope`, {
      required_scope: required,
      scope: operator.scope
    });
  }
  throw httpError(401, "UNAUTHORIZED", "valid API key is required");
}

// Whether the caller sees what operators see: health details, route checks on
// the payer node, no limit on reads. A demo's public access does not count.
async function isOperator(request, context) {
  const operator = await operatorOf(request, context);
  return ["open", "key", "session"].includes(operator.via);
}

function isSecureRequest(request) {
  return requestOrigin(request).startsWith("https://");
}

function clientAddressOf(request) {
  return request.clientAddress ?? request.socket?.remoteAddress ?? "unknown";
}

// One line per change an operator makes, with the key that made it. Kept in
// the resolver's log, beside the records the change itself leaves.
function logOperatorAction(context, request, operator, action, details = {}) {
  logEvent(context.logger, "info", "operator_action", {
    action,
    key_id: operator.key_id,
    key_name: operator.key_name,
    via: operator.via,
    client: clientAddressOf(request),
    ...details
  });
}

async function probeInvoiceSource(context) {
  const invoiceAdapter = context.invoiceAdapter;
  if (typeof invoiceAdapter.probe !== "function") {
    return {
      mode: invoiceAdapter.mode ?? "unknown",
      configured: false,
      reachable: false,
      status: "unsupported",
      message: "invoice adapter does not expose diagnostics"
    };
  }

  // A probe reports a node it could not reach in its answer, not by throwing.
  return context.metrics.nodeCall(
    "probe",
    () => invoiceAdapter.probe(),
    (result) => (result?.status === "error" ? (result.error ?? {}) : undefined)
  );
}

// The dependencies' health for a scrape: a fresh check if one answers within
// two seconds, otherwise the last one, so a node that hangs does not hold the
// scrape up. The slow check still finishes and is used by the next scrape.
async function dependencyHealthForMetrics(context) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(context.healthCache?.value), 2000);
    timer.unref?.();
  });
  try {
    return await Promise.race([cachedDependencyHealth(context), late]);
  } finally {
    clearTimeout(timer);
  }
}

function submittedOffer(body) {
  const encodedOffer = body.encoded_offer ?? body.encodedOffer;
  if (encodedOffer) {
    return {
      offer: decodeOffer(encodedOffer),
      encodedOffer
    };
  }

  if (body.offer) {
    return {
      offer: body.offer,
      encodedOffer: encodeOffer(body.offer)
    };
  }

  throw httpError(400, "MISSING_OFFER", "encoded_offer or offer is required");
}

// `operator`: the caller may see who switched the offer off and why.
function offerResponse(entry, origin, username = undefined, options = {}) {
  const normalizedUsername = optionalUsername(username);
  const qrBase = `${origin}/offers/${entry.offer.offer_id}/qr.svg`;
  return {
    offer_id: entry.offer.offer_id,
    encoded_offer: entry.encoded_offer,
    offer: entry.offer,
    payment_link: paymentLink(entry.offer, origin),
    qr_link_url: `${qrBase}?payload=link`,
    qr_offer_url: `${qrBase}?payload=offer`,
    fiber_address: normalizedUsername ? `${normalizedUsername}@${new URL(origin).host}` : undefined,
    lookup_url: normalizedUsername ? `${origin}/.well-known/fiberoffer/${normalizedUsername}` : undefined,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    disabled: Boolean(entry.disabled),
    revoked_at: entry.revoked_at,
    ...(options.operator && entry.operator_disabled ? { operator_disabled: entry.operator_disabled } : {}),
    ownership: entry.ownership,
    ...(entry.pq_proof ? { pq_proof: entry.pq_proof } : {}),
    ...offerValidity(entry)
  };
}

// The link is built from the stored ID alone, so it can be shown even for an
// offer that no longer passes verification.
function paymentLink(offer, origin) {
  return `${origin.replace(/\/$/, "")}/pay/${offer.offer_id}`;
}

function offerValidity(entry) {
  const verification = safeVerifyOffer(entry);
  return verification.ok
    ? { valid: true }
    : { valid: false, invalid_code: verification.code, invalid_reason: verification.message };
}

function offerListItem(entry, origin, username = undefined, options = {}) {
  const offer = entry.offer;
  const normalizedUsername = optionalUsername(username);
  return {
    offer_id: offer.offer_id,
    description: offer.description,
    network: offer.network,
    assets: offer.assets,
    amount_min: offer.amount_min,
    amount_max: offer.amount_max,
    single_use: offer.single_use,
    disabled: entry.disabled,
    revoked_at: entry.revoked_at,
    operator_disabled: options.operator ? entry.operator_disabled : undefined,
    fiber_address: normalizedUsername ? `${normalizedUsername}@${new URL(origin).host}` : undefined,
    payment_link: paymentLink(offer, origin),
    // False for an offer stored by an earlier version that no longer passes
    // verification. It cannot be paid and has to be issued again.
    ...offerValidity(entry),
    created_at: entry.created_at,
    updated_at: entry.updated_at
  };
}

// The node this resolver issues invoices from. The adapter reuses a recent
// answer; `fresh` makes it ask the node now.
//
// A node that cannot be asked who it is fails the request the way a failed
// invoice does (specification 7.2), because it is the same node failing in the
// same way: one that cannot be reached is worth trying again, and one that
// refuses the resolver's credentials is not.
async function configuredNodeIdentity(context, options = {}) {
  if (typeof context.invoiceAdapter.getNodeIdentity !== "function") return undefined;
  try {
    return await context.invoiceAdapter.getNodeIdentity(options);
  } catch (error) {
    if (!context.enforceNodeOwnership) return undefined;
    const failure = classifyInvoiceFailure(error);
    throw httpError(failure.status, failure.code, failure.message, {
      retryable: failure.retryable,
      ...(failure.cause_code !== undefined ? { cause_code: failure.cause_code } : {})
    });
  }
}

async function verifyOfferNodeOwnership(offer, context, options = {}) {
  const identity = await configuredNodeIdentity(context, options);
  if (!identity) {
    return {
      status: "unverified",
      method: "not_available",
      node_id: offer.node_id
    };
  }
  if (identity.node_id !== offer.node_id.toLowerCase()) {
    throw httpError(403, "OFFER_NODE_MISMATCH", "offer node_id does not match the resolver's configured Fiber node", {
      offer_node_id: offer.node_id,
      configured_node_id: identity.node_id
    });
  }
  // The node's network is known when it was configured or the node follows a
  // public chain. An offer signed for another network could never be paid here:
  // the node would refuse to mint an invoice in that network's currency.
  if (identity.network && identity.network !== offer.network) {
    throw httpError(422, "OFFER_NETWORK_MISMATCH", "offer network does not match the resolver's Fiber node", {
      offer_network: offer.network,
      node_network: identity.network,
      node_network_source: identity.network_source
    });
  }
  return {
    status: "verified",
    method: "resolver-node-info",
    node_id: identity.node_id,
    source: identity.source,
    ...(identity.network ? { network: identity.network, network_source: identity.network_source } : {}),
    verified_at: new Date().toISOString()
  };
}

// An offer that lists a token the resolver cannot mint invoices for would
// advertise a payment option that always fails, so it is refused at
// registration rather than at the payer's first attempt.
async function assertOfferAssetsSupported(offer, context) {
  const unsupported = await unsupportedOfferAssets(offer.assets, context);
  if (unsupported.length > 0) {
    throw httpError(
      422,
      "ASSET_SCRIPT_NOT_CONFIGURED",
      "this resolver has no type script configured for one or more of the offer's assets",
      { assets: unsupported, retryable: false }
    );
  }
}

async function assetSupportIssue(asset, context) {
  try {
    const unsupported = await unsupportedOfferAssets([asset], context);
    if (unsupported.length === 0) return undefined;
    return {
      code: "ASSET_SCRIPT_NOT_CONFIGURED",
      message: "This resolver has no type script configured for the requested asset"
    };
  } catch (error) {
    return { code: error.code ?? "RECIPIENT_UNAVAILABLE", message: error.message };
  }
}

async function unsupportedOfferAssets(assets, context) {
  if (typeof context.invoiceAdapter.unsupportedAssets !== "function") return [];
  try {
    return await context.invoiceAdapter.unsupportedAssets(assets);
  } catch (error) {
    // The registry may need the node to answer; report its failure the same way
    // an invoice request would.
    const failure = classifyInvoiceFailure(error);
    throw httpError(failure.status, failure.code, failure.message, {
      retryable: failure.retryable,
      ...(failure.cause_code !== undefined ? { cause_code: failure.cause_code } : {})
    });
  }
}

function assertOfferActive(entry) {
  const unavailable = offerUnavailable(entry);
  if (unavailable) throw httpError(410, unavailable.code, unavailable.message);
}

// Every invoice request on a recurring offer is a cycle of one subscription and
// must be signed by that subscription's key. Without this, anyone could
// request cycles in a payer's name.
function assertSubscriptionProof(offer, body) {
  if (!offer.recurrence) return;
  const proof = verifyRecurrenceRequest(offer, body);
  if (proof.ok) return;
  const status =
    {
      SUBSCRIPTION_KEY_MISMATCH: 403,
      INVALID_SUBSCRIPTION_SIGNATURE: 403,
      RECURRENCE_CYCLE_CAP_REACHED: 409,
      RECURRENCE_SPENDING_CAP_REACHED: 409,
      INVALID_RECURRENCE_CYCLE: 409,
      AMOUNT_TOO_LOW: 422,
      AMOUNT_TOO_HIGH: 422,
      AMOUNT_MUST_MATCH_FIXED_AMOUNT: 422,
      UNSUPPORTED_ASSET: 422,
      OFFER_EXPIRED: 422
    }[proof.code] ?? 400;
  throw httpError(status, proof.code, proof.message);
}

// A replayed recurring request must name the cycle its resolution was issued for.
function assertReplayedRecurrenceCycle(resolution, body) {
  if (body?.recurrence_cycle === undefined) return;
  if (Number(body.recurrence_cycle) !== resolution.recurrence.cycle) {
    throw httpError(
      409,
      "INVALID_RECURRENCE_CYCLE",
      `this invoice was issued for recurrence cycle ${resolution.recurrence.cycle}`
    );
  }
}

// `revoked` is permanent; `disabled` is true while the offer cannot be paid,
// revoked or switched off by its merchant.
function offerState(entry) {
  return { revoked: offerUnavailable(entry)?.code === "OFFER_REVOKED", disabled: Boolean(entry.disabled) };
}

// With `approval_id`: where that one subscription stands, for its payer.
// Without: a summary of the offer across all its subscriptions.
async function recurrenceStatus(entry, store, approvalId = undefined) {
  const recurrence = entry.offer.recurrence;
  if (!recurrence) {
    return { offer_id: entry.offer.offer_id, enabled: false, ...offerState(entry) };
  }
  // Cycles that ended unpaid were released and are not read; one subscription's
  // status reads that subscription's cycles only.
  const resolutions = await store.getCountedResolutions(entry.offer.offer_id, approvalId ? { approvalId } : {});
  const base = {
    offer_id: entry.offer.offer_id,
    enabled: true,
    ...offerState(entry),
    terms: recurrence
  };
  if (approvalId) {
    return { ...base, ...subscriptionStatus(entry.offer, resolutions, approvalId) };
  }

  // Cycles that ended unpaid were released and are not counted.
  const cycles = countedResolutions(resolutions).filter((resolution) => resolution.recurrence);
  const paid = cycles.filter(isConsumed);
  const subscriptions = new Set(cycles.map((resolution) => resolution.recurrence.approval_id));
  return {
    ...base,
    subscriptions: subscriptions.size,
    cycles_created: cycles.length,
    cycles_paid: paid.length,
    reserved_total: cycles.reduce((total, resolution) => total + BigInt(resolution.amount), 0n).toString(),
    paid_total: paid.reduce((total, resolution) => total + BigInt(resolution.amount), 0n).toString()
  };
}

// A stored offer, with its post-quantum proof when it is a hybrid offer.
// Every read of a stored offer verifies it again (each offer on a list page,
// each invoice request), and a hybrid offer's ML-DSA-65 check costs about a
// millisecond. The result depends on the offer and its proof alone, never on
// the time, so it is kept for the most recently read offers, keyed by a hash
// of both: a changed offer or proof is a new key, and verified afresh.
const VERIFICATION_CACHE_LIMIT = 10_000;
const verificationCache = new Map();

function safeVerifyOffer(entry) {
  let key;
  try {
    key = createHash("sha256")
      .update(JSON.stringify([entry.offer, entry.pq_proof ?? null]))
      .digest("hex");
  } catch {
    return verifyStoredOffer(entry);
  }
  const cached = verificationCache.get(key);
  if (cached) {
    verificationCache.delete(key);
    verificationCache.set(key, cached);
    return cached;
  }
  const result = Object.freeze(verifyStoredOffer(entry));
  verificationCache.set(key, result);
  if (verificationCache.size > VERIFICATION_CACHE_LIMIT) {
    verificationCache.delete(verificationCache.keys().next().value);
  }
  return result;
}

function verifyStoredOffer(entry) {
  try {
    return verifyOffer(entry.offer, { pqProof: entry.pq_proof });
  } catch (error) {
    return {
      ok: false,
      code: error.code ?? "INVALID_OFFER",
      message: error.message
    };
  }
}

function passCheck(id, message) {
  return { id, status: "pass", message };
}

function warnCheck(id, message, code = undefined) {
  return { id, status: "warn", message, code };
}

function failCheck(id, message, code = undefined) {
  return { id, status: "fail", message, code };
}

function cleanUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

async function readJsonBody(request, maxBytes = maxJsonBytes) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw httpError(413, "BODY_TOO_LARGE", "JSON body is too large");
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") return {};

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw httpError(400, "INVALID_JSON", "request body must be valid JSON", { cause: error.message });
  }
}

const STATIC_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png"
};

async function serveStatic(pathname, request, response, staticRoot) {
  let filePath;
  if (pathname === "/" || pathname === "/index.html" || /^\/pay\/0x[0-9a-f]{64}$/.test(pathname)) {
    filePath = join(staticRoot, "index.html");
  } else if (pathname === "/docs" || pathname === "/docs/" || pathname === "/docs.html") {
    filePath = join(staticRoot, "docs.html");
  } else if (pathname === "/docs/concepts") {
    filePath = join(staticRoot, "docs-concepts.html");
  } else if (pathname === "/docs/quickstart") {
    filePath = join(staticRoot, "docs-quickstart.html");
  } else if (pathname === "/docs/self-hosting") {
    filePath = join(staticRoot, "docs-self-hosting.html");
  } else if (pathname === "/docs/api") {
    filePath = join(staticRoot, "docs-api.html");
  } else if (pathname === "/docs/wallets") {
    filePath = join(staticRoot, "docs-wallets.html");
  } else if (pathname === "/docs/merchants") {
    filePath = join(staticRoot, "docs-merchants.html");
  } else if (pathname === "/docs/fiber") {
    filePath = join(staticRoot, "docs-fiber.html");
  } else if (pathname === "/docs/sdk") {
    filePath = join(staticRoot, "docs-sdk.html");
  } else if (pathname === "/docs/production") {
    filePath = join(staticRoot, "docs-production.html");
  } else if (pathname === "/docs/system-design.png") {
    filePath = join(staticRoot, "../../../docs/system-design.png");
  } else if (pathname === "/app.js") {
    filePath = join(staticRoot, "app.js");
  } else if (pathname === "/subscription.js") {
    filePath = join(staticRoot, "subscription.js");
  } else if (pathname === "/styles.css") {
    filePath = join(staticRoot, "styles.css");
  } else if (pathname === "/docs.css") {
    filePath = join(staticRoot, "docs.css");
  } else if (pathname === "/docs-highlight.js") {
    filePath = join(staticRoot, "docs-highlight.js");
  } else if (pathname === "/favicon.svg") {
    filePath = join(staticRoot, "favicon.svg");
  } else if (pathname.startsWith(PROTOCOL_PAGE_PREFIX) && PROTOCOL_PAGE_MODULES.has(pathname.slice(PROTOCOL_PAGE_PREFIX.length))) {
    filePath = join(protocolSourceRoot, pathname.slice(PROTOCOL_PAGE_PREFIX.length));
  } else {
    return false;
  }

  // Named before anything is written: the access log reads it when the
  // response closes, which can be before this function's caller resumes.
  request.routeLabel = "static";
  const body = await readFile(filePath);
  const type = STATIC_CONTENT_TYPES[extname(filePath)];
  response.writeHead(200, {
    "content-type": type,
    "cache-control": "no-store",
    // A page loads its own scripts and styles; everything else keeps the
    // stricter policy set for every response.
    ...(type.startsWith("text/html") ? { "content-security-policy": pageContentSecurityPolicy(request) } : {})
  });
  response.end(body);
  return true;
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(body, null, 2));
}

function sendSvg(response, status, body) {
  response.writeHead(status, {
    "content-type": "image/svg+xml; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}

function sendError(response, error, logger) {
  const status = error.status ?? statusForError(error);
  const code = error.code ?? "INTERNAL_ERROR";
  const message = status >= 500 && !error.expose ? "internal server error" : error.message;

  if (status >= 500) logError(logger, error, { event: "request_failed", status, code });
  if (response.headersSent || response.writableEnded) {
    if (!response.destroyed) response.destroy();
    return;
  }
  // The standard way to say when to come back, beside the same number in the body.
  if (Number.isFinite(error.details?.retry_after_seconds)) {
    response.setHeader("retry-after", String(error.details.retry_after_seconds));
  }

  // Details of an unexpected server error stay out of the response. Errors the
  // resolver raised on purpose (expose) keep theirs, so a payer can read
  // `retryable` on a 502/503.
  sendJson(response, status, {
    error: {
      code,
      message,
      details: status >= 500 && !error.expose ? undefined : error.details
    }
  });
}

function statusForError(error) {
  if (error instanceof FiberOfferError) {
    if (["AMOUNT_TOO_LOW", "AMOUNT_TOO_HIGH", "AMOUNT_MUST_MATCH_FIXED_AMOUNT", "UNSUPPORTED_ASSET", "OFFER_EXPIRED"].includes(error.code)) {
      return 422;
    }
    // The request conflicts with the offer's recurrence terms as they stand.
    if (["RECURRENCE_CYCLE_CAP_REACHED", "RECURRENCE_SPENDING_CAP_REACHED", "INVALID_RECURRENCE_CYCLE"].includes(error.code)) {
      return 409;
    }
    return 400;
  }

  return 500;
}

function httpError(status, code, message, details = undefined) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.details = details;
  error.expose = true;
  return error;
}

// Sent with every response, so they do not depend on a proxy adding them.
function setSecurityHeaders(response, request) {
  // Never guess a content type from the bytes.
  response.setHeader("x-content-type-options", "nosniff");
  // Resolution and receipt URLs are readable by whoever holds them, so they
  // must not travel to other sites in a Referer header.
  response.setHeader("referrer-policy", "no-referrer");
  // The operator console must not be framed by another site.
  response.setHeader("x-frame-options", "DENY");
  // API responses (JSON, CSV, the QR image) load nothing and run nothing, even
  // when opened directly in a browser. Pages replace this with their own policy.
  response.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  if (requestOrigin(request).startsWith("https://")) {
    response.setHeader("strict-transport-security", "max-age=31536000");
  }
}

// The pages use only their own scripts and styles, with no inline code. The
// QR image and API calls use the resolver's public address, which can differ
// from the address the page was opened on.
function pageContentSecurityPolicy(request) {
  const publicOrigin = new URL(requestOrigin(request)).origin;
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    `img-src 'self' data: ${publicOrigin}`,
    `connect-src 'self' ${publicOrigin}`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join("; ");
}

function setCorsHeaders(response) {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type,authorization,x-api-key,idempotency-key");
  // So a wallet on another site can read the ID of a request that failed.
  response.setHeader("access-control-expose-headers", "x-request-id");
}

// The origin used in every link this response contains.
function requestOrigin(request) {
  return request.resolverOrigin ?? resolveRequestOrigin(request, {});
}

// 1. A configured public URL always wins: links never depend on request headers.
// 2. Behind trusted proxies, the forwarding headers those proxies set are used.
// 3. Otherwise the Host header of a direct connection, which is how a local or
//    test resolver knows its own port.
function resolveRequestOrigin(request, context) {
  if (context.publicOrigin) return context.publicOrigin;
  const trusted = (context.trustedProxyHops ?? 0) > 0;
  const proto = (trusted && lastHeaderValue(request.headers["x-forwarded-proto"])) || "http";
  const host =
    (trusted && lastHeaderValue(request.headers["x-forwarded-host"])) || request.headers.host || "localhost";
  return `${proto}://${host}`;
}

// The address to rate-limit by. Each trusted proxy appends the address it
// received the request from to X-Forwarded-For, so with N trusted hops the real
// client is the Nth entry from the right. Anything further left was supplied by
// the client and is ignored; with no trusted hops the header is not read at all.
function resolveClientAddress(request, context) {
  const remote = request.socket?.remoteAddress ?? "unknown";
  const hops = context.trustedProxyHops ?? 0;
  if (hops <= 0) return remote;
  const forwarded = request.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return chain[chain.length - hops] ?? chain[0] ?? remote;
}

function lastHeaderValue(value) {
  const text = Array.isArray(value) ? value[value.length - 1] : value;
  if (typeof text !== "string") return undefined;
  const last = text.split(",").pop().trim();
  return last.length > 0 ? last : undefined;
}

function normalizePublicOrigin(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  try {
    const parsed = new URL(String(value).trim());
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("protocol must be http or https");
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch (error) {
    const failure = new Error(`RESOLVER_PUBLIC_URL must be an absolute http(s) URL: ${error.message}`);
    failure.code = "INVALID_PUBLIC_URL";
    throw failure;
  }
}

// RESOLVER_FALLBACK_URLS: resolver URLs separated by commas or white space,
// usually the same list on every resolver of the merchant, this one included.
// Checked here as far as it can be without the node's network, so that a list
// every offer would refuse stops the resolver at startup: each entry a plain
// http(s) address with no credentials, query or fragment, none twice, and at
// most four besides this resolver's own. The protocol package checks the rest
// (https off the dev network) when an offer is signed.
function normalizeFallbackResolverUrls(value, publicOrigin) {
  const refuse = (message) => {
    const failure = new Error(`RESOLVER_FALLBACK_URLS ${message}`);
    failure.code = "INVALID_FALLBACK_URL";
    return failure;
  };
  const entries = (Array.isArray(value) ? value : String(value ?? "").split(/[\s,]+/))
    .map((entry) => String(entry).trim())
    .filter(Boolean);
  const urls = entries.map((entry) => {
    let parsed;
    try {
      parsed = new URL(entry);
    } catch (error) {
      throw refuse(`must list absolute http(s) URLs: ${error.message}`);
    }
    if (!["http:", "https:"].includes(parsed.protocol)) throw refuse(`must list http(s) URLs: ${entry}`);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || entry.includes("?") || entry.includes("#")) {
      throw refuse(`entries take no credentials, query or fragment: ${entry}`);
    }
    return resolverAddress(entry);
  });
  const repeated = urls.find((url, index) => urls.indexOf(url) !== index);
  if (repeated) throw refuse(`lists ${repeated} twice`);
  const others = urls.filter((url) => url !== resolverAddress(publicOrigin));
  if (others.length > OFFER_LIMITS.fallback_resolvers) {
    throw refuse(`lists ${others.length} resolvers besides this one; an offer takes at most ${OFFER_LIMITS.fallback_resolvers}`);
  }
  return urls;
}

// A resolver address in the one spelling offers use for comparison: lowercase
// scheme and host, no default port, no trailing slash.
function resolverAddress(value) {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const parsed = new URL(value.trim());
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return value.trim();
  }
}

function hostOnly(request) {
  return new URL(requestOrigin(request)).host;
}

function optionalUsername(username) {
  if (username === undefined || username === null || username === "") return undefined;
  return normalizeUsername(username);
}

function demoNodeId() {
  return `02${cryptoRandomHex(32)}`;
}

function cryptoRandomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function applyDefaultRuntimeConfiguration(env) {
  env.FIBER_INVOICE_MODE ??= "fiber-rpc";
  if (env.FIBER_INVOICE_MODE.trim().toLowerCase() === "mock") return;

  env.FIBER_RPC_URL ??= env.MERCHANT_FIBER_RPC_URL ?? "http://127.0.0.1:8227";
  env.MERCHANT_FIBER_RPC_URL ??= env.FIBER_RPC_URL;
  env.RESOLVER_WORKERS_ENABLED ??= env.REDIS_URL ? "false" : "true";
  env.RESOLVER_WORKERS_RUN_ON_START ??= env.REDIS_URL ? "false" : "true";
}

// Run as a program, the resolver writes its own messages in the same JSON
// lines as the rest of its log (see log.js).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assertProductionConfiguration(process.env);
  } catch (error) {
    logEvent(console, "error", "startup_refused", {
      code: error.code,
      message: error.message,
      ...(error.problems ? { problems: error.problems } : {})
    });
    process.exit(1);
  }
  applyDefaultRuntimeConfiguration(process.env);
  const port = Number(process.env.PORT ?? 8787);
  const server = createServer();
  server.listen(port, () => {
    const listening = server.address().port;
    logEvent(console, "info", "resolver_started", {
      message: `Fiber Offers resolver running at http://localhost:${listening}`,
      port: listening,
      invoice_mode: server.invoiceAdapter.mode,
      settlement_workers: server.backgroundWorkers.enabled,
      demo_mode: server.demoMode
    });
    if (server.demoMode) {
      logEvent(console, "warn", "demo_mode_enabled", {
        message: "RESOLVER_DEMO_MODE is on. Do not use this on a resolver that takes real payments.",
        exposes: [
          "the /demo routes: offers signed with server-generated keys, and a public webhook inbox",
          "route checks on the payer node for anyone, through /offers/:id/check",
          ...(server.publicOperatorAccess ? ["operator access for every visitor"] : [])
        ]
      });
    }
  });

  // A deploy or restart sends SIGTERM. Requests in progress are answered and
  // pending writes reach the store before the process exits.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      logEvent(console, "info", "shutdown_started", {
        signal,
        message: "finishing requests in progress, then stopping"
      });
      // Under Docker's default of ten seconds between SIGTERM and SIGKILL.
      server.shutdown({ timeoutMs: positiveInteger(process.env.RESOLVER_SHUTDOWN_TIMEOUT_MS, 8000) }).then(
        () => process.exit(0),
        (error) => {
          logError(console, error, { event: "shutdown_failed" });
          process.exit(1);
        }
      );
    });
  }
}
