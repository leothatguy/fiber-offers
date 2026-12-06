import { createHash, randomBytes } from "node:crypto";
import { base64UrlEncode } from "../../../packages/protocol/src/index.js";
import { fiberCurrencyForNetwork, fiberNodeNetwork } from "../../../packages/sdk/src/fiber-network.js";
import { formatInvoiceDescription } from "../../../packages/sdk/src/invoice-binding.js";
import {
  loadUdtScriptsFromEnv,
  parseConfiguredUdtScripts,
  publicRegistryEntries,
  udtScriptsFromNodeInfo
} from "./asset-registry.js";
import { FiberRpcClient, toHexQuantity } from "./fiber-rpc.js";
import { checkInboundMinimum, formatCkb, inboundLiquidity, parseMinimumInboundCkb } from "./inbound-liquidity.js";
import { invoiceRequestError } from "./invoice-errors.js";

export const DEFAULT_INVOICE_TTL_SECONDS = 900;

export class MockInvoiceAdapter {
  constructor(options = {}) {
    this.mode = "mock";
    this.invoiceTtlSeconds = normalizeInvoiceTtl(options.invoiceTtlSeconds);
    this.nodeId = options.nodeId;
    this.network = options.network;
    this.now = options.now ?? Date.now;
  }

  async createInvoice({ offer, amount, asset }) {
    const preimage = randomBytes(32);
    const paymentHash = createHash("sha256").update(preimage).digest("hex");
    const nonce = base64UrlEncode(randomBytes(18));
    const issuedAt = this.now();
    const expirySeconds = invoiceExpirySeconds(offer, this.invoiceTtlSeconds, issuedAt);

    return {
      mode: this.mode,
      invoice: `fibermock_${offer.offer_id.slice(2, 10)}_${asset.symbol.toLowerCase()}_${amount}_${nonce}`,
      payment_request: `fibermock_${offer.offer_id.slice(2, 10)}_${asset.symbol.toLowerCase()}_${amount}_${nonce}`,
      payment_hash: `0x${paymentHash}`,
      expiry_seconds: expirySeconds,
      expires_at: new Date(issuedAt + expirySeconds * 1000).toISOString(),
      mocked: true
    };
  }

  async probe() {
    return {
      mode: this.mode,
      configured: false,
      reachable: false,
      status: "mock",
      message: "Mock invoices were explicitly enabled for isolated development or testing"
    };
  }

  async getNodeIdentity() {
    if (!this.nodeId) return undefined;
    return {
      node_id: this.nodeId,
      verified: true,
      source: "mock-fixture",
      ...(this.network ? { network: this.network, network_source: "config" } : {})
    };
  }

  async syncInvoice() {
    const error = new Error("invoice sync requires a Fiber RPC invoice adapter");
    error.code = "INVOICE_SYNC_UNSUPPORTED";
    error.status = 409;
    throw error;
  }
}

export class FiberRpcInvoiceAdapter {
  // The node's last node_info answer and the lookup in progress, if any.
  #nodeInfoCache;
  #nodeInfoLookup;

  constructor(options) {
    this.mode = "fiber-rpc";
    this.method = options.method ?? "new_invoice";
    this.getInvoiceMethod = options.getInvoiceMethod ?? "get_invoice";
    this.probeMethod = options.probeMethod ?? "node_info";
    this.client = options.client ?? new FiberRpcClient(options);
    // Optional explicit network of the merchant node. When unset it is read
    // from the node's chain hash.
    this.network = normalizeConfiguredNetwork(options.network);
    // Token type scripts supplied by the operator, keyed by type_script_hash.
    this.udtScripts =
      options.udtScripts instanceof Map ? options.udtScripts : parseConfiguredUdtScripts(options.udtScripts);
    // How long an issued invoice stays payable.
    this.invoiceTtlSeconds = normalizeInvoiceTtl(options.invoiceTtlSeconds);
    this.now = options.now ?? Date.now;
    // How long a node_info answer is reused. 0 asks every time.
    this.nodeInfoTtlMs = normalizeNodeInfoTtl(options.nodeInfoTtlMs);
    // The CKB the node should always be able to receive, in shannons, or
    // undefined for no minimum (FIBER_MIN_INBOUND_CKB).
    this.minimumInbound =
      typeof options.minimumInbound === "bigint" ? options.minimumInbound : parseMinimumInboundCkb(options.minimumInboundCkb);
  }

