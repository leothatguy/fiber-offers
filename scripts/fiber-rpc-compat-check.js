#!/usr/bin/env node
// Checks every Fiber RPC contract that Fiber Offers relies on against a live
// (unfunded) fnn node. Safe to run in CI against new upstream Fiber releases
// because it needs no funds, no channels, and no private keys.
//
//   FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:compat-check
import { randomBytes } from "node:crypto";
import {
  ckbScriptHash,
  createSignedOffer,
  generateOfferKeyPair
} from "../packages/protocol/src/index.js";
import {
  FiberPaymentClient,
  FiberRpcClient,
  fiberCurrencyForNetwork,
  formatInvoiceDescription,
  networkForChainHash,
  verifyInvoiceForOffer
} from "../packages/sdk/src/index.js";

const rpcUrl = process.env.FIBER_RPC_URL ?? process.env.MERCHANT_FIBER_RPC_URL ?? "http://127.0.0.1:8227";
const rpc = new FiberRpcClient({
  url: rpcUrl,
  token: process.env.FIBER_RPC_TOKEN,
  username: process.env.FIBER_RPC_USERNAME,
  password: process.env.FIBER_RPC_PASSWORD
});
const paymentClient = new FiberPaymentClient({ rpc });
const expirySeconds = Number(process.env.FIBER_COMPAT_EXPIRY_SECONDS ?? 2);
const checks = [];

