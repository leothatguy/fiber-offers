import {
  ckbScriptHash,
  createOfferProof,
  createSignedOffer,
  createOfferRevocation,
  decodeOffer,
  encodeOffer,
  generateOfferKeyPair,
  isEncodedOffer,
  normalizeCkbScript,
  offerResolverUrls,
  offerToPaymentLink,
  parseCkbScript,
  PQ_ALGORITHM,
  pqKeyCommitment,
  signRecurrenceRequest,
  subscriptionId,
  verifyOffer,
  verifyOfferRevocation,
  verifyRecurrenceRequest
} from "@fiber-offers/protocol";
import { FiberNodeDiagnosticsClient, summarizeFiberChannels } from "./fiber-diagnostics.js";
import {
  FIBER_CURRENCIES,
  fiberCurrencyForNetwork,
  fiberNodeNetwork,
  networkForChainHash,
  networkForFiberCurrency
} from "./fiber-network.js";
import { fetchText, normalizeTimeoutMs } from "./http.js";
import { formatInvoiceDescription, parseInvoiceBinding } from "./invoice-binding.js";
import { normalizeParsedInvoice, verifyInvoiceForOffer } from "./invoice-verification.js";
import {
  FiberPaymentClient,
  FiberRpcClient,
  fiberPaymentStatus,
  fiberSendPaymentParams,
  toFiberDecimalQuantity,
  toFiberHexQuantity,
  waitForFiberPayment
} from "./fiber-payment.js";
import { analyzeFiberTopology, FiberTopologyClient, planDirectChannelFixture } from "./fiber-topology.js";
import { fiberNodeError, normalizeFiberPaymentFailure } from "./failures.js";
import { FiberPaymentFlowClient } from "./payment-flow.js";
import { analyzePaymentReadiness } from "./payment-readiness.js";
import { isResolverOutage } from "./resolver-failover.js";
import {
  FiberRecurringPaymentScheduler,
  InMemoryRecurringApprovalStore,
  WebStorageRecurringApprovalStore
} from "./recurrence.js";

export {
  ckbScriptHash,
  normalizeCkbScript,
  parseCkbScript,
  signRecurrenceRequest,
  subscriptionId,
  verifyRecurrenceRequest,
  createSignedOffer,
  createOfferProof,
  createOfferRevocation,
  decodeOffer,
  encodeOffer,
  isEncodedOffer,
  PQ_ALGORITHM,
  pqKeyCommitment,
  FIBER_CURRENCIES,
  fiberCurrencyForNetwork,
  fiberNodeNetwork,
  networkForChainHash,
  networkForFiberCurrency,
  normalizeParsedInvoice,
  verifyInvoiceForOffer,
  formatInvoiceDescription,
  parseInvoiceBinding,
  fiberPaymentStatus,
  waitForFiberPayment,
  FiberNodeDiagnosticsClient,
  FiberPaymentFlowClient,
  FiberPaymentClient,
  FiberRpcClient,
  FiberRecurringPaymentScheduler,
  InMemoryRecurringApprovalStore,
  WebStorageRecurringApprovalStore,
  FiberTopologyClient,
  analyzeFiberTopology,
  analyzePaymentReadiness,
  planDirectChannelFixture,
  fiberNodeError,
  fiberSendPaymentParams,
  generateOfferKeyPair,
  isResolverOutage,
  normalizeFiberPaymentFailure,
  offerResolverUrls,
  offerToPaymentLink,
  summarizeFiberChannels,
  toFiberDecimalQuantity,
  toFiberHexQuantity,
  verifyOffer,
  verifyOfferRevocation
};

const DEFAULT_RESOLVER_TIMEOUT_MS = 30000;