  // The node's node_info, asked at most once per `nodeInfoTtlMs` unless
  // `fresh`. The node's identity, chain and token list change only when the
  // node is reconfigured, and an invoice request should not cost a second call
  // to the node to learn them again. Requests arriving together share one
  // call. A failed call is not remembered.
  async #nodeInfo({ fresh = false } = {}) {
    const cached = this.#nodeInfoCache;
    if (!fresh && cached && Date.now() < cached.expiresAt) return cached.result;
    this.#nodeInfoLookup ??= this.client.call(this.probeMethod, []).finally(() => {
      this.#nodeInfoLookup = undefined;
    });
    const result = await this.#nodeInfoLookup;
    this.#nodeInfoCache = this.nodeInfoTtlMs > 0 ? { result, expiresAt: Date.now() + this.nodeInfoTtlMs } : undefined;
    return result;
  }

  async createInvoice({ offer, amount, asset, resolutionId }) {
    // Read the clock before asking the node, so the expiry recorded here is
    // never later than the node's own.
    const issuedAt = this.now();
    const expirySeconds = invoiceExpirySeconds(offer, this.invoiceTtlSeconds, issuedAt);
    const params = {
      amount: toHexQuantity(amount),
      currency: invoiceCurrency(offer),
      // The node signs the description, so naming the offer and resolution in
      // it lets the payer prove which order this invoice is for.
      description: formatInvoiceDescription(offer, resolutionId),
      // Without an expiry a Fiber invoice stays payable forever and is never
      // reported as Expired.
      expiry: toHexQuantity(expirySeconds)
    };
    if (asset.asset_type !== "ckb") {
      // A token invoice uses the same currency code and names the token by its
      // full type script. An offer carries only the script's hash, so the
      // script comes from the registry. With no entry this fails closed:
      // minting a plain CKB invoice would bill the payer in the wrong asset.
      params.udt_type_script = (await this.udtScriptFor(asset)).script;
    }

    const result = await this.client.call(this.method, [params]);
    const invoice = extractInvoice(result);
    const paymentHash = extractPaymentHash(result);

    return {
      mode: this.mode,
      invoice,
      payment_request: invoice,
      payment_hash: paymentHash,
      expiry_seconds: expirySeconds,
      expires_at: invoiceExpiresAt(result, expirySeconds, issuedAt),
      rpc_method: this.method,
      rpc_params: params,
      raw_result: result,
      mocked: false
    };
  }

  // The registry entry for a token asset: operator configuration first, then
  // the exact scripts the node itself lists.
  async udtScriptFor(asset) {
    const hash = asset.type_script_hash;
    const entry = this.udtScripts.get(hash) ?? (await this.#nodeUdtScripts()).get(hash);
    if (!entry) {
      throw invoiceRequestError(
        "ASSET_SCRIPT_NOT_CONFIGURED",
        "this resolver has no type script configured for the requested asset",
        { asset }
      );
    }
    return entry;
  }

  // The token assets in `assets` this resolver could not mint an invoice for.
  async unsupportedAssets(assets) {
    const missing = (assets ?? []).filter(
      (asset) => asset.asset_type !== "ckb" && !this.udtScripts.has(asset.type_script_hash)
    );
    if (missing.length === 0) return [];
    const fromNode = await this.#nodeUdtScripts();
    return missing.filter((asset) => !fromNode.has(asset.type_script_hash));
  }

  async #nodeUdtScripts() {
    return udtScriptsFromNodeInfo(await this.#nodeInfo());
  }

  // `fresh` asks the node now instead of reusing a recent answer: for
  // registering an offer, which is rare and worth being exact about.
  async getNodeIdentity(options = {}) {
    const result = await this.#nodeInfo(options);
    const nodeId = result?.pubkey ?? result?.public_key ?? result?.node_id;
    if (typeof nodeId !== "string" || !/^(02|03)[0-9a-fA-F]{64}$/.test(nodeId)) {
      const error = new Error("Fiber node_info response did not include a compressed identity public key");
      error.code = "FIBER_NODE_ID_UNAVAILABLE";
      error.status = 502;
      throw error;
    }
    const { network, source: networkSource } = fiberNodeNetwork(result, this.network);
    return {
      node_id: nodeId.toLowerCase(),
      verified: true,
      source: this.probeMethod,
      ...(network ? { network, network_source: networkSource } : {}),
      ...(result.chain_hash ? { chain_hash: result.chain_hash } : {})
    };
  }

  async probe() {
    try {
      const [result, peersProbe, channelsProbe] = await Promise.all([
        this.client.call(this.probeMethod, []),
        safeRpcCall(this.client, "list_peers", []),
        safeRpcCall(this.client, "list_channels", [{}])
      ]);
      const peers = peersProbe.ok ? summarizePeers(peersProbe.result) : undefined;
      const channels = channelsProbe.ok ? summarizeChannels(channelsProbe.result, peers?.pubkeys ?? []) : undefined;
      const udtScripts = new Map([...udtScriptsFromNodeInfo(result), ...this.udtScripts]);
      // What the node can receive, per asset; `channels` adds every asset's
      // balances together, so it cannot say this for any one of them.
      const inbound = channelsProbe.ok ? inboundLiquidity(channelsProbe.result, udtScripts) : undefined;
      const inboundMinimum = inbound ? checkInboundMinimum(inbound, this.minimumInbound) : undefined;
      const warnings = fiberReadinessWarnings({ peersProbe, channelsProbe, peers, channels });
      if (inboundMinimum && !inboundMinimum.ok) {
        warnings.push({
          code: "LOW_INBOUND_LIQUIDITY",
          message: `Channels can receive ${formatCkb(inboundMinimum.total)} CKB, under the minimum of ${formatCkb(inboundMinimum.minimum)} CKB (FIBER_MIN_INBOUND_CKB)`
        });
      }

      return {
        mode: this.mode,
        configured: true,
        reachable: true,
        status: warnings.length > 0 ? "degraded" : "ok",
        method: this.probeMethod,
        result_summary: summarizeRpcResult(result),
        node: summarizeNodeInfo(result),
        // Token assets this resolver can mint invoices for.
        assets: {
          udt: publicRegistryEntries(udtScripts)
        },
        peers,
        channels,
        inbound,
        ...(inboundMinimum ? { inbound_minimum: inboundMinimum } : {}),
        warnings
      };
    } catch (error) {
      return {
        mode: this.mode,
        configured: true,
        reachable: false,
        status: "error",
        method: this.probeMethod,
        error: {
          code: error.code ?? "FIBER_RPC_PROBE_FAILED",
          // How the call failed (timeout, transport, http, rpc or
          // invalid_response), as the RPC client says for every call.
          ...(error.kind ? { kind: error.kind } : {}),
          message: error.message,
          details: error.details
        }
      };
    }
  }

  async syncInvoice(paymentHash) {
    if (typeof paymentHash !== "string" || paymentHash.length === 0) {
      const error = new Error("payment_hash is required to sync a Fiber invoice");
      error.code = "MISSING_PAYMENT_HASH";
      error.status = 409;
      throw error;
    }

    const result = await this.client.call(this.getInvoiceMethod, [{ payment_hash: paymentHash }]);
    const fiberStatus = extractFiberInvoiceStatus(result);

    return {
      mode: this.mode,
      payment_hash: paymentHash,
      status: mapFiberInvoiceStatus(fiberStatus),
      fiber_status: fiberStatus,
      invoice: safeExtractInvoice(result),
      amount: result?.invoice?.amount,
      currency: result?.invoice?.currency,
      get_invoice_method: this.getInvoiceMethod,
      raw_result: result
    };
  }
}

