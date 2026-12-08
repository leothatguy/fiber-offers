import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { serializeCkbScript } from "../../../packages/protocol/src/index.js";

const SCRIPT = fileURLToPath(new URL("../../../scripts/fiber-rpc-compat-check.js", import.meta.url));
const PUBKEY = "02bd8800dca042f068f733848eecf248f66d72b1c4aceb58100852d9be228c9ccf";
const TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const RUSD_SCRIPT = {
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
};

async function withMockFiberNode({ breakPayee = false } = {}, callback) {
  const invoices = new Map();
  const byAddress = new Map();
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (payload) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
      };

      if (method === "node_info") {
        return reply({
          result: {
            pubkey: PUBKEY,
            version: "0.10.1-mock",
            commit_hash: "mock",
            chain_hash: TESTNET_CHAIN_HASH,
            udt_cfg_infos: [{ name: "RUSD", script: RUSD_SCRIPT, auto_accept_amount: "0x3b9aca00" }]
          }
        });
      }
      if (method === "list_peers") return reply({ result: { peers: [] } });
      if (method === "list_channels") return reply({ result: { channels: [] } });
      if (method === "new_invoice") {
        const input = params[0];
        if (input.currency !== "Fibt") {
          return reply({ error: { code: -32000, message: "Currency must be Fibt with the chain network" } });
        }
        const paymentHash = `0x${randomBytes(32).toString("hex")}`;
        const address = `fibt1mock${paymentHash.slice(2, 18)}`;
        const createdAt = Date.now();
        const expirySec = Number(BigInt(input.expiry ?? "0x12c"));
        const attrs = [
          { description: input.description },
          { expiry_time: input.expiry ?? "0x12c" },
          ...(breakPayee ? [] : [{ payee_public_key: PUBKEY }]),
          ...(input.udt_type_script
            ? [{ udt_script: `0x${Buffer.from(serializeCkbScript(input.udt_type_script)).toString("hex")}` }]
            : [])
        ];
        const record = {
          invoice_address: address,
          invoice: {
            currency: input.currency,
            amount: input.amount,
            data: {
              timestamp: `0x${createdAt.toString(16)}`,
              payment_hash: paymentHash,
              attrs
            }
          },
          createdAt,
          expirySec,
          status: "Open"
        };
        invoices.set(paymentHash, record);
        byAddress.set(address, record);
        return reply({ result: { invoice_address: address, invoice: record.invoice } });
      }
      if (method === "parse_invoice") {
        const record = byAddress.get(params[0].invoice);
        return reply({ result: { invoice: record.invoice } });
      }
      if (method === "get_invoice") {
        const record = invoices.get(params[0].payment_hash);
        if (record.status === "Open" && Date.now() >= record.createdAt + record.expirySec * 1000) {
          record.status = "Expired";
        }
        return reply({ result: { invoice_address: record.invoice_address, invoice: record.invoice, status: record.status } });
      }
      if (method === "cancel_invoice") {
        const record = invoices.get(params[0].payment_hash);
        record.status = "Cancelled";
        return reply({ result: { invoice_address: record.invoice_address, invoice: record.invoice, status: "Cancelled" } });
      }
      if (method === "get_payment") {
        return reply({ error: { code: -32000, message: "InvalidParameter: Payment session not found" } });
      }
      return reply({ error: { code: -32601, message: `Unknown method ${method}` } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function runCheck(env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env } }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, report: JSON.parse(stdout.trim()) });
    });
  });
}

test("passes all 7 RPC compatibility checks against a conforming node", async () => {
  await withMockFiberNode({}, async (url) => {
    const { code, report } = await runCheck({ FIBER_RPC_URL: url, FIBER_COMPAT_EXPIRY_SECONDS: "1" });
    assert.equal(code, 0);
    assert.equal(report.ok, true);
    assert.equal(report.summary.passed, 7);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.skipped, 0);
  });
});

test("exits 1 when upstream parse_invoice drops payee_public_key", async () => {
  await withMockFiberNode({ breakPayee: true }, async (url) => {
    const { code, report } = await runCheck({ FIBER_RPC_URL: url, FIBER_COMPAT_EXPIRY_SECONDS: "1" });
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.equal(report.summary.failed, 2);
    const ckbCheck = report.checks.find((item) => item.id === "ckb-invoice-parse-cancel");
    assert.equal(ckbCheck.status, "failed");
    assert.equal(ckbCheck.error.details.code, "INVOICE_PAYEE_MISSING");
  });
});
