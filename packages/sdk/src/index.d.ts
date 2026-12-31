export {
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

export type {
  CkbScript,
  CkbScriptHashType,
  SignedRecurrenceRequest,
  FiberAsset,
  FiberAssetType,
  FiberOfferExtensions,
  FiberOfferInput,
  FiberOfferNetwork,
  FiberOfferRecurrence,
  IntegerLike,
  OfferKeyPair,
  OfferPqProof,
  OfferRevocation,
  OfferVerificationResult,
  PqKeyCommitment,
  SignedFiberOffer,
  UnsignedFiberOffer
} from "@fiber-offers/protocol";

import type {
  CkbScript,
  FiberAsset,
  FiberOfferInput,
  FiberOfferNetwork,
  FiberOfferRecurrence,
  IntegerLike,
  OfferKeyPair,
  OfferPqProof,
  OfferRevocation,
  SignedFiberOffer
} from "@fiber-offers/protocol";

export type JsonObject = Record<string, unknown>;
export type OfferId = string;
export type OfferOrId = OfferId | { offer_id?: string };
export type FetchLike = (url: any, init?: any) => Promise<FetchLikeResponse>;
export type CheckStatus = "pass" | "warn" | "fail";
export type ReadinessConfidence = "low" | "medium" | "high";

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface FiberOffersClientOptions {
  resolverUrl?: string;
  fetchImpl?: FetchLike;
  apiKey?: string;
  /** Abort a resolver request that has not completed in this many milliseconds. Default 30000; 0 disables. */
  timeoutMs?: number;
  /**
   * Accept only hybrid offers (specification 2.9). A hybrid offer is always
   * checked with the post-quantum proof the resolver serves beside it.
   */
  requirePostQuantum?: boolean;
}

export interface CreateOfferOptions {
  rpcClient?: Pick<FiberRpcClient, "call">;
  fiberRpcUrl?: string;
  /** Fiber Biscuit token for the node's RPC, when the node requires one. */
  fiberRpcToken?: string;
  /** HTTP Basic credentials, for a node behind a proxy that checks them. */
  fiberRpcUsername?: string;
  fiberRpcPassword?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  nodeInfoMethod?: string;
  keyPair?: OfferKeyPair;
  /** Make a hybrid key, Ed25519 and ML-DSA-65 (the default), or a classical one with `false`. */
  postQuantum?: boolean;
  /** The Fiber Address to register the offer under. Not an RPC credential. */
  username?: string;
}

export interface CreatedOffer {
  offer: SignedFiberOffer;
  encoded_offer: string;
  /** A hybrid offer's post-quantum proof. Register it with the offer. */
  pq_proof?: OfferPqProof;
  /** The offer key; for a hybrid offer the Ed25519 and the ML-DSA-65 PKCS #8 blocks, one after the other. */
  offer_private_key_pem: string;
  node_identity: {
    node_id: string;
    source: string;
    /** Present when the node follows a public CKB chain. */
    network?: FiberOfferNetwork;
    network_source?: "config" | "chain_hash";
  };
}

/** Fiber invoice currency code for each offer network. */
export type FiberCurrency = "Fibb" | "Fibt" | "Fibd";
export const FIBER_CURRENCIES: Readonly<Record<FiberOfferNetwork, FiberCurrency>>;
/** Throws an error with code `UNSUPPORTED_NETWORK` for an unknown network. */
export function fiberCurrencyForNetwork(network: FiberOfferNetwork): FiberCurrency;
export function networkForFiberCurrency(currency: string): FiberOfferNetwork | undefined;
/** `"mainnet"` or `"testnet"` for a public CKB chain; `undefined` for any other chain. */
export function networkForChainHash(chainHash: string | undefined): "mainnet" | "testnet" | undefined;
export function fiberNodeNetwork(
  nodeInfo: { chain_hash?: string } | undefined,
  configuredNetwork?: FiberOfferNetwork
): { network: FiberOfferNetwork | undefined; source: "config" | "chain_hash" | undefined };

export interface RegisterOfferOptions {
  username?: string;
  /**
   * A hybrid offer's post-quantum proof. The resolver refuses a hybrid offer
   * without it; one that predates hybrid offers drops it, which
   * `registerOffer` reports as `PQ_PROOF_NOT_KEPT`.
   */
  pqProof?: OfferPqProof;
}

/**
 * An offer as a resolver returns it. Only `offer` is signed: verify it, and
 * check its ID, before relying on anything here.
 */
export interface RegisteredOfferResponse {
  offer_id: string;
  offer: SignedFiberOffer;
  encoded_offer: string;
  /** A hybrid offer's post-quantum proof (specification 7.1), checked by the client with the offer. */
  pq_proof?: OfferPqProof;
  fiber_address?: string;
  lookup_url?: string;
  payment_link?: string;
  /**
   * True while the offer cannot be paid: revoked by its key (`revoked_at` is
   * set) or switched off by its merchant.
   */
  disabled?: boolean;
  revoked_at?: string;
  /** Shown to operators only: who switched the offer off, when and why. */
  operator_disabled?: OperatorDisabledRecord;
  /** False when the stored offer no longer passes verification and cannot be paid. */
  valid?: boolean;
  invalid_code?: string;
  invalid_reason?: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface OperatorDisabledRecord {
  disabled_at: string;
  key_id?: string;
  key_name?: string;
  reason?: string;
}

/** "read" covers operator reads; "manage" also changes them; "admin" also keys and sessions. */
export type OperatorScope = "read" | "manage" | "admin";

export interface OperatorApiKey {
  /** `key_env` for RESOLVER_API_KEY, otherwise `key_` and 16 characters. */
  id: string;
  name: string;
  scope: OperatorScope;
  /** True for RESOLVER_API_KEY, which is configured, not stored. */
  from_environment?: boolean;
  /** False once revoked or expired. */
  usable?: boolean;
  created_by?: string;
  created_at?: string;
  expires_at?: string;
  revoked_at?: string;
  revoked_by?: string;
  /** Updated at most once a minute. */
  last_used_at?: string;
}

export interface CreateApiKeyInput {
  name: string;
  scope: OperatorScope;
  /** ISO 8601 date and time in the future. */
  expires_at?: string;
}

export interface CreatedApiKey {
  key: OperatorApiKey;
  /** The key itself. It is in this answer only. */
  token: string;
}

export interface OperatorSessionStatus {
  auth_required: boolean;
  authenticated: boolean;
  scope: OperatorScope | null;
  key: { id: string; name: string } | null;
  public_operator_access: boolean;
  demo_mode: boolean;
}

/** What resolving a Fiber Address returns: the offer, and the name that was asked for. */
export interface FiberAddressResponse extends RegisteredOfferResponse {
  username: string;
  address: string;
}

export interface FiberAddressBinding {
  username: string;
  offer_id: string;
  address: string;
  lookup_url: string;
}

/** A demo resolver signs the offer itself and hands back the key it made. */
export interface DemoOfferResponse extends RegisteredOfferResponse {
  public_key_pem: string;
  offer_private_key_pem: string;
}

export interface RevokedOfferResponse {
  offer_id: string;
  revoked: true;
  revoked_at?: string;
}

export interface OfferListItem {
  offer_id: string;
  description?: string;
  network?: string;
  assets?: FiberAsset[];
  amount_min?: string;
  amount_max?: string;
  single_use?: boolean;
  disabled?: boolean;
  revoked_at?: string;
  operator_disabled?: OperatorDisabledRecord;
  fiber_address?: string;
  payment_link?: string;
  /** False when the stored offer no longer passes verification and cannot be paid. */
  valid?: boolean;
  invalid_code?: string;
  invalid_reason?: string;
  created_at?: string;
  updated_at?: string;
}

/** Which page of a list to read. */
export interface ListPageOptions {
  /** 1 to 500. The resolver's default is 100. */
  limit?: number;
  /** The `next_cursor` of the page before. */
  cursor?: string;
  /** By time of creation. Offers default to "desc" (newest first), resolutions and events to "asc". */
  order?: "asc" | "desc";
}

/** How to read a list to its end. */
export interface ListAllOptions {
  order?: "asc" | "desc";
  /** The `limit` of each request. */
  pageSize?: number;
  /** Stop after this many items. */
  maxItems?: number;
}

export interface OfferListResponse {
  offers: OfferListItem[];
  /** Present when another page follows. */
  next_cursor?: string;
}

export interface PaymentRequest {
  amount: IntegerLike;
  asset?: FiberAsset;
  invoice?: string;
  payment_request?: string;
  metadata?: JsonObject;
  [key: string]: unknown;
}

export interface WebhookRegistrationInput {
  url: string;
  events?: WebhookEventType[];
  secret?: string;
  [key: string]: unknown;
}

export type WebhookEventType =
  | "invoice.created"
  | "invoice.received"
  | "invoice.paid"
  | "invoice.expired"
  | "invoice.failed"
  | "invoice.cancelled";

export interface WebhookSubscription {
  id: string;
  offer_id: string;
  url: string;
  events: WebhookEventType[];
  secret_hint?: string;
  disabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface WebhookCreateResponse extends WebhookSubscription {
  signing_secret: string;
}

export interface WebhookListResponse {
  offer_id: string;
  webhooks: WebhookSubscription[];
}

export interface WebhookUpdateInput {
  url?: string;
  events?: WebhookEventType[];
  disabled?: boolean;
}

export interface WebhookDeliveryOptions {
  retryFailed?: boolean;
}

export interface SyncResolutionsOptions {
  includeTerminal?: boolean;
}

export interface InvoiceRequestOptions {
  idempotencyKey?: string;
}

export interface ResolutionStatusUpdate {
  status: string;
  source?: string;
  settlement?: JsonObject;
  metadata?: JsonObject;
  [key: string]: unknown;
}

export interface FiberAddressParts {
  username: string;
  domain: string;
}

/**
 * Shape of the errors `FiberOffersClient` throws when a resolver cannot be
 * reached or refuses a request.
 */
export interface FiberOffersRequestError extends Error {
  /** The resolver's error code, or `RESOLVER_UNREACHABLE`, `RESOLVER_TIMEOUT`, `RESOLVER_INVALID_RESPONSE`. */
  code?: string;
  /** The HTTP status, when the resolver answered. */
  status?: number;
  details?: Record<string, unknown>;
  /** Whether repeating the same request may succeed. */
  retryable?: boolean;
  /** `timeout` or `transport` when the resolver did not answer. */
  kind?: "timeout" | "transport";
  /**
   * The resolver's ID for the request (its `x-request-id` header): the
   * `request_id` its log lines carry. Quote it when reporting a failure.
   */
  request_id?: string;
  /** Resolvers skipped before this error, when the request failed over. */
  resolver_failures?: ResolverFailure[];
}

/**
 * Methods marked "operator only" call routes that need the resolver's API key
 * (`apiKey` option). Everything else is the payment path and needs no key.
 */
export class FiberOffersClient {
  resolverUrl: string;
  fetchImpl: FetchLike;
  apiKey?: string;
  requirePostQuantum: boolean;
  constructor(options?: FiberOffersClientOptions);
  /**
   * A client for another resolver, such as one of an offer's fallback
   * resolvers, with this client's fetch and timeout. The API key is passed on
   * only when `resolverUrl` is this client's own resolver.
   */
  forResolver(resolverUrl: string): FiberOffersClient;
  /** Operator only: the resolver requires its API key. */
  registerOffer(offerOrEncoded: SignedFiberOffer | string, options?: RegisterOfferOptions): Promise<RegisteredOfferResponse>;
  createAndRegisterOffer(
    input: FiberOfferInput,
    privateKeyPem: string,
    options?: RegisterOfferOptions
  ): Promise<RegisteredOfferResponse>;
  createOffer(input: Omit<FiberOfferInput, "node_id" | "public_key">, options: CreateOfferOptions): Promise<CreatedOffer>;
  createAndRegisterOfferFromNode(
    input: Omit<FiberOfferInput, "node_id" | "public_key">,
    options: CreateOfferOptions
  ): Promise<CreatedOffer & { registered: RegisteredOfferResponse }>;
  resolveOffer(offerOrEncoded: SignedFiberOffer | OfferId | string): Promise<RegisteredOfferResponse>;
  resolveAndRequestInvoice(
    offerOrEncoded: SignedFiberOffer | OfferId | string,
    request: PaymentRequest,
    options?: InvoiceRequestOptions
  ): Promise<{ offer: RegisteredOfferResponse; invoice: InvoiceResolutionResponse }>;
  getOffer(offerId: OfferId): Promise<RegisteredOfferResponse>;
  /** Operator only: the resolver requires its API key. */
  listOffers(options?: ListPageOptions): Promise<OfferListResponse>;
  /** Operator only. Every offer, read a page at a time. */
  listAllOffers(options?: ListAllOptions): Promise<OfferListItem[]>;
  /** Operator only: the resolver requires its API key. */
  diagnostics(): Promise<ResolverDiagnostics>;
  offerQrUrl(offerId: OfferId, payload?: "link" | "offer"): string;
  checkPayment(
    offerOrId: OfferOrId,
    request: PaymentRequest,
    options?: InvoiceRequestOptions
  ): Promise<PaymentReadiness>;
  /** Operator only: the resolver requires its API key. */
  getResolutions(offerOrId: OfferOrId, options?: ListPageOptions): Promise<ResolutionListResponse>;
  /** Operator only. Every resolution of the offer, read a page at a time. */
  getAllResolutions(offerOrId: OfferOrId, options?: ListAllOptions): Promise<ResolutionRecord[]>;
  /**
   * With a subscription ID: where that subscription stands (no key needed; the
   * ID is known only to its payer). Without one: the summary across all
   * subscribers, which is operator only.
   */
  getRecurrenceStatus(offerOrId: OfferOrId, approvalId?: string): Promise<RecurrenceStatus>;
  /** Needs no API key: the revocation is signed by the offer key (`createOfferRevocation`). */
  revokeOffer(offerOrId: OfferOrId, revocation: OfferRevocation): Promise<RevokedOfferResponse>;
  /**
   * Manage scope. Switches the offer off on this resolver until `enableOffer`:
   * no signature from the offer's key, can be undone, recorded with the key.
   */
  disableOffer(offerOrId: OfferOrId, options?: { reason?: string }): Promise<RegisteredOfferResponse>;
  /** Manage scope. A revoked offer cannot be switched back on (OFFER_REVOKED). */
  enableOffer(offerOrId: OfferOrId): Promise<RegisteredOfferResponse>;
  /** Who the configured key is to the resolver. */
  getOperatorSession(): Promise<OperatorSessionStatus>;
  /** Admin scope. RESOLVER_API_KEY first, then every named key, revoked ones too. */
  listApiKeys(): Promise<{ keys: OperatorApiKey[] }>;
  /** Admin scope. The token is returned once; the resolver keeps only a hash. */
  createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey>;
  /** Admin scope. Stops the key and its sessions on every replica at once. */
  revokeApiKey(keyId: string): Promise<{ key: OperatorApiKey }>;
  /** Admin scope. Ends every browser session still open. */
  endOperatorSessions(): Promise<{ ended: number }>;
  getResolution(offerOrId: OfferOrId, resolutionId: string): Promise<ResolutionRecord>;
  getReceipt(offerOrId: OfferOrId, resolutionId: string): Promise<JsonObject>;
  /** Operator only: the resolver requires its API key. */
  /**
   * Operator only. Totals over the offer's whole history and one page of its
   * rows (`rows`, `next_cursor`).
   */
  getReconciliation(offerOrId: OfferOrId, options?: ListPageOptions): Promise<JsonObject>;
  /** Operator only: the resolver requires its API key. */
  getReconciliationCsv(offerOrId: OfferOrId): Promise<string>;
  /** Operator only: the resolver requires its API key. */
  createWebhook(offerOrId: OfferOrId, webhook: WebhookRegistrationInput): Promise<WebhookCreateResponse>;
  /** Operator only: the resolver requires its API key. */
  getWebhooks(offerOrId: OfferOrId): Promise<WebhookListResponse>;
  /** Operator only: the resolver requires its API key. */
  updateWebhook(offerOrId: OfferOrId, webhookId: string, update: WebhookUpdateInput): Promise<WebhookSubscription>;
  /** Operator only: the resolver requires its API key. */
  deleteWebhook(offerOrId: OfferOrId, webhookId: string): Promise<JsonObject>;
  /** Operator only: the resolver requires its API key. */
  rotateWebhookSecret(offerOrId: OfferOrId, webhookId: string): Promise<WebhookCreateResponse>;
  /** Operator only: the resolver requires its API key. */
  testWebhook(offerOrId: OfferOrId, webhookId: string): Promise<WebhookDeliveryResult>;
  /** Operator only: the resolver requires its API key. */
  getWebhookEvents(offerOrId: OfferOrId, options?: ListPageOptions): Promise<WebhookEventListResponse>;
  /** Operator only. Every webhook event of the offer, read a page at a time. */
  getAllWebhookEvents(offerOrId: OfferOrId, options?: ListAllOptions): Promise<WebhookEventRecord[]>;
  /** Operator only: the resolver requires its API key. */
  deliverWebhookEvents(offerOrId: OfferOrId, options?: WebhookDeliveryOptions): Promise<WebhookDeliveryResult>;
  /** Operator only: the resolver requires its API key. */
  deliverWebhookEvent(offerOrId: OfferOrId, eventId: string, options?: WebhookDeliveryOptions): Promise<WebhookDeliveryResult>;
  /** The URL only; fetching it needs the API key or an operator session. */
  reconciliationCsvUrl(offerOrId: OfferOrId): string;
  /** Operator only: the resolver requires its API key. */
  updateResolutionStatus(
    offerOrId: OfferOrId,
    resolutionId: string,
    update: ResolutionStatusUpdate
  ): Promise<ResolutionRecord>;
  /** Operator only: the resolver requires its API key. */
  syncResolution(offerOrId: OfferOrId, resolutionId: string): Promise<ResolutionSyncResult>;
  /** Operator only: the resolver requires its API key. */
  syncResolutions(offerOrId: OfferOrId, options?: SyncResolutionsOptions): Promise<BatchResolutionSyncResult>;
  requestInvoice(
    offerOrId: OfferOrId,
    request: PaymentRequest,
    options?: InvoiceRequestOptions
  ): Promise<InvoiceResolutionResponse>;
  /** Operator only: the resolver requires its API key. */
  bindFiberAddress(username: string, offerId: string): Promise<FiberAddressBinding>;
  resolveFiberAddress(address: string, options?: { baseUrl?: string }): Promise<FiberAddressResponse>;
  /**
   * Operator only, and only on a resolver running with RESOLVER_DEMO_MODE=true:
   * the resolver generates the offer's key and signs for you. Use createOffer
   * for anything real, so the key never leaves your side.
   */
  demoCreateOffer(input: JsonObject): Promise<DemoOfferResponse>;
}

export function parseFiberAddress(address: string): FiberAddressParts;
export function offerQrUrl(offerId: OfferId, resolverUrl: string, payload?: "link" | "offer"): string;

export interface FiberRpcClientOptions {
  url: string;
  /**
   * Fiber Biscuit token, sent as `Authorization: Bearer`. Required by a node
   * started with `rpc.biscuit_public_key`; it names the methods its holder may
   * call. Takes precedence over `username`/`password`.
   */
  token?: string;
  /** HTTP Basic credentials, for a node behind a proxy that checks them. */
  username?: string;
  password?: string;
  fetchImpl?: FetchLike;
  /** Abort a call that has not completed in this many milliseconds. Default 15000; 0 disables. */
  timeoutMs?: number;
}

/**
 * Shape of every error thrown by `FiberRpcClient.call`.
 * `retryable` says whether repeating the same call could succeed.
 */
export interface FiberRpcError extends Error {
  kind: "transport" | "timeout" | "http" | "rpc" | "invalid_response";
  /** The node's JSON-RPC error code for kind "rpc", otherwise a `FIBER_RPC_*` string. */
  code: string | number;
  retryable: boolean;
  status: 502;
  http_status?: number;
  details: {
    method: string;
    url: string;
    error?: unknown;
    http_status?: number;
    cause_code?: string;
  };
}

export class FiberRpcClient {
  url: string;
  token?: string;
  username?: string;
  password?: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  constructor(options: FiberRpcClientOptions);
  /**
   * Calls a method of the node. A call the node refused because its check of
   * the token timed out was never run, and is sent again up to three times
   * within `timeoutMs`; every other failure is thrown at once.
   */
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
}

export function createOffer(
  input: Omit<FiberOfferInput, "node_id" | "public_key">,
  options: CreateOfferOptions
): Promise<CreatedOffer>;

export interface FiberPaymentClientOptions extends Partial<FiberRpcClientOptions> {
  rpc?: Pick<FiberRpcClient, "call">;
}

export interface FiberSendPaymentOptions {
  timeout?: IntegerLike;
  timeoutSeconds?: IntegerLike;
  max_fee_amount?: IntegerLike;
  maxFeeAmount?: IntegerLike;
  max_fee_rate?: IntegerLike;
  maxFeeRate?: IntegerLike;
  max_parts?: IntegerLike;
  maxParts?: IntegerLike;
  trampoline_hops?: string[] | string;
  trampolineHops?: string[] | string;
  hop_hints?: unknown;
  hopHints?: unknown;
  keysend?: boolean;
  udt_type_script?: unknown;
  udtTypeScript?: unknown;
  allow_self_payment?: boolean;
  allowSelfPayment?: boolean;
  custom_records?: JsonObject;
  customRecords?: JsonObject;
  dry_run?: boolean;
  dryRun?: boolean;
  diagnostics?: FiberTopologyDiagnostics;
  stage?: string;
  [key: string]: unknown;
}

export interface FiberSendPaymentParams {
  invoice: string;
  timeout?: string;
  max_fee_amount?: string;
  max_fee_rate?: string;
  max_parts?: string;
  trampoline_hops?: string[];
  hop_hints?: unknown;
  keysend?: boolean;
  udt_type_script?: unknown;
  allow_self_payment?: boolean;
  custom_records?: JsonObject;
  dry_run?: boolean;
}

export interface FiberPaymentResult {
  payment_hash?: string;
  fee?: string;
  routers?: unknown[];
  [key: string]: unknown;
}

export interface FiberRouteCheckOk {
  ok: true;
  payable: true;
  stage?: string;
  params?: FiberSendPaymentParams;
  dry_run?: FiberPaymentResult;
  payment_hash?: string;
  fee?: string;
  routers?: unknown[];
}

export interface FiberRouteCheckFailure {
  ok: false;
  payable: false;
  stage?: string;
  params?: FiberSendPaymentParams;
  failure: FiberPaymentFailure;
}

export type FiberRouteCheckResult = FiberRouteCheckOk | FiberRouteCheckFailure;

export class FiberPaymentClient {
  rpc: Pick<FiberRpcClient, "call">;
  constructor(options?: FiberPaymentClientOptions);
  sendPayment<T = FiberPaymentResult>(invoice: string, options?: FiberSendPaymentOptions): Promise<T>;
  dryRunPayment<T = FiberPaymentResult>(invoice: string, options?: FiberSendPaymentOptions): Promise<T>;
  checkPaymentRoute(invoice: string, options?: FiberSendPaymentOptions): Promise<FiberRouteCheckResult>;
  /** The payer node's own reading of an invoice (`parse_invoice`). */
  parseInvoice<T = { invoice: FiberParsedInvoice }>(invoice: string): Promise<T>;
  getPayment<T = FiberPaymentResult>(paymentHash: string): Promise<T>;
  /** Polls `get_payment` until the payment is `Success` or `Failed`, or the deadline passes. */
  waitForPayment(paymentHash: string, options?: WaitForPaymentOptions): Promise<PaymentWaitOutcome>;
}

export type FiberPaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

export interface WaitForPaymentOptions {
  /** Default 60000. `0` checks once. */
  timeoutMs?: number;
  /** Default 1000. */
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PaymentWaitOutcome {
  /** True once the node reports `Success` or `Failed`. */
  settled: boolean;
  status: FiberPaymentStatus | "Unknown";
  payment?: FiberPaymentResult;
  error?: unknown;
}

/**
 * `send_payment` returning only means the node accepted the request. This
 * polls until the payment settles. Throws when the node has no such payment.
 */
export function waitForFiberPayment(
  getPayment: (paymentHash: string) => Promise<FiberPaymentResult>,
  paymentHash: string,
  options?: WaitForPaymentOptions
): Promise<PaymentWaitOutcome>;
export function fiberPaymentStatus(payment: unknown): FiberPaymentStatus | undefined;

/** A Fiber invoice as a node reports it. Optional fields arrive in `data.attrs`. */
export interface FiberParsedInvoice {
  currency: string;
  amount?: string;
  signature?: string;
  data: {
    timestamp?: string;
    payment_hash?: string;
    attrs?: Array<Record<string, unknown>>;
  };
}

export interface InvoiceVerificationCheck {
  id: "invoice_format" | "payee" | "amount" | "currency" | "asset" | "expiry" | "binding" | "payment_hash";
  status: "pass" | "fail";
  code?: string;
  message: string;
  details?: JsonObject;
}

/** What the invoice really commits to, as read by the payer node. */
export interface VerifiedInvoiceSummary {
  currency?: string;
  amount?: string;
  payment_hash?: string;
  payee_public_key?: string;
  description?: string;
  /** The offer and resolution named by the description's commitment. */
  offer_id?: string;
  resolution_id?: string;
  type_script_hash?: string;
  expires_at?: string;
}

export interface InvoiceVerificationOutcome {
  ok: boolean;
  checks: InvoiceVerificationCheck[];
  invoice?: VerifiedInvoiceSummary;
  failure?: { code: string; summary: string; details?: JsonObject; next_actions: string[] };
}

/**
 * Checks that an invoice is the one a signed offer entitles the payer to: same
 * payee node, amount, network and asset, and not expired. `parsed` must come
 * from the payer's own node. Verify the offer's signature first.
 */
export function verifyInvoiceForOffer(input: {
  offer: SignedFiberOffer;
  request: PaymentRequest;
  parsed: unknown;
  expectedPaymentHash?: string;
  /** The resolution the resolver said the invoice belongs to. */
  expectedResolutionId?: string;
  /** Default true: an invoice that names no offer is rejected. */
  requireBinding?: boolean;
  now?: number;
}): InvoiceVerificationOutcome;
export function normalizeParsedInvoice(parsed: unknown): JsonObject | undefined;

/**
 * The description a resolver gives an invoice: the offer's own description
 * followed by a commitment, `(fiberoffer:<offer_id>:<resolution_id>)`.
 */
export function formatInvoiceDescription(
  offer: { offer_id: string; description?: string },
  resolutionId?: string
): string;
/** Reads the commitment at the end of an invoice description. */
export function parseInvoiceBinding(
  description: string | undefined
): { offer_id: string; resolution_id?: string } | undefined;

export function fiberSendPaymentParams(invoice: string, options?: FiberSendPaymentOptions): FiberSendPaymentParams;
export function toFiberHexQuantity(value: IntegerLike): string;
export function toFiberDecimalQuantity(value: IntegerLike): string;

export interface FiberNodeDiagnosticsClientOptions extends Partial<FiberRpcClientOptions> {
  rpc?: Pick<FiberRpcClient, "call">;
}

export class FiberNodeDiagnosticsClient {
  rpc: Pick<FiberRpcClient, "call">;
  constructor(options?: FiberNodeDiagnosticsClientOptions);
  inspectNode(): Promise<FiberNodeInspection>;
  payerDiagnostics(): Promise<{ payer: FiberTopologyRoleSnapshot }>;
}

export interface FiberNodeInspection {
  node: FiberNodeSummary;
  peers: FiberPeersSummary;
  channels: FiberChannelsSummary;
  pending_channels: FiberPendingChannelsSummary;
}

export interface FiberNodeSummary {
  node_id?: string;
  pubkey?: string;
  version?: string;
  network?: string;
  chain?: string;
  peers_count?: string;
  channel_count?: string;
  open_channel_auto_accept_min_ckb_funding_amount?: string;
  auto_accept_channel_ckb_funding_amount?: string;
  addresses?: unknown;
}

export interface FiberPeersSummary {
  count: number;
  pubkeys: string[];
  peers: FiberPeer[];
}

export interface FiberPeer {
  pubkey?: string;
  address?: string;
}

export interface FiberChannelsSummary {
  total: number;
  ready: number;
  enabled: number;
  disabled: number;
  public: number;
  private: number;
  ckb: number;
  udt: number;
  usable_outbound: number;
  usable_inbound: number;
  local_balance_total: string;
  local_balance_total_hex: string;
  remote_balance_total: string;
  remote_balance_total_hex: string;
  pending_tlc_count: number;
  counterparties: FiberChannelCounterparty[];
  offline_counterparties: string[];
}

export interface FiberPendingChannelsSummary {
  total: number;
  opening: number;
  failed: number;
  counterparties: FiberPendingChannelCounterparty[];
}

export interface FiberChannelCounterparty {
  pubkey: string;
  connected: boolean;
  channels: number;
  public: number;
  private: number;
  local_balance_total: string;
  local_balance_total_hex: string;
  remote_balance_total: string;
  remote_balance_total_hex: string;
  pending_tlc_count: number;
}

export interface FiberPendingChannelCounterparty {
  pubkey: string;
  connected: boolean;
  channels: number;
  opening: number;
  failed: number;
  local_balance_total: string;
  local_balance_total_hex: string;
  remote_balance_total: string;
  remote_balance_total_hex: string;
  opening_local_balance_total: string;
  opening_local_balance_total_hex: string;
  opening_remote_balance_total: string;
  opening_remote_balance_total_hex: string;
  states: string[];
  opening_states: string[];
  channel_ids: string[];
  opening_channel_ids: string[];
  failure_details: unknown[];
}

export function summarizeFiberChannels(channelsResult: unknown, peerPubkeys?: string[]): FiberChannelsSummary;

export interface FiberTopologyClientOptions {
  merchant?: string | FiberNodeDiagnosticsClientOptions;
  payer?: string | FiberNodeDiagnosticsClientOptions;
  merchantRpcUrl?: string;
  payerRpcUrl?: string;
  merchantClient?: FiberNodeDiagnosticsClient;
  payerClient?: FiberNodeDiagnosticsClient;
  paymentClient?: FiberPaymentClient;
  fetchImpl?: FetchLike;
}

export class FiberTopologyClient {
  merchantRpcUrl?: string;
  payerRpcUrl?: string;
  merchant: FiberNodeDiagnosticsClient;
  payer: FiberNodeDiagnosticsClient;
  paymentClient?: FiberPaymentClient;
  constructor(options?: FiberTopologyClientOptions);
  inspectPair(): Promise<FiberTopologyReport>;
  checkInvoiceRoute(invoice: string, options?: FiberSendPaymentOptions & { paymentClient?: FiberPaymentClient }): Promise<FiberTopologyReport>;
}

export interface AnalyzeFiberTopologyInput {
  merchant?: FiberNodeInspection | { [key: string]: unknown };
  payer?: FiberNodeInspection | { [key: string]: unknown };
  merchantRpcUrl?: string;
  payerRpcUrl?: string;
}

export function analyzeFiberTopology(input?: AnalyzeFiberTopologyInput): FiberTopologyReport;

export interface FiberTopologyReport {
  ok: boolean;
  status: "ready" | "degraded" | "blocked" | "opening";
  summary: string;
  readiness: {
    deterministic_local_payment: boolean;
    direct_channel_ready: boolean;
    direct_channel_opening: boolean;
    shared_online_counterparty_count: number;
    dry_run_required: boolean;
  };
  merchant: FiberTopologyRoleSnapshot;
  payer: FiberTopologyRoleSnapshot;
  direct_channel: FiberDirectChannelReport;
  common_channel_counterparties: string[];
  online_common_channel_counterparties: string[];
  route_candidates: FiberRouteCandidates;
  blockers: ReadinessIssue[];
  warnings: ReadinessIssue[];
  next_actions: string[];
  fixture_recommendation: JsonObject;
  diagnostics: FiberTopologyDiagnostics;
  route_check?: FiberRouteCheckResult;
}

export interface FiberTopologyRoleSnapshot {
  rpc_url?: string;
  pubkey?: string;
  node_id?: string;
  version?: string;
  network?: string;
  chain?: string;
  peers_count?: string;
  channel_count?: string;
  open_channel_auto_accept_min_ckb_funding_amount?: string;
  auto_accept_channel_ckb_funding_amount?: string;
  addresses?: unknown;
  peers: string[];
  peer_details: FiberPeer[];
  channels: FiberChannelsSummary;
  pending_channels: FiberPendingChannelsSummary;
}

export interface FiberDirectChannelReport {
  payer_to_merchant: boolean;
  merchant_to_payer: boolean;
  pending_payer_to_merchant: boolean;
  pending_merchant_to_payer: boolean;
  opening: boolean;
  partial_opening: boolean;
  ready: boolean;
  payer_connected_to_merchant: boolean;
  merchant_connected_to_payer: boolean;
  usable_for_payer_to_merchant: boolean;
  payer_local_balance_total: string;
  payer_local_balance_total_hex: string;
  merchant_remote_balance_total: string;
  merchant_remote_balance_total_hex: string;
  payer_view?: FiberChannelCounterparty;
  merchant_view?: FiberChannelCounterparty;
  pending_payer_view?: FiberPendingChannelCounterparty;
  pending_merchant_view?: FiberPendingChannelCounterparty;
}

export interface FiberRouteCandidates {
  direct?: {
    payer_pubkey?: string;
    merchant_pubkey?: string;
    payer_local_balance_total: string;
    payer_local_balance_total_hex: string;
  };
  shared_counterparties: Array<{
    pubkey: string;
    online_from_payer: boolean;
    online_from_merchant: boolean;
    online_from_both: boolean;
  }>;
}

export interface FiberTopologyDiagnostics {
  merchant?: FiberTopologyRoleSnapshot;
  payer?: FiberTopologyRoleSnapshot;
  direct_channel?: {
    merchant_to_payer: boolean;
    payer_to_merchant: boolean;
  };
  common_channel_counterparties?: string[];
}

export interface DirectChannelFixtureOptions {
  fundingAmount?: IntegerLike;
  funding_amount?: IntegerLike;
  fundingUdtTypeScript?: CkbScript;
  funding_udt_type_script?: CkbScript;
  channelFundingAmount?: IntegerLike;
  channel_funding_amount?: IntegerLike;
  acceptFundingAmount?: IntegerLike;
  accept_funding_amount?: IntegerLike;
  merchantAcceptFundingAmount?: IntegerLike;
  merchant_accept_funding_amount?: IntegerLike;
  publicChannel?: boolean;
  public_channel?: boolean;
  oneWay?: boolean;
  one_way?: boolean;
  merchantPeerAddress?: string;
  merchant_peer_address?: string;
  payerRpcUrl?: string;
  payer_rpc_url?: string;
  merchantRpcUrl?: string;
  merchant_rpc_url?: string;
  merchantPubkey?: string;
  merchant_pubkey?: string;
}

export interface DirectChannelFixtureStep {
  id: "connect_peer" | "open_channel" | "accept_channel" | string;
  rpc_url?: string;
  rpc_method?: string;
  rpc_params?: JsonObject;
  command?: string;
}

export interface DirectChannelFixturePlan {
  ok: boolean;
  status:
    | "already_ready"
    | "missing_input"
    | "ready_to_accept"
    | "already_opening"
    | "stalled_opening"
    | "ready_to_execute";
  execute_guard: "FIBER_FIXTURE_OPEN_DIRECT_CHANNEL=true";
  summary: string;
  already_ready: boolean;
  already_opening: boolean;
  stalled_opening: boolean;
  accept_needed: boolean;
  connect_needed: boolean;
  open_needed: boolean;
  missing: string[];
  payer_rpc_url?: string;
  merchant_rpc_url?: string;
  merchant_pubkey?: string;
  merchant_peer_address?: string;
  funding_amount?: string;
  funding_amount_hex?: string;
  funding_udt_type_script?: CkbScript;
  funding_udt_type_script_hash?: string;
  accept_temporary_channel_id?: string;
  accept_funding_amount?: string;
  accept_funding_amount_hex?: string;
  public_channel: boolean;
  one_way: boolean;
  steps: DirectChannelFixtureStep[];
  post_checks: string[];
  warning: string;
}

export function planDirectChannelFixture(
  topology: FiberTopologyReport,
  options?: DirectChannelFixtureOptions
): DirectChannelFixturePlan;

export interface PaymentReadinessInput {
  offer_id?: string;
  amount?: IntegerLike;
  asset?: FiberAsset;
  request?: PaymentRequest;
  topology?: Partial<FiberTopologyReport> & JsonObject;
  routeCheck?: FiberRouteCheckResult;
  route_check?: FiberRouteCheckResult;
  invoice?: string;
  payment_request?: string;
  paymentRequest?: string;
  invoice_mode?: string;
  payment_link?: string;
  checks?: ReadinessCheck[];
}

export interface ReadinessCheck {
  id: string;
  status: CheckStatus;
  message: string;
  code?: string;
  details?: JsonObject;
  likely_causes?: string[];
  next_actions?: string[];
}

export interface ReadinessIssue {
  code?: string;
  summary: string;
  details?: JsonObject;
  likely_causes?: string[];
  next_actions?: string[];
}

export interface FiberTopologySnapshot {
  ok?: boolean;
  configured?: boolean;
  status?: string;
  summary?: string;
  readiness?: JsonObject;
  direct_channel?: FiberDirectChannelReport;
  route_candidates?: FiberRouteCandidates;
  common_channel_counterparties?: string[];
  online_common_channel_counterparties?: string[];
  blockers?: ReadinessIssue[];
  warnings?: ReadinessIssue[];
  next_actions?: string[];
  error?: JsonObject;
}

export interface PaymentReadiness {
  offer_id?: string;
  ok: boolean;
  ready: boolean;
  payable?: boolean;
  confidence: ReadinessConfidence;
  code?: string;
  summary: string;
  amount?: IntegerLike;
  asset?: FiberAsset;
  invoice_mode?: string;
  payment_link?: string;
  checks: ReadinessCheck[];
  blockers: ReadinessIssue[];
  warnings: ReadinessIssue[];
  next_actions: string[];
  next_action: "fix_request" | "send_payment" | "run_route_dry_run" | "request_invoice" | string;
  topology?: FiberTopologySnapshot;
  route_check?: FiberRouteCheckResult;
  failure?: FiberPaymentFailure | ReadinessIssue;
}

export function analyzePaymentReadiness(input?: PaymentReadinessInput): PaymentReadiness;

export interface FiberPaymentFailure {
  code: string;
  summary: string;
  fiber_error?: FiberNodeError;
  likely_causes: string[];
  next_actions: string[];
  route_context?: JsonObject;
}

export interface FiberNodeError {
  method?: string;
  url?: string;
  code?: string | number;
  message?: string;
  data?: unknown;
  details?: unknown;
}

export function normalizeFiberPaymentFailure(
  error: unknown,
  options?: { stage?: string; diagnostics?: FiberTopologyDiagnostics }
): FiberPaymentFailure | undefined;
export function fiberNodeError(error: unknown): FiberNodeError;

/** `getOffer` lets the flow fetch and verify the signed offer when given only an ID. */
/**
 * With `forResolver`, the flow can try an offer's fallback resolvers when the
 * one in use is down. Without it, it uses this resolver alone.
 */
export type PaymentFlowResolver = Pick<FiberOffersClient, "checkPayment" | "requestInvoice"> &
  Partial<Pick<FiberOffersClient, "getOffer" | "resolverUrl">> & {
    forResolver?(resolverUrl: string): PaymentFlowResolver;
  };

/** A resolver the flow moved on from: it could not be reached, timed out, or failed with a 5xx. */
export interface ResolverFailure {
  resolver_url: string;
  /** `RESOLVER_UNREACHABLE`, `RESOLVER_TIMEOUT`, or the code of the 5xx. */
  code: string;
  status?: number;
  /** That resolver's ID for the request, when it answered. */
  request_id?: string;
}

/**
 * Whether a failed resolver request may go to the offer's next resolver: a
 * transport failure, a timeout or a 5xx. Never a 4xx.
 */
export function isResolverOutage(error: unknown): boolean;
/** `parseInvoice` is required to verify an invoice, and so to execute a payment. */
export type PaymentFlowPayer = Partial<
  Pick<FiberPaymentClient, "checkPaymentRoute" | "sendPayment" | "parseInvoice" | "getPayment">
>;

export interface FiberPaymentFlowClientOptions {
  resolverClient?: PaymentFlowResolver;
  resolver?: PaymentFlowResolver;
  paymentClient?: PaymentFlowPayer;
  payerPaymentClient?: PaymentFlowPayer;
  /** Accept a resolver the offer does not list. For tests and local setups. */
  allowResolverMismatch?: boolean;
  /** Accept an invoice whose description names no offer (a resolver older than 0.2). Unsafe. */
  allowUnboundInvoices?: boolean;
  /**
   * Pay only hybrid offers (specification 2.9). A hybrid offer is always
   * verified with its post-quantum proof, fetched from its resolvers when not
   * passed in.
   */
  requirePostQuantum?: boolean;
}

export interface FiberPaymentFlowOptions extends FiberSendPaymentOptions {
  /**
   * Sent with the readiness checks and the invoice request. When the offer
   * lists fallback resolvers and none is given, the flow makes one, so that a
   * request repeated at another resolver is recognised as the same request.
   */
  idempotencyKey?: string;
  /**
   * After moving on from a resolver that was down, how long to wait before
   * each repeat of an invoice request the next resolver reports as still in
   * progress (409 INVOICE_REQUEST_IN_PROGRESS): the first resolver may still
   * be issuing it. Default [1000, 2000, 4000]. [] reports it at once.
   */
  inProgressRetryDelaysMs?: number[];
  /** Waits `ms`; for tests. Used for the waits above and by `confirm`. */
  sleep?(ms: number): Promise<void>;
  execute?: boolean;
  skipInitialReadiness?: boolean;
  requireInitialReadiness?: boolean;
  forceLocalDryRun?: boolean;
  /** Per-call form of the constructor option. */
  allowResolverMismatch?: boolean;
  /** Per-call form of the constructor option. */
  allowUnboundInvoices?: boolean;
  /** Pay an invoice that was not checked against the signed offer. Unsafe outside tests. */
  skipInvoiceVerification?: boolean;
  /** After sending, wait for the node to report the payment settled. */
  confirm?: boolean;
  /** How long `confirm` waits. Default 60000. */
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
}

export interface PaymentFlowInvoiceVerification {
  /** False when there was no signed offer or no payer node to verify with. */
  attempted: boolean;
  verified: boolean;
  code?: string;
  summary?: string;
  checks?: InvoiceVerificationCheck[];
  invoice?: VerifiedInvoiceSummary;
  failure?: FiberPaymentFailure | ReadinessIssue;
}

export interface PaymentFlowResult {
  ok: boolean;
  status:
    | "resolver_mismatch"
    | "blocked_before_invoice"
    | "invoice_unavailable"
    | "invoice_rejected"
    | "ready_to_send"
    | "blocked_after_invoice"
    | "payment_client_required"
    | "invoice_unverified"
    /** Accepted by the payer node; not yet known to have settled. */
    | "payment_sent"
    /** Confirmed settled by the payer node. */
    | "payment_succeeded"
    /** Sent, and not settled when the confirmation deadline passed. */
    | "payment_pending"
    /** The payer node has no record of the payment. */
    | "payment_unknown"
    | "payment_failed"
    | string;
  request?: PaymentRequest;
  invoice?: InvoiceResolutionResponse;
  invoice_verification?: PaymentFlowInvoiceVerification;
  readiness?: PaymentReadiness;
  route_check?: FiberRouteCheckResult;
  payment?: FiberPaymentResult;
  payment_hash?: string;
  fee?: string;
  /** The resolver that answered last. */
  resolver_url?: string;
  /** Resolvers the flow moved on from, in the order it tried them. */
  resolver_failures?: ResolverFailure[];
  /** The idempotency key the requests carried: the caller's, or one the flow made. */
  idempotency_key?: string;
  execute_required?: boolean;
  next_action?: string;
  failure?: FiberPaymentFailure | ReadinessIssue;
}

/** An offer ID, an encoded `fbroffer1…` string, a signed offer, or a resolver response containing one. */
export type PayableOffer = OfferOrId | SignedFiberOffer | { offer: SignedFiberOffer; pq_proof?: OfferPqProof };

export class FiberPaymentFlowClient {
  resolver: PaymentFlowResolver;
  paymentClient?: PaymentFlowPayer;
  allowResolverMismatch: boolean;
  allowUnboundInvoices: boolean;
  requirePostQuantum: boolean;
  constructor(options: FiberPaymentFlowClientOptions);
  /**
   * The signed offer, verified as a payment verifies it: a hybrid offer with
   * its post-quantum proof, fetched from the offer's resolvers when not given.
   * Throws `OFFER_UNAVAILABLE` when given an ID and the resolver client cannot
   * fetch offers.
   */
  verifiedOffer(offer: PayableOffer): Promise<{ offer: SignedFiberOffer; pq_proof?: OfferPqProof }>;
  preparePayment(offer: PayableOffer, request: PaymentRequest, options?: FiberPaymentFlowOptions): Promise<PaymentFlowResult>;
  payOffer(offer: PayableOffer, request: PaymentRequest, options?: FiberPaymentFlowOptions): Promise<PaymentFlowResult>;
  /** The sending half of `payOffer`, for a result from `preparePayment`. */
  executePrepared(prepared: PaymentFlowResult, options?: FiberPaymentFlowOptions): Promise<PaymentFlowResult>;
  /** Looks up a sent payment: `payment_succeeded`, `payment_failed`, `payment_pending` or `payment_unknown`. */
  confirmPayment(paymentHash: string, options?: FiberPaymentFlowOptions): Promise<PaymentFlowResult>;
}

/**
 * Recurrence status. Asked for one subscription (`approval_id`) it reports
 * that subscription; otherwise it summarises the offer across all of them.
 */
export interface RecurrenceStatus {
  offer_id: string;
  enabled: boolean;
  /** Revoked by the offer's key: permanent. */
  revoked: boolean;
  /** True while the offer cannot be paid: revoked, or switched off by its merchant. */
  disabled: boolean;
  terms?: import("@fiber-offers/protocol").FiberOfferRecurrence;
  /** Cycles that have been paid. */
  cycles_paid?: number;
  paid_total?: string;

  /** Per subscription: the subscription this status is for. */
  approval_id?: string;
  /** Per subscription: the cycle to request next. Absent once a cap is reached. */
  next_cycle?: number;
  /** Per subscription: true when no further cycle is allowed. */
  cap_reached?: boolean;
  /** Per subscription: an invoice issued for the current cycle and not yet paid. */
  outstanding?: { cycle: number; resolution_id: string; expires_at?: string };
  spending_cap_remaining?: string;
  cycle_cap_remaining?: number;

  /** Offer summary: how many subscriptions have cycles that count. */
  subscriptions?: number;
  /** Offer summary: cycles issued and not released (paid or still open). */
  cycles_created?: number;
  reserved_total?: string;
}

export interface RecurringApproval {
  /** A local name for the approval, chosen by the wallet. */
  id: string;
  /**
   * The subscription the resolver counts cycles against:
   * `subscriptionId(subscriber_public_key, subscriber_pq_public_key)`.
   */
  subscription_id?: string;
  subscriber_public_key?: string;
  /** A hybrid subscription's ML-DSA-65 key, base64url. Made for hybrid offers. */
  subscriber_pq_public_key?: string;
  /** Signs each cycle request. Stays in the approval store; controls no funds. */
  subscriber_private_key_pem?: string;
  offer_id: string;
  offer: SignedFiberOffer;
  asset: FiberAsset;
  status: "active" | "revoked" | "cap_reached" | "failed";
  approved_at: string;
  revoked_at?: string;
  next_due_at: string;
  /** Fixed start of the schedule; every due date is computed from it. */
  schedule_anchor?: string;
  /** Cycles the payer node has confirmed as paid. */
  cycles_paid: number;
  spending_total: string;
  /** The most recent attempts (at most 20), newest last. */
  attempts: RecurringAttempt[];
  /** A payment that was sent and whose outcome is not yet known. */
  in_flight?: {
    cycle: number;
    scheduled_for: string;
    payment_hash?: string;
    idempotency_key?: string;
    started_at?: string;
  };
  /** Raised each time a cycle's invoice expires, so the next attempt asks for a new one. */
  invoice_attempt?: number;
  last_error?: JsonObject;
  consecutive_failures?: number;
  next_retry_at?: string;
}

export interface RecurringAttempt {
  cycle: number;
  scheduled_for: string;
  attempted_at: string;
  status: string;
  payment_hash?: string;
  failure_code?: string;
}

export interface RecurringApprovalStore {
  list(): Promise<RecurringApproval[]>;
  get(id: string): Promise<RecurringApproval | undefined>;
  put(approval: RecurringApproval): Promise<RecurringApproval>;
}

export class InMemoryRecurringApprovalStore implements RecurringApprovalStore {
  constructor(initial?: RecurringApproval[]);
  list(): Promise<RecurringApproval[]>;
  get(id: string): Promise<RecurringApproval | undefined>;
  put(approval: RecurringApproval): Promise<RecurringApproval>;
}

/** The two methods of the browser's `Storage` (`localStorage`) the SDK uses. */
export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export class WebStorageRecurringApprovalStore implements RecurringApprovalStore {
  /** `storage` defaults to `globalThis.localStorage`. */
  constructor(options?: { storage?: WebStorageLike; key?: string });
  list(): Promise<RecurringApproval[]>;
  get(id: string): Promise<RecurringApproval | undefined>;
  put(approval: RecurringApproval): Promise<RecurringApproval>;
}

export interface RecurringSchedulerStatus {
  running: boolean;
  interval_ms: number;
  retry_delay_ms: number;
  last_run_at?: string;
  last_error?: JsonObject;
}

export class FiberRecurringPaymentScheduler {
  constructor(options: {
    paymentFlow: Pick<FiberPaymentFlowClient, "payOffer"> &
      Partial<
        Pick<FiberPaymentFlowClient, "preparePayment" | "executePrepared" | "confirmPayment" | "verifiedOffer" | "requirePostQuantum">
      >;
    /**
     * Approve only hybrid offers (specification 2.9). Defaults to the payment
     * flow's `requirePostQuantum`.
     */
    requirePostQuantum?: boolean;
    resolverClient?: Pick<FiberOffersClient, "getOffer">;
    resolver?: Pick<FiberOffersClient, "getOffer">;
    store?: RecurringApprovalStore;
    storage?: WebStorageLike;
    storageKey?: string;
    now?: () => Date;
    intervalMs?: number;
    retryDelayMs?: number;
    maxConsecutiveFailures?: number;
    /**
     * Default true: a cycle counts as paid only once the payer node reports the
     * payment settled. `false` counts "payment sent" as paid, for a payment
     * flow that cannot report status.
     */
    confirm?: boolean;
    /** How long each run waits for a sent payment to settle. Default 60000. */
    confirmTimeoutMs?: number;
    autoStart?: boolean;
    runOnStart?: boolean;
    onEvent?: (event: JsonObject) => void;
    /** Timer functions, for a host without the global ones or for a test. */
    setInterval?: (callback: () => void, milliseconds: number) => unknown;
    clearInterval?: (timer: any) => void;
  });
  approve(
    offerOrEncoded: SignedFiberOffer | RegisteredOfferResponse | OfferId | string,
    options?: { id?: string; asset?: FiberAsset; startAt?: string | Date }
  ): Promise<RecurringApproval>;
  revoke(approvalId: string): Promise<RecurringApproval>;
  runDue(now?: string | Date): Promise<JsonObject[]>;
  start(options?: { runOnStart?: boolean }): RecurringSchedulerStatus;
  stop(): RecurringSchedulerStatus;
  status(): RecurringSchedulerStatus;
}

/** The statuses a resolution moves through (specification, section 10). */
export type ResolutionStatus =
  | "invoice_created"
  | "invoice_received"
  | "invoice_paid"
  | "invoice_expired"
  | "invoice_failed"
  | "invoice_cancelled";

/** Which cycle of which subscription a resolution is. */
export interface ResolutionCycle {
  cycle: number;
  approval_id: string;
  interval?: FiberOfferRecurrence["interval"];
  scheduled_for?: string;
}

export interface ResolutionStatusChange {
  /** `invoice_pending` is the resolver's own reservation while it asks the node for the invoice. */
  status: ResolutionStatus | "invoice_pending";
  at: string;
  source?: string;
  [key: string]: unknown;
}

/**
 * What a resolver answers to an invoice request. None of it is to be trusted:
 * the payer reads `invoice` with its own node and checks it against the signed
 * offer, which `FiberPaymentFlowClient` does.
 */
export interface InvoiceResolutionResponse {
  offer_id: string;
  resolution_id: string;
  status: ResolutionStatus;
  amount: string;
  asset: FiberAsset;
  /** The Fiber invoice string. */
  invoice: string;
  payment_hash: string;
  expires_at: string;
  idempotency_key?: string;
  /** True when this answers an earlier request with the same idempotency key. */
  idempotent_replay?: boolean;
  /** Present for a cycle of a recurring offer. */
  recurrence?: ResolutionCycle;
  status_history?: ResolutionStatusChange[];
  [key: string]: unknown;
}

export interface ResolutionInvoice {
  /** The Fiber invoice string. */
  invoice: string;
  expires_at: string;
  payment_hash?: string;
  payment_request?: string;
  mode?: string;
  expiry_seconds?: number;
  mocked?: boolean;
}

/** One payment attempt, as read by its ID. */
export interface ResolutionRecord {
  id: string;
  offer_id: string;
  status: ResolutionStatus;
  amount: string;
  asset: FiberAsset;
  payment_hash: string;
  invoice: ResolutionInvoice;
  /** Present for a cycle of a recurring offer. */
  recurrence?: ResolutionCycle;
  status_history?: ResolutionStatusChange[];
  invoice_url?: string;
  receipt_url?: string;
  created_at?: string;
  updated_at?: string;
  received_at?: string;
  settled_at?: string;
  expired_at?: string;
  failed_at?: string;
  cancelled_at?: string;
  settlement?: JsonObject;
  [key: string]: unknown;
}

export interface ResolutionListResponse {
  offer_id: string;
  resolutions: ResolutionRecord[];
  /** Present when another page follows. */
  next_cursor?: string;
}

/** The outcome of asking the merchant node about one resolution. */
export interface ResolutionSyncResult {
  offer_id?: string;
  resolution_id?: string;
  changed?: boolean;
  previous_status?: string;
  next_status?: string;
  /** In a batch: true when the resolution was not asked about, with `reason`. */
  skipped?: boolean;
  reason?: string;
  resolution?: ResolutionRecord;
  [key: string]: unknown;
}

export interface BatchResolutionSyncResult {
  offer_id: string;
  checked: number;
  changed: number;
  skipped: number;
  failed: number;
  results: ResolutionSyncResult[];
  [key: string]: unknown;
}

/**
 * Where a delivery stands. `failed` will be retried at `next_attempt_at`;
 * `dead` was given up on after the last attempt and is sent again only when an
 * operator asks (`deliverWebhookEvents` with `retryFailed`).
 */
export type WebhookDeliveryStatus = "pending" | "delivered" | "failed" | "dead";

/** One webhook's delivery of one event. */
export interface WebhookDelivery {
  webhook_id: string;
  event_id?: string;
  url?: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  response_status?: number;
  /** When a failed delivery is due again. */
  next_attempt_at?: string;
  last_attempt_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface WebhookEventRecord {
  id: string;
  offer_id: string;
  type: WebhookEventType | "webhook.test";
  payload: JsonObject;
  created_at: string;
  deliveries: WebhookDelivery[];
  [key: string]: unknown;
}

export interface WebhookEventListResponse {
  offer_id: string;
  events: WebhookEventRecord[];
  /** Present when another page follows. */
  next_cursor?: string;
}

export interface WebhookDeliveryResult {
  offer_id: string;
  attempted: number;
  delivered: number;
  /** Attempts that did not deliver: those to be retried and those given up on. */
  failed: number;
  /** Of the failed ones, how many were given up on. */
  dead: number;
  /** More deliveries were waiting than one call takes; call again for the rest. */
  has_more: boolean;
  /** The deliveries made by this call. */
  deliveries: WebhookDelivery[];
  /** From `testWebhook`: the test event that was sent. */
  event_id?: string;
  [key: string]: unknown;
}

export interface ResolverDiagnostics {
  invoice_mode?: string;
  store?: JsonObject;
  fiber?: JsonObject;
  topology?: FiberTopologySnapshot;
  workers?: JsonObject;
  [key: string]: unknown;
}