export function createInvoiceAdapter(env = process.env, options = {}) {
  const configuredMode = String(env.FIBER_INVOICE_MODE ?? "fiber-rpc").trim().toLowerCase();
  const invoiceTtlSeconds = configuredInvoiceTtl(env.FIBER_INVOICE_TTL_SECONDS);
  if (configuredMode === "mock") return new MockInvoiceAdapter({ invoiceTtlSeconds });
  if (configuredMode !== "fiber-rpc") {
    const error = new Error("FIBER_INVOICE_MODE must be fiber-rpc or mock");
    error.code = "INVALID_FIBER_INVOICE_MODE";
    throw error;
  }

  const rpcUrl = env.FIBER_RPC_URL ?? env.MERCHANT_FIBER_RPC_URL;
  if (rpcUrl) {
    return new FiberRpcInvoiceAdapter({
      url: rpcUrl,
      // A Biscuit token limited to what the resolver calls; see "Fiber RPC
      // access" in docs/deployment.md.
      token: env.FIBER_RPC_TOKEN ?? env.MERCHANT_FIBER_RPC_TOKEN,
      username: env.FIBER_RPC_USERNAME ?? env.MERCHANT_FIBER_RPC_USERNAME,
      password: env.FIBER_RPC_PASSWORD ?? env.MERCHANT_FIBER_RPC_PASSWORD,
      method: env.FIBER_RPC_INVOICE_METHOD ?? "new_invoice",
      getInvoiceMethod: env.FIBER_RPC_GET_INVOICE_METHOD ?? "get_invoice",
      probeMethod: env.FIBER_RPC_PROBE_METHOD ?? "node_info",
      nodeInfoTtlMs: env.FIBER_NODE_INFO_TTL_MS,
      network: env.FIBER_NETWORK,
      udtScripts: loadUdtScriptsFromEnv(env),
      minimumInboundCkb: env.FIBER_MIN_INBOUND_CKB,
      invoiceTtlSeconds,
      timeoutMs: env.FIBER_RPC_TIMEOUT_MS,
      fetchImpl: options.fetchImpl
    });
  }

  const error = new Error("FIBER_RPC_URL or MERCHANT_FIBER_RPC_URL is required in live Fiber RPC mode");
  error.code = "FIBER_RPC_URL_REQUIRED";
  throw error;
}