export async function createOffer(input, options = {}) {
  // `options.username` is the Fiber Address to register the offer under, never
  // an RPC credential.
  const rpc = options.rpcClient ?? new FiberRpcClient({
    url: options.fiberRpcUrl,
    token: options.fiberRpcToken,
    username: options.fiberRpcUsername,
    password: options.fiberRpcPassword,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl
  });
  const nodeInfo = await rpc.call(options.nodeInfoMethod ?? "node_info", []);
  const nodeId = nodeInfo?.pubkey ?? nodeInfo?.public_key ?? nodeInfo?.node_id;
  if (typeof nodeId !== "string" || !/^(02|03)[0-9a-fA-F]{64}$/.test(nodeId)) {
    const error = new Error("Fiber node_info did not return a compressed node public key");
    error.code = "FIBER_NODE_ID_UNAVAILABLE";
    throw error;
  }
  // The offer's network is signed into it, so it has to be the node's network.
  // When the node follows a public chain the network is taken from the node and
  // a conflicting explicit value is refused, rather than producing an offer no
  // invoice can ever be minted for.
  const node = fiberNodeNetwork(nodeInfo);
  if (node.network && input.network && input.network !== node.network) {
    const error = new Error(
      `offer network "${input.network}" does not match the Fiber node, which is on ${node.network}`
    );
    error.code = "OFFER_NETWORK_MISMATCH";
    error.details = { offer_network: input.network, node_network: node.network };
    throw error;
  }
  // A hybrid key, Ed25519 and ML-DSA-65 (specification 2.9), unless the caller
  // passes its own key or asks for postQuantum: false.
  const postQuantum = options.postQuantum !== false;
  const keys = options.keyPair ?? generateOfferKeyPair({ postQuantum });
  const offer = createSignedOffer(
    {
      ...input,
      network: input.network ?? node.network,
      node_id: nodeId.toLowerCase(),
      public_key: keys.publicKeyPem
    },
    keys.privateKeyPem,
    { postQuantum }
  );
  return {
    offer,
    encoded_offer: encodeOffer(offer),
    // A hybrid offer's post-quantum proof: register it with the offer.
    ...(offer.extensions?.pq_key ? { pq_proof: createOfferProof(offer, keys.privateKeyPem) } : {}),
    offer_private_key_pem: keys.privateKeyPem,
    node_identity: {
      node_id: offer.node_id,
      source: options.nodeInfoMethod ?? "node_info",
      ...(node.network ? { network: node.network, network_source: node.source } : {})
    }
  };
}

export class FiberOffersClient {
  constructor(options = {}) {
    this.resolverUrl = trimTrailingSlash(options.resolverUrl ?? "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.apiKey = options.apiKey;
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs, DEFAULT_RESOLVER_TIMEOUT_MS);
    // Accept only hybrid offers (specification 2.9) from this resolver. A
    // hybrid offer is always checked with its post-quantum proof.
    this.requirePostQuantum = Boolean(options.requirePostQuantum);

    if (typeof this.fetchImpl !== "function") {
      throw new Error("FiberOffersClient requires a fetch implementation");
    }
  }

  // A client for another resolver, with this one's fetch and timeout, such as
  // one of an offer's fallback resolvers. The API key stays with the resolver
  // it was configured for and is not passed on.
  forResolver(resolverUrl) {
    const url = trimTrailingSlash(resolverUrl);
    return new FiberOffersClient({
      resolverUrl: url,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      requirePostQuantum: this.requirePostQuantum,
      apiKey: url === this.resolverUrl ? this.apiKey : undefined
    });
  }