try {
  const info = await rpc.call("node_info", []);
  const network = networkForChainHash(info?.chain_hash) ?? process.env.FIBER_NETWORK ?? "testnet";
  const currency = fiberCurrencyForNetwork(network);

  await runCheck("node-info", "node_info returns pubkey, version and chain_hash", async () => {
    assertCond(typeof info?.pubkey === "string" && info.pubkey.length >= 64, "node_info.pubkey present", info?.pubkey);
    assertCond(typeof info?.version === "string" && info.version.length > 0, "node_info.version present", info?.version);
    assertCond(typeof info?.chain_hash === "string" && info.chain_hash.startsWith("0x"), "node_info.chain_hash present", info?.chain_hash);
    return { version: info.version, commit_hash: info.commit_hash, network, currency };
  });

  await runCheck("peers-and-channels", "list_peers and list_channels return arrays", async () => {
    const [peers, channels, pending] = await Promise.all([
      rpc.call("list_peers", []),
      rpc.call("list_channels", [{}]),
      rpc.call("list_channels", [{ only_pending: true }])
    ]);
    assertCond(Array.isArray(peers?.peers), "list_peers.peers is an array");
    assertCond(Array.isArray(channels?.channels), "list_channels.channels is an array");
    assertCond(Array.isArray(pending?.channels), "list_channels(only_pending).channels is an array");
    return { peers: peers.peers.length, channels: channels.channels.length, pending: pending.channels.length };
  });

  const keys = generateOfferKeyPair();
  const ckb = { asset_type: "ckb", symbol: "CKB" };
  const ckbOffer = createSignedOffer(
    {
      node_id: info.pubkey,
      network,
      public_key: keys.publicKeyPem,
      resolver_url: "https://compat.example.invalid",
      assets: [ckb],
      amount_min: "100000000",
      amount_max: "100000000",
      description: "RPC compatibility check"
    },
    keys.privateKeyPem
  );

  await runCheck("ckb-invoice-parse-cancel", "CKB new_invoice, parse_invoice, get_invoice and cancel_invoice match contract", async () => {
    const resolutionId = "res_compat-ckb-1";
    const description = formatInvoiceDescription(ckbOffer, resolutionId);
    const created = await rpc.call("new_invoice", [
      {
        amount: "0x5f5e100",
        currency,
        description,
        expiry: "0x12c"
      }
    ]);
    const invoice = created?.invoice_address;
    const paymentHash = created?.invoice?.data?.payment_hash;
    assertCond(typeof invoice === "string" && invoice.length > 0, "new_invoice returned invoice_address");
    assertCond(typeof paymentHash === "string" && paymentHash.startsWith("0x"), "new_invoice returned payment_hash");

    const parsed = await paymentClient.parseInvoice(invoice);
    const verified = verifyInvoiceForOffer({
      parsed,
      offer: ckbOffer,
      request: { amount: "100000000", asset: ckb },
      expectedPaymentHash: paymentHash,
      expectedResolutionId: resolutionId
    });
    assertCond(verified.ok, "verifyInvoiceForOffer passed on live parse_invoice output", verified.failure);

    const open = await rpc.call("get_invoice", [{ payment_hash: paymentHash }]);
    assertCond(open?.status === "Open", "get_invoice reports Open", open?.status);

    const cancelled = await rpc.call("cancel_invoice", [{ payment_hash: paymentHash }]);
    assertCond(cancelled?.status === "Cancelled", "cancel_invoice reports Cancelled", cancelled?.status);

    const afterCancel = await rpc.call("get_invoice", [{ payment_hash: paymentHash }]);
    assertCond(afterCancel?.status === "Cancelled", "get_invoice reports Cancelled after cancel_invoice", afterCancel?.status);
    return { payment_hash: paymentHash, open_status: open.status, cancelled_status: afterCancel.status };
  });

  await runCheck("invoice-expiry", "short-TTL invoice transitions from Open to Expired on the node", async () => {
    const ttl = Math.max(1, Math.min(10, Math.floor(expirySeconds)));
    const created = await rpc.call("new_invoice", [
      {
        amount: "0x5f5e100",
        currency,
        description: formatInvoiceDescription(ckbOffer, "res_compat-expiry"),
        expiry: `0x${ttl.toString(16)}`
      }
    ]);
    const paymentHash = created?.invoice?.data?.payment_hash;
    assertCond(typeof paymentHash === "string", "expiring invoice has payment_hash");
    const deadline = Date.now() + (ttl + 5) * 1000;
    let status;
    while (Date.now() < deadline) {
      await sleep(500);
      const current = await rpc.call("get_invoice", [{ payment_hash: paymentHash }]);
      status = current?.status;
      if (status === "Expired") break;
    }
    assertCond(status === "Expired", "invoice expired on node", status);
    return { ttl_seconds: ttl, final_status: status };
  });

  await runCheck("udt-invoice-parse", "whitelisted UDT new_invoice and parse_invoice udt_script match contract", async () => {
    const token = (info?.udt_cfg_infos ?? []).find((entry) => entry?.script?.code_hash);
    if (!token) return { skipped: true, reason: "node_info.udt_cfg_infos has no whitelisted UDT" };
    const typeScriptHash = ckbScriptHash(token.script);
    const udtAsset = { asset_type: "udt", symbol: token.name ?? "UDT", type_script_hash: typeScriptHash };
    const udtOffer = createSignedOffer(
      {
        node_id: info.pubkey,
        network,
        public_key: keys.publicKeyPem,
        resolver_url: "https://compat.example.invalid",
        assets: [udtAsset],
        amount_min: "100000000",
        amount_max: "100000000",
        description: "UDT compat check"
      },
      keys.privateKeyPem
    );
    const resolutionId = "res_compat-udt-1";
    const created = await rpc.call("new_invoice", [
      {
        amount: "0x5f5e100",
        currency,
        description: formatInvoiceDescription(udtOffer, resolutionId),
        expiry: "0x12c",
        udt_type_script: token.script
      }
    ]);
    const parsed = await paymentClient.parseInvoice(created?.invoice_address);
    const verified = verifyInvoiceForOffer({
      parsed,
      offer: udtOffer,
      request: { amount: "100000000", asset: udtAsset },
      expectedPaymentHash: created?.invoice?.data?.payment_hash,
      expectedResolutionId: resolutionId
    });
    assertCond(verified.ok, "verifyInvoiceForOffer passed on live UDT invoice", verified.failure);
    assertCond(verified.invoice?.type_script_hash === typeScriptHash, "parsed udt_script hashes to type_script_hash");
    return { token: token.name ?? "UDT", type_script_hash: typeScriptHash };
  });

  await runCheck("wrong-currency-rejected", "new_invoice rejects a currency from another network", async () => {
    const wrongCurrency = currency === "Fibb" ? "Fibt" : "Fibb";
    let rejected = false;
    let message;
    try {
      await rpc.call("new_invoice", [{ amount: "0x5f5e100", currency: wrongCurrency, description: "wrong currency", expiry: "0x3c" }]);
    } catch (error) {
      rejected = true;
      message = error.message;
    }
    assertCond(rejected, `node rejected wrong currency ${wrongCurrency}`);
    return { wrong_currency: wrongCurrency, error: message };
  });

  await runCheck("unknown-payment-rejected", "get_payment rejects an unknown payment hash with an RPC error", async () => {
    const unknownHash = `0x${randomBytes(32).toString("hex")}`;
    let rejected = false;
    let message;
    try {
      await paymentClient.getPayment(unknownHash);
    } catch (error) {
      rejected = true;
      message = error.message;
    }
    assertCond(rejected, "get_payment rejected unknown hash");
    return { error: message };
  });

  const failed = checks.filter((item) => item.status === "failed").length;
  const passed = checks.filter((item) => item.status === "passed").length;
  const skipped = checks.filter((item) => item.status === "skipped").length;
  const report = {
    ok: failed === 0,
    rpc_url: rpcUrl,
    node: { version: info?.version, commit_hash: info?.commit_hash, network, chain_hash: info?.chain_hash },
    summary: { passed, failed, skipped },
    checks
  };
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.log(
    JSON.stringify(
      {
        ok: false,
        rpc_url: rpcUrl,
        error: { code: error.code ?? "FIBER_COMPAT_CHECK_FAILED", message: error.message }
      },
      null,
      2
    )
  );
  process.exitCode = 1;
}

async function runCheck(id, title, fn) {
  const startedAt = Date.now();
  try {
    const detail = (await fn()) ?? {};
    checks.push({ id, title, status: detail.skipped ? "skipped" : "passed", duration_ms: Date.now() - startedAt, ...detail });
  } catch (error) {
    checks.push({
      id,
      title,
      status: "failed",
      duration_ms: Date.now() - startedAt,
      error: { message: error.message, details: error.details }
    });
  }
}

function assertCond(condition, message, details = undefined) {
  if (condition) return;
  const error = new Error(`expected: ${message}`);
  error.details = details;
  throw error;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