// Seconds an invoice for this offer may stay payable: the configured lifetime,
// cut short so the invoice never outlives the offer's own expiry.
function invoiceExpirySeconds(offer, ttlSeconds, nowMs) {
  if (offer.expiry === undefined || offer.expiry === null) return ttlSeconds;
  const untilOfferExpiry = Math.floor(Number(offer.expiry) - nowMs / 1000);
  return Math.max(1, Math.min(ttlSeconds, untilOfferExpiry));
}

// When the invoice expires. The node stamps the invoice with its own clock
// (`invoice.data.timestamp`, milliseconds); that is used when it is present and
// agrees with this machine's clock, so the resolver and the node expire the
// invoice at the same moment. Otherwise it is computed locally.
function invoiceExpiresAt(result, expirySeconds, issuedAtMs) {
  const local = issuedAtMs + expirySeconds * 1000;
  const stamped = quantityToNumber(result?.invoice?.data?.timestamp);
  const maxClockSkewMs = 5 * 60 * 1000;
  const fromNode =
    stamped !== undefined && Math.abs(stamped - issuedAtMs) <= maxClockSkewMs
      ? stamped + expirySeconds * 1000
      : undefined;
  return new Date(fromNode ?? local).toISOString();
}

function quantityToNumber(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = Number(BigInt(value));
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_NODE_INFO_TTL_MS = 30000;

function normalizeNodeInfoTtl(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_NODE_INFO_TTL_MS;
  const milliseconds = Number(value);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    const error = new Error("FIBER_NODE_INFO_TTL_MS must be a whole number of milliseconds, 0 or more");
    error.code = "INVALID_NODE_INFO_TTL";
    throw error;
  }
  return milliseconds;
}

