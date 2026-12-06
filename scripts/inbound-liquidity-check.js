// Checks that the merchant's Fiber node can still receive at least
// FIBER_MIN_INBOUND_CKB, for a watchdog timer or a cron job. It reads the
// resolver's own settings from the environment (FIBER_RPC_URL, FIBER_RPC_TOKEN,
// FIBER_MIN_INBOUND_CKB, FIBER_UDT_SCRIPTS and the rest), so run it where the
// resolver runs:
//
//   docker compose exec -T resolver node scripts/inbound-liquidity-check.js
//   npm run fiber:inbound-check
//
// Prints one line of JSON. Exits 0 when the node can receive the minimum, 1
// when it cannot, and 2 when it could not tell: no minimum set, mock invoices,
// or a node that could not be asked.
import { formatCkb } from "../apps/resolver/src/inbound-liquidity.js";
import { createInvoiceAdapter } from "../apps/resolver/src/invoice-adapter.js";

const { code, ...fields } = await check(process.env);
console.log(JSON.stringify({ check: "inbound_liquidity", ok: code === 0, ...fields }));
process.exitCode = code;

async function check(env) {
  let adapter;
  try {
    adapter = createInvoiceAdapter(env);
  } catch (error) {
    return { code: 2, error: error.code ?? "INVALID_CONFIGURATION", message: error.message };
  }
  if (adapter.mode !== "fiber-rpc") {
    return { code: 2, error: "NO_NODE", message: "FIBER_INVOICE_MODE is mock, so there is no node to check" };
  }
  if (adapter.minimumInbound === undefined) {
    return {
      code: 2,
      error: "NO_MINIMUM",
      message: "set FIBER_MIN_INBOUND_CKB to the CKB the node should always be able to receive"
    };
  }

  const probe = await adapter.probe();
  if (!probe.reachable) {
    return {
      code: 2,
      error: probe.error?.code ?? "FIBER_RPC_PROBE_FAILED",
      message: probe.error?.message ?? "the node could not be asked"
    };
  }
  if (!probe.inbound_minimum) {
    const warning = probe.warnings?.find((entry) => entry.code === "CHANNEL_DIAGNOSTICS_UNAVAILABLE");
    return { code: 2, error: "CHANNELS_UNAVAILABLE", message: warning?.message ?? "the node's channels could not be listed" };
  }

  const ckb = probe.inbound.find((entry) => entry.asset === "CKB");
  const { ok, total, minimum } = probe.inbound_minimum;
  return {
    code: ok ? 0 : 1,
    node: probe.node?.pubkey,
    asset: "CKB",
    inbound_ckb: formatCkb(total),
    minimum_ckb: formatCkb(minimum),
    largest_channel_ckb: formatCkb(ckb?.largest ?? 0),
    channels: ckb?.channels ?? 0
  };
}