  // A hybrid offer is registered with its post-quantum proof, options.pqProof;
  // the resolver refuses it without one. A resolver that predates hybrid
  // offers takes the offer and drops the proof, and would then let the
  // Ed25519 key alone revoke it (specification 2.9): that is an error here
  // (PQ_PROOF_NOT_KEPT), so the merchant learns it before sharing the offer.
  async registerOffer(offerOrEncoded, options = {}) {
    const encoded_offer = typeof offerOrEncoded === "string" ? offerOrEncoded : encodeOffer(offerOrEncoded);
    const registered = await this.#request("/offers", {
      method: "POST",
      body: {
        encoded_offer,
        username: options.username,
        ...(options.pqProof ? { pq_proof: options.pqProof } : {})
      }
    });
    if (options.pqProof && registered?.pq_proof?.signature !== options.pqProof.signature) {
      const error = new Error(
        "the resolver did not keep the offer's post-quantum proof: it predates hybrid offers. Upgrade it (every replica and fallback), or make a classical offer"
      );
      error.code = "PQ_PROOF_NOT_KEPT";
      error.registered = registered;
      throw error;
    }
    return registered;
  }

  // With a hybrid key the offer is hybrid, and its proof is made and sent too.
  async createAndRegisterOffer(input, privateKeyPem, options = {}) {
    const offer = createSignedOffer(input, privateKeyPem);
    const pqProof = offer.extensions?.pq_key ? createOfferProof(offer, privateKeyPem) : undefined;
    return this.registerOffer(offer, { ...options, ...(pqProof ? { pqProof } : {}) });
  }

  async createOffer(input, options = {}) {
    return createOffer(input, options);
  }

  async createAndRegisterOfferFromNode(input, options = {}) {
    const created = await createOffer(input, options);
    const registered = await this.registerOffer(created.offer, { username: options.username, pqProof: created.pq_proof });
    return { ...created, registered };
  }

  async resolveOffer(offerOrEncoded) {
    const decoded = isEncodedOffer(offerOrEncoded) ? decodeOffer(offerOrEncoded) : offerOrEncoded;
    const offerId = typeof decoded === "string" ? decoded : decoded?.offer_id;
    if (!offerId) throw new Error("offer_id or encoded Fiber Offer is required");
    if (decoded && typeof decoded === "object") {
      const verification = verifyOffer(decoded);
      // A hybrid offer's proof comes with the resolver's answer, checked there.
      if (!verification.ok && verification.code !== "PQ_PROOF_REQUIRED") {
        const error = new Error(verification.message);
        error.code = verification.code;
        throw error;
      }
    }
    // getOffer verifies the returned offer and that it is the one asked for.
    // Its ID is the hash of its contents, so an equal ID is an equal offer.
    return this.getOffer(offerId);
  }

  async resolveAndRequestInvoice(offerOrEncoded, request, options = {}) {
    const resolved = await this.resolveOffer(offerOrEncoded);
    const invoice = await this.requestInvoice(resolved.offer_id, request, options);
    return { offer: resolved, invoice };
  }

  // The resolver is not trusted to hand back the right offer. The returned
  // offer must be validly signed and must be the one that was asked for;
  // otherwise this throws (code RESOLVED_OFFER_MISMATCH or the verification code).
  async getOffer(offerId) {
    const resolved = await this.#request(`/offers/${offerId}`);
    return verifiedOfferResponse(resolved, offerId, { requirePostQuantum: this.requirePostQuantum });
  }

  // One page: { offers, next_cursor }. Options: `limit`, `cursor` (the
  // next_cursor of the page before) and `order` ("desc", the default, is
  // newest first). next_cursor is absent on the last page.
  async listOffers(options = {}) {
    return this.#request(`/offers${pageQuery(options)}`);
  }

  // Every offer, following next_cursor to the end, or up to `maxItems`.
  async listAllOffers(options = {}) {
    return this.#everyPage((page) => this.listOffers(page), "offers", options);
  }

  async diagnostics() {
    return this.#request("/diagnostics");
  }

  offerQrUrl(offerId, payload = "link") {
    return offerQrUrl(offerId, this.resolverUrl, payload);
  }

  async checkPayment(offerOrId, request, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to check payment readiness");

    // Passing the invoice request's idempotency key lets the resolver recognise
    // a retry of an earlier request instead of counting it as a new use.
    return this.#request(`/offers/${offerId}/check`, {
      method: "POST",
      body: request,
      headers: options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : undefined
    });
  }

  // One page of an offer's resolutions: { resolutions, next_cursor }. Oldest
  // first unless `order` is "desc". Options as for listOffers.
  async getResolutions(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to list resolutions");

    return this.#request(`/offers/${offerId}/resolutions${pageQuery(options)}`);
  }

  // Every resolution of an offer, following next_cursor to the end, or up to
  // `maxItems`.
  async getAllResolutions(offerOrId, options = {}) {
    return this.#everyPage((page) => this.getResolutions(offerOrId, page), "resolutions", options);
  }

  // With `approvalId` (a subscription ID): where that subscription stands.
  // Without: a summary of the offer across all its subscriptions.
  async getRecurrenceStatus(offerOrId, approvalId = undefined) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to get recurrence status");
    const query = approvalId ? `?approval_id=${encodeURIComponent(approvalId)}` : "";
    return this.#request(`/offers/${offerId}/recurrence-status${query}`);
  }

  async revokeOffer(offerOrId, revocation) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to revoke an offer");
    return this.#request(`/offers/${offerId}`, { method: "DELETE", body: { revocation } });
  }

  // Switches an offer off on this resolver: it takes no invoice requests until
  // enableOffer. Unlike revokeOffer it needs no signature from the offer's key
  // (for an offer whose key is lost) and can be undone. The resolver records
  // which key did it and `reason`. Needs a key with the manage scope.
  async disableOffer(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to disable an offer");
    return this.#request(`/offers/${offerId}/disable`, {
      method: "POST",
      body: options.reason === undefined ? {} : { reason: options.reason }
    });
  }

  // Lifts disableOffer. A revoked offer stays revoked (OFFER_REVOKED).
  async enableOffer(offerOrId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to enable an offer");
    return this.#request(`/offers/${offerId}/enable`, { method: "POST", body: {} });
  }

  // Who the configured key is to the resolver: { authenticated, scope, key }.
  async getOperatorSession() {
    return this.#request("/operator/session");
  }

  // Named operator keys. These need a key with the admin scope.
  // { keys }: RESOLVER_API_KEY first, then every named key, revoked ones too.
  async listApiKeys() {
    return this.#request("/operator/keys");
  }

  // { key, token }. The token is in this answer only; the resolver keeps a
  // hash of it. `scope` is "read", "manage" or "admin"; `expires_at` optional.
  async createApiKey(input) {
    return this.#request("/operator/keys", {
      method: "POST",
      body: { name: input?.name, scope: input?.scope, expires_at: input?.expires_at }
    });
  }

  // Stops the key and the sessions opened with it, on every replica at once.
  async revokeApiKey(keyId) {
    if (!keyId) throw new Error("key_id is required to revoke a key");
    return this.#request(`/operator/keys/${encodeURIComponent(keyId)}`, { method: "DELETE" });
  }

  // Ends every browser session still open. { ended }
  async endOperatorSessions() {
    return this.#request("/operator/sessions", { method: "DELETE" });
  }

  async getResolution(offerOrId, resolutionId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to get a resolution");
    if (!resolutionId) throw new Error("resolution_id is required");

    return this.#request(`/offers/${offerId}/resolutions/${resolutionId}`);
  }

  async getReceipt(offerOrId, resolutionId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to get a receipt");
    if (!resolutionId) throw new Error("resolution_id is required");

    return this.#request(`/offers/${offerId}/resolutions/${resolutionId}/receipt.json`);
  }

  // Totals over the offer's whole history, and one page of its rows
  // (`rows`, `next_cursor`). Options as for listOffers. The CSV export
  // (getReconciliationCsv) always has every row.
  async getReconciliation(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to get reconciliation");

    return this.#request(`/offers/${offerId}/reconciliation.json${pageQuery(options)}`);
  }

  async getReconciliationCsv(offerOrId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to get reconciliation CSV");

    return this.#requestText(`/offers/${offerId}/reconciliation.csv`);
  }

  async createWebhook(offerOrId, webhook) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to create a webhook");

    return this.#request(`/offers/${offerId}/webhooks`, {
      method: "POST",
      body: webhook
    });
  }

  async getWebhooks(offerOrId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to list webhooks");

    return this.#request(`/offers/${offerId}/webhooks`);
  }

  async updateWebhook(offerOrId, webhookId, update) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to update a webhook");
    if (!webhookId) throw new Error("webhook_id is required");

    return this.#request(`/offers/${offerId}/webhooks/${webhookId}`, {
      method: "PATCH",
      body: update
    });
  }

  async deleteWebhook(offerOrId, webhookId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to delete a webhook");
    if (!webhookId) throw new Error("webhook_id is required");

    return this.#request(`/offers/${offerId}/webhooks/${webhookId}`, { method: "DELETE" });
  }

  async rotateWebhookSecret(offerOrId, webhookId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to rotate a webhook secret");
    if (!webhookId) throw new Error("webhook_id is required");

    return this.#request(`/offers/${offerId}/webhooks/${webhookId}/rotate-secret`, {
      method: "POST",
      body: {}
    });
  }

  async testWebhook(offerOrId, webhookId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to test a webhook");
    if (!webhookId) throw new Error("webhook_id is required");

    return this.#request(`/offers/${offerId}/webhooks/${webhookId}/test`, {
      method: "POST",
      body: {}
    });
  }

  // One page of an offer's webhook events: { events, next_cursor }. Oldest
  // first unless `order` is "desc". Options as for listOffers.
  async getWebhookEvents(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to list webhook events");

    return this.#request(`/offers/${offerId}/webhook-events${pageQuery(options)}`);
  }

  // Every webhook event of an offer, following next_cursor to the end, or up
  // to `maxItems`.
  async getAllWebhookEvents(offerOrId, options = {}) {
    return this.#everyPage((page) => this.getWebhookEvents(offerOrId, page), "events", options);
  }

  async deliverWebhookEvents(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to deliver webhook events");

    return this.#request(`/offers/${offerId}/webhook-events/deliver`, {
      method: "POST",
      body: {
        retry_failed: Boolean(options.retryFailed)
      }
    });
  }

  async deliverWebhookEvent(offerOrId, eventId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to deliver a webhook event");
    if (!eventId) throw new Error("event_id is required");

    return this.#request(`/offers/${offerId}/webhook-events/${eventId}/deliver`, {
      method: "POST",
      body: {
        retry_failed: Boolean(options.retryFailed)
      }
    });
  }

  reconciliationCsvUrl(offerOrId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to build reconciliation CSV URL");
    if (!this.resolverUrl) throw new Error("resolverUrl is required");

    return `${this.resolverUrl}/offers/${offerId}/reconciliation.csv`;
  }

  async updateResolutionStatus(offerOrId, resolutionId, update) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to update a resolution");
    if (!resolutionId) throw new Error("resolution_id is required");

    return this.#request(`/offers/${offerId}/resolutions/${resolutionId}/status`, {
      method: "POST",
      body: update
    });
  }

  async syncResolution(offerOrId, resolutionId) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to sync a resolution");
    if (!resolutionId) throw new Error("resolution_id is required");

    return this.#request(`/offers/${offerId}/resolutions/${resolutionId}/sync`, {
      method: "POST",
      body: {}
    });
  }

  async syncResolutions(offerOrId, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to sync resolutions");

    return this.#request(`/offers/${offerId}/resolutions/sync`, {
      method: "POST",
      body: {
        include_terminal: Boolean(options.includeTerminal)
      }
    });
  }

  async requestInvoice(offerOrId, request, options = {}) {
    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId.offer_id;
    if (!offerId) throw new Error("offer_id is required to request an invoice");

    return this.#request(`/offers/${offerId}/invoice`, {
      method: "POST",
      body: request,
      headers: options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : undefined
    });
  }

  async bindFiberAddress(username, offerId) {
    return this.#request("/fiber-addresses", {
      method: "POST",
      body: { username, offer_id: offerId }
    });
  }

  // Looks up `user@domain` at that domain. The configured resolver is used
  // only when it is that domain (which also lets a local http resolver serve
  // its own addresses); an address on another domain is never silently looked
  // up somewhere else. The returned offer is verified like any other.
  async resolveFiberAddress(address, options = {}) {
    const { username, domain } = parseFiberAddress(address);
    const baseUrl = trimTrailingSlash(options.baseUrl ?? this.#fiberAddressBaseUrl(domain));
    const resolved = await this.#request(`/.well-known/fiberoffer/${encodeURIComponent(username)}`, {
      baseUrl
    });
    verifiedOfferResponse(resolved, undefined, { requirePostQuantum: this.requirePostQuantum });
    if (resolved.username !== undefined && String(resolved.username).toLowerCase() !== username) {
      const error = new Error("resolver answered for a different Fiber Address than the one requested");
      error.code = "FIBER_ADDRESS_MISMATCH";
      throw error;
    }
    return resolved;
  }

  #fiberAddressBaseUrl(domain) {
    if (this.resolverUrl) {
      try {
        if (new URL(this.resolverUrl).host.toLowerCase() === domain) return this.resolverUrl;
      } catch {
        // An unparseable resolverUrl cannot be the address's domain.
      }
    }
    return `https://${domain}`;
  }

  async demoCreateOffer(input) {
    return this.#request("/demo/offers", {
      method: "POST",
      body: input
    });
  }

  // Reads a list to its end, one page per request. Options: `order`,
  // `pageSize` (the `limit` of each request) and `maxItems`, to stop early.
  async #everyPage(readPage, member, options = {}) {
    const maxItems = options.maxItems ?? Infinity;
    const items = [];
    let cursor;
    do {
      const page = await readPage({ limit: options.pageSize, order: options.order, cursor });
      items.push(...page[member]);
      cursor = page.next_cursor;
    } while (cursor && items.length < maxItems);
    return items.length > maxItems ? items.slice(0, maxItems) : items;
  }

  async #request(path, options = {}) {
    const baseUrl = trimTrailingSlash(options.baseUrl ?? this.resolverUrl);
    if (!baseUrl) throw new Error("resolverUrl is required");

    const { response, text } = await this.#send(`${baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        accept: "application/json",
        // The API key belongs to the configured resolver and is never sent to
        // another host, such as the domain of someone else's Fiber Address.
        ...(baseUrl === this.resolverUrl ? authHeaders(this.apiKey) : {}),
        ...options.headers,
        ...(options.body ? { "content-type": "application/json" } : {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // A proxy error page or a captive portal, not the resolver.
      const error = new Error(`Fiber Offers resolver returned a non-JSON response (HTTP ${response.status})`);
      error.status = response.status;
      error.code = "RESOLVER_INVALID_RESPONSE";
      error.retryable = response.status >= 500;
      const requestId = requestIdOf(response);
      if (requestId) error.request_id = requestId;
      throw error;
    }
    if (!response.ok) throw resolverError(response, body);

    return body;
  }

  async #requestText(path, options = {}) {
    const baseUrl = trimTrailingSlash(options.baseUrl ?? this.resolverUrl);
    if (!baseUrl) throw new Error("resolverUrl is required");

    const { response, text } = await this.#send(`${baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        accept: "text/csv, text/plain",
        ...(baseUrl === this.resolverUrl ? authHeaders(this.apiKey) : {})
      }
    });

    if (!response.ok) {
      // The resolver reports errors as JSON whatever the route returns on success.
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      throw resolverError(response, body, text);
    }

    return text;
  }

  async #send(url, init) {
    try {
      return await fetchText(this.fetchImpl, url, init, this.timeoutMs);
    } catch (error) {
      const timedOut = error?.kind === "timeout";
      const failure = new Error(
        timedOut
          ? `Fiber Offers resolver did not respond within ${this.timeoutMs}ms`
          : `Fiber Offers resolver could not be reached: ${error?.message ?? "request failed"}`
      );
      failure.code = timedOut ? "RESOLVER_TIMEOUT" : "RESOLVER_UNREACHABLE";
      failure.kind = timedOut ? "timeout" : "transport";
      failure.retryable = true;
      failure.cause = error;
      throw failure;
    }
  }
}