function normalizeInvoiceTtl(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_INVOICE_TTL_SECONDS;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 1) {
    const error = new Error("invoice lifetime must be a whole number of seconds, at least 1");
    error.code = "INVALID_INVOICE_TTL";
    throw error;
  }
  return seconds;
}

function configuredInvoiceTtl(value) {
  try {
    return normalizeInvoiceTtl(typeof value === "string" ? value.trim() : value);
  } catch (error) {
    error.message = `FIBER_INVOICE_TTL_SECONDS is invalid: ${error.message}`;
    throw error;
  }
}

// The currency code is fixed by the offer's signed network, for every asset.
function invoiceCurrency(offer) {
  try {
    return fiberCurrencyForNetwork(offer.network);
  } catch {
    throw invoiceRequestError("UNSUPPORTED_NETWORK", "offer network must be mainnet, testnet, or dev", {
      network: offer.network
    });
  }
}

function normalizeConfiguredNetwork(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const network = String(value).trim().toLowerCase();
  try {
    fiberCurrencyForNetwork(network);
  } catch {
    const error = new Error("FIBER_NETWORK must be mainnet, testnet, or dev");
    error.code = "INVALID_FIBER_NETWORK";
    throw error;
  }
  return network;
}

async function safeRpcCall(client, method, params) {
  try {
    return {
      ok: true,
      result: await client.call(method, params)
    };
  } catch (error) {
    return {
      ok: false,
      error: publicRpcError(error)
    };
  }
}

function summarizeRpcResult(result) {
  if (result === null || result === undefined) return result;
  if (typeof result !== "object") return result;

  const summary = {};
  for (const key of [
    "node_id",
    "pubkey",
    "public_key",
    "version",
    "chain",
    "chain_hash",
    "network",
    "addresses",
    "peers",
    "channels",
    "peers_count",
    "channel_count"
  ]) {
    if (result[key] !== undefined) summary[key] = result[key];
  }

  return Object.keys(summary).length > 0 ? summary : { keys: Object.keys(result).slice(0, 12) };
}

function summarizeNodeInfo(result) {
  if (!result || typeof result !== "object") return undefined;

  return {
    node_id: result.node_id,
    pubkey: result.pubkey ?? result.public_key,
    version: result.version,
    network: result.network ?? fiberNodeNetwork(result).network,
    chain: result.chain,
    chain_hash: result.chain_hash,
    peers_count: decimalString(result.peers_count ?? result.peers),
    channel_count: decimalString(result.channel_count ?? result.channels),
    addresses: result.addresses
  };
}

function summarizePeers(result) {
  const peers = Array.isArray(result?.peers) ? result.peers : [];
  const pubkeys = peers.map((peer) => peer.pubkey).filter(Boolean);

  return {
    count: peers.length,
    pubkeys,
    peers: peers.map((peer) => ({
      pubkey: peer.pubkey,
      address: peer.address
    }))
  };
}

