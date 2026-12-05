// How much the merchant's Fiber node can receive, per asset. A payment reaches
// the merchant only if a channel partner holds enough on its side of a channel,
// so the measure is the partners' balance (`remote_balance`, which Fiber
// reports without the partner's reserve) over channels that are ready and
// enabled. The largest single channel is reported too: a payment larger than
// every one channel's inbound needs several paths to arrive at once.
import { ckbScriptHash, normalizeCkbScript } from "../../../packages/protocol/src/index.js";

const SHANNONS_PER_CKB = 100_000_000n;

// One entry per asset the node has a ready channel in, CKB first, then tokens
// by name. Amounts are decimal strings in the asset's smallest unit (shannons
// for CKB). `udtRegistry` maps type_script_hash to { name }, to name tokens.
export function inboundLiquidity(channelsResult, udtRegistry = new Map()) {
  const channels = Array.isArray(channelsResult?.channels) ? channelsResult.channels : [];
  const byAsset = new Map();
  for (const channel of channels) {
    if (channel?.state?.state_name !== "ChannelReady" || channel.enabled === false) continue;
    const asset = assetOf(channel.funding_udt_type_script, udtRegistry);
    const entry = byAsset.get(asset.asset) ?? { ...asset, channels: 0, total: 0n, largest: 0n };
    const inbound = quantity(channel.remote_balance);
    entry.channels += 1;
    entry.total += inbound;
    if (inbound > entry.largest) entry.largest = inbound;
    byAsset.set(asset.asset, entry);
  }
  return [...byAsset.values()]
    .sort((a, b) => (a.asset === "CKB" ? -1 : b.asset === "CKB" ? 1 : a.asset.localeCompare(b.asset)))
    .map(({ total, largest, ...entry }) => ({ ...entry, total: total.toString(), largest: largest.toString() }));
}

// FIBER_MIN_INBOUND_CKB: the CKB the node should always be able to receive, in
// CKB with up to 8 decimals. Unset or empty means no minimum. Anything else
// stops the resolver at startup rather than leaving the check silently off.
export function parseMinimumInboundCkb(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) {
    const error = new Error(`FIBER_MIN_INBOUND_CKB must be an amount of CKB such as 200 or 150.5, not ${JSON.stringify(text)}`);
    error.code = "INVALID_MIN_INBOUND_CKB";
    throw error;
  }
  return BigInt(match[1]) * SHANNONS_PER_CKB + BigInt((match[2] ?? "").padEnd(8, "0"));
}

// Whether the node can receive at least `minimum` shannons of CKB, from what
// inboundLiquidity() returned. Undefined when no minimum is set.
export function checkInboundMinimum(inbound, minimum) {
  if (minimum === undefined) return undefined;
  const total = BigInt(inbound.find((entry) => entry.asset === "CKB")?.total ?? 0);
  return { asset: "CKB", ok: total >= minimum, total: total.toString(), minimum: minimum.toString() };
}

// Shannons as CKB for people to read: "150", "150.5".
export function formatCkb(shannons) {
  const value = BigInt(shannons);
  const whole = value / SHANNONS_PER_CKB;
  const fraction = (value % SHANNONS_PER_CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function assetOf(script, udtRegistry) {
  if (!script) return { asset: "CKB" };
  let hash;
  try {
    hash = ckbScriptHash(normalizeCkbScript(script));
  } catch {
    // A script Fiber reported but this code cannot read is still one token.
    hash = "unreadable";
  }
  const name = udtRegistry.get(hash)?.name;
  // A token is never labelled as CKB itself, whatever its configured name.
  return { asset: name && name !== "CKB" ? name : hash, type_script_hash: hash };
}

function quantity(value) {
  try {
    return BigInt(value ?? 0);
  } catch {
    return 0n;
  }
}