// The query string of a list request, from the options that were given.
function pageQuery(options = {}) {
  const query = new URLSearchParams();
  for (const name of ["limit", "cursor", "order"]) {
    if (options[name] !== undefined && options[name] !== null) query.set(name, String(options[name]));
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

// The error for a response the resolver refused, in one shape for every method:
// `status`, `code`, `details`, `retryable` when the resolver says so, and
// `request_id` when the resolver sent one.
function resolverError(response, body, text = undefined) {
  const error = new Error(body?.error?.message ?? (text || `Fiber Offers request failed with ${response.status}`));
  error.status = response.status;
  error.code = body?.error?.code;
  error.details = body?.error?.details;
  // The resolver says whether repeating the request can help (502/503).
  if (typeof body?.error?.details?.retryable === "boolean") error.retryable = body.error.details.retryable;
  const requestId = requestIdOf(response);
  if (requestId) error.request_id = requestId;
  return error;
}

// The resolver's ID for a request, from its x-request-id header: the
// request_id its log lines for that request carry. Quoting it lets the
// resolver's operator find what happened.
function requestIdOf(response) {
  const value = response?.headers?.get?.("x-request-id");
  return typeof value === "string" && value !== "" ? value : undefined;
}

// Checks an offer a resolver returned: validly signed, self-consistent, and,
// when `expectedOfferId` is given, the one that was asked for.
// A hybrid offer is verified with the pq_proof the resolver serves beside it.
function verifiedOfferResponse(resolved, expectedOfferId = undefined, options = {}) {
  const offer = resolved?.offer;
  let verification;
  try {
    verification = verifyOffer(offer, { pqProof: resolved?.pq_proof, requirePostQuantum: options.requirePostQuantum });
  } catch (error) {
    verification = { ok: false, code: error.code ?? "INVALID_OFFER", message: error.message };
  }
  if (!verification.ok) {
    const error = new Error(`resolver returned an offer that failed verification: ${verification.message}`);
    error.code = verification.code;
    throw error;
  }

  let encodedOfferId;
  if (typeof resolved.encoded_offer === "string") {
    try {
      encodedOfferId = decodeOffer(resolved.encoded_offer).offer_id;
    } catch {
      encodedOfferId = null;
    }
  }
  if (
    (expectedOfferId !== undefined && offer.offer_id !== expectedOfferId) ||
    (resolved.offer_id !== undefined && resolved.offer_id !== offer.offer_id) ||
    (encodedOfferId !== undefined && encodedOfferId !== offer.offer_id)
  ) {
    const error = new Error("resolver returned a different offer than the one requested");
    error.code = "RESOLVED_OFFER_MISMATCH";
    throw error;
  }
  return resolved;
}

export function parseFiberAddress(address) {
  if (typeof address !== "string" || !address.includes("@")) {
    throw new Error("Fiber Address must use username@domain");
  }

  const [username, domain, ...rest] = address.trim().toLowerCase().split("@");
  if (!username || !domain || rest.length > 0) {
    throw new Error("Fiber Address must use username@domain");
  }

  return { username, domain };
}

export function offerQrUrl(offerId, resolverUrl, payload = "link") {
  if (typeof offerId !== "string" || !/^0x[0-9a-f]{64}$/.test(offerId)) {
    throw new Error("offer_id must be a 0x-prefixed sha256 hex string");
  }

  const baseUrl = trimTrailingSlash(resolverUrl);
  if (!baseUrl) throw new Error("resolverUrl is required");

  const normalizedPayload = payload === "offer" ? "offer" : "link";
  return `${baseUrl}/offers/${offerId}/qr.svg?payload=${normalizedPayload}`;
}

function trimTrailingSlash(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\/$/, "");
}

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}