function summarizeChannels(result, connectedPeerPubkeys = []) {
  const channels = Array.isArray(result?.channels) ? result.channels : [];
  const ready = channels.filter((channel) => channel.state?.state_name === "ChannelReady");
  const enabled = ready.filter((channel) => channel.enabled !== false);
  const connectedPeers = new Set(connectedPeerPubkeys);
  const counterparties = summarizeChannelCounterparties(enabled, connectedPeers);
  const localBalance = sumHex(enabled.map((channel) => channel.local_balance));
  const remoteBalance = sumHex(enabled.map((channel) => channel.remote_balance));

  return {
    total: channels.length,
    ready: ready.length,
    enabled: enabled.length,
    disabled: ready.length - enabled.length,
    public: enabled.filter((channel) => channel.is_public).length,
    private: enabled.filter((channel) => !channel.is_public).length,
    ckb: enabled.filter((channel) => !channel.funding_udt_type_script).length,
    udt: enabled.filter((channel) => channel.funding_udt_type_script).length,
    usable_outbound: enabled.filter((channel) => hexValue(channel.local_balance) > 0n).length,
    usable_inbound: enabled.filter((channel) => hexValue(channel.remote_balance) > 0n).length,
    local_balance_total: localBalance.toString(),
    local_balance_total_hex: hexString(localBalance),
    remote_balance_total: remoteBalance.toString(),
    remote_balance_total_hex: hexString(remoteBalance),
    pending_tlc_count: enabled.reduce((total, channel) => total + (channel.pending_tlcs?.length ?? 0), 0),
    counterparties,
    offline_counterparties: counterparties
      .filter((counterparty) => !counterparty.connected)
      .map((counterparty) => counterparty.pubkey)
  };
}

function summarizeChannelCounterparties(channels, connectedPeers) {
  const byPubkey = new Map();

  for (const channel of channels) {
    const pubkey = channel.pubkey;
    if (!pubkey) continue;

    const current = byPubkey.get(pubkey) ?? {
      pubkey,
      channels: 0,
      public: 0,
      private: 0,
      local_balance_total: 0n,
      remote_balance_total: 0n,
      pending_tlc_count: 0
    };

    current.channels += 1;
    if (channel.is_public) current.public += 1;
    else current.private += 1;
    current.local_balance_total += hexValue(channel.local_balance);
    current.remote_balance_total += hexValue(channel.remote_balance);
    current.pending_tlc_count += channel.pending_tlcs?.length ?? 0;
    byPubkey.set(pubkey, current);
  }

  return [...byPubkey.values()].map((counterparty) => ({
    pubkey: counterparty.pubkey,
    connected: connectedPeers.has(counterparty.pubkey),
    channels: counterparty.channels,
    public: counterparty.public,
    private: counterparty.private,
    local_balance_total: counterparty.local_balance_total.toString(),
    local_balance_total_hex: hexString(counterparty.local_balance_total),
    remote_balance_total: counterparty.remote_balance_total.toString(),
    remote_balance_total_hex: hexString(counterparty.remote_balance_total),
    pending_tlc_count: counterparty.pending_tlc_count
  }));
}

function fiberReadinessWarnings({ peersProbe, channelsProbe, peers, channels }) {
  const warnings = [];

  if (!peersProbe.ok) {
    warnings.push({
      code: "PEER_DIAGNOSTICS_UNAVAILABLE",
      message: "list_peers failed; peer reachability could not be checked",
      error: peersProbe.error
    });
  } else if (peers.count === 0) {
    warnings.push({
      code: "NO_CONNECTED_PEERS",
      message: "Fiber node has no connected peers"
    });
  }

  if (!channelsProbe.ok) {
    warnings.push({
      code: "CHANNEL_DIAGNOSTICS_UNAVAILABLE",
      message: "list_channels failed; channel capacity could not be checked",
      error: channelsProbe.error
    });
    return warnings;
  }

  if (channels.enabled === 0) {
    warnings.push({
      code: "NO_ENABLED_CHANNELS",
      message: "Fiber node has no enabled ready channels"
    });
    return warnings;
  }

  if (channels.usable_outbound === 0) {
    warnings.push({
      code: "NO_OUTBOUND_LIQUIDITY",
      message: "Enabled channels have no local balance available for outbound payments"
    });
  }

  if (channels.usable_inbound === 0) {
    warnings.push({
      code: "NO_INBOUND_LIQUIDITY",
      message: "Enabled channels have no remote balance available for inbound payments"
    });
  }

  if (channels.public === 0) {
    warnings.push({
      code: "NO_PUBLIC_CHANNELS",
      message: "Fiber node has no public enabled channels for route discovery"
    });
  }

  if (channels.offline_counterparties.length > 0) {
    warnings.push({
      code: "OFFLINE_CHANNEL_COUNTERPARTIES",
      message: "Some enabled channel counterparties are not currently connected as peers",
      pubkeys: channels.offline_counterparties
    });
  }

  return warnings;
}

function extractInvoice(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") {
    throw rpcShapeError(result);
  }

  const invoice =
    result.invoice_address ??
    result.invoice ??
    result.payment_request ??
    result.encoded_invoice ??
    result.bolt11 ??
    result.data?.invoice_address ??
    result.data?.invoice ??
    result.data?.payment_request;

  if (typeof invoice !== "string" || invoice.length === 0) {
    throw rpcShapeError(result);
  }

  return invoice;
}

function extractPaymentHash(result) {
  if (!result || typeof result !== "object") return undefined;

  const paymentHash =
    result.payment_hash ??
    result.invoice?.data?.payment_hash ??
    result.invoice?.payment_hash ??
    result.data?.payment_hash ??
    result.data?.invoice?.data?.payment_hash;

  return typeof paymentHash === "string" && paymentHash.length > 0 ? paymentHash : undefined;
}

function safeExtractInvoice(result) {
  try {
    return extractInvoice(result);
  } catch {
    return undefined;
  }
}

function extractFiberInvoiceStatus(result) {
  const status = result?.status ?? result?.invoice_status ?? result?.data?.status;
  if (typeof status !== "string" || status.length === 0) {
    const error = new Error("Fiber RPC get_invoice response did not include an invoice status");
    error.code = "INVALID_FIBER_RPC_RESPONSE";
    error.status = 502;
    error.details = result;
    throw error;
  }

  return status;
}

export function mapFiberInvoiceStatus(status) {
  const normalized = String(status).trim().toLowerCase();
  if (normalized === "open") return "invoice_created";
  if (normalized === "received") return "invoice_received";
  if (normalized === "paid") return "invoice_paid";
  if (normalized === "expired") return "invoice_expired";
  if (normalized === "cancelled" || normalized === "canceled") return "invoice_cancelled";
  if (normalized === "failed") return "invoice_failed";

  const error = new Error(`unsupported Fiber invoice status: ${status}`);
  error.code = "UNSUPPORTED_FIBER_INVOICE_STATUS";
  error.status = 502;
  error.details = { status };
  throw error;
}

function rpcShapeError(result) {
  const error = new Error("Fiber RPC response did not include an invoice string");
  error.code = "INVALID_FIBER_RPC_RESPONSE";
  error.status = 502;
  error.details = result;
  return error;
}

function publicRpcError(error) {
  // The RPC client records the endpoint URL for operators; it is an internal
  // address and does not belong in diagnostics output.
  const { url: _url, ...details } = error.details ?? {};
  return {
    code: error.code ?? "FIBER_RPC_ERROR",
    message: error.message,
    kind: error.kind,
    details: Object.keys(details).length > 0 ? details : undefined
  };
}

function sumHex(values) {
  return values.reduce((total, value) => total + hexValue(value), 0n);
}

function hexValue(value) {
  if (typeof value !== "string" || value.length === 0) return 0n;
  return BigInt(value);
}

function hexString(value) {
  return `0x${value.toString(16)}`;
}

function decimalString(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return value;
  return value.startsWith("0x") ? BigInt(value).toString() : value;
}
