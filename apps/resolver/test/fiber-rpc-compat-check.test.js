import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { serializeCkbScript } from "../../../packages/protocol/src/index.js";
import { writeFakeFiberTools } from "./helpers/fake-fiber-tools.js";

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

// An empty home for the script's tools: it never finds a Fiber release or the
// Biscuit CLI that a developer has installed.
const emptyHome = await mkdtemp(join(tmpdir(), "fiber-compat-test-home-"));
// Stand-ins for both, for the check that starts a node of its own.
const tools = await writeFakeFiberTools();
test.after(async () => {
  await tools.remove();
  await rm(emptyHome, { recursive: true, force: true });
});

function runCheck(env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, FIBER_LOCAL_HOME: emptyHome, ...env } }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, report: JSON.parse(stdout.trim()) });
    });
  });
}

test("passes the 7 RPC checks against a conforming node, and skips the token check without its tools", async () => {
  await withMockFiberNode({}, async (url) => {
    const { code, report } = await runCheck({ FIBER_RPC_URL: url, FIBER_COMPAT_EXPIRY_SECONDS: "1" });
    assert.equal(code, 0);
    assert.equal(report.ok, true);
    assert.equal(report.summary.passed, 7);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.skipped, 1);
    const tokenCheck = report.checks.find((item) => item.id === "token-permissions");
    assert.equal(tokenCheck.status, "skipped");
    assert.match(tokenCheck.reason, /no Fiber 0\.10\.1-mock release here/);
  });
});

test("with a release and the Biscuit CLI, checks what a token-protected node allows the resolver's token", async () => {
  await withMockFiberNode({}, async (url) => {
    const { code, report } = await runCheck({
      FIBER_RPC_URL: url,
      FIBER_COMPAT_EXPIRY_SECONDS: "1",
      FIBER_GUARDED_FNN_DIR: tools.fnn,
      FIBER_GUARDED_BISCUIT: tools.biscuit
    });
    assert.equal(code, 0, JSON.stringify(report.checks.at(-1)));
    assert.deepEqual(report.summary, { passed: 8, failed: 0, skipped: 0 });
    const tokenCheck = report.checks.find((item) => item.id === "token-permissions");
    assert.equal(tokenCheck.status, "passed");
    assert.equal(tokenCheck.node.rpc_asks_for_token, true);
    assert.equal(tokenCheck.token_facts.length, 5);
    assert.deepEqual(Object.values(tokenCheck.refused_to_the_token), [-32999, -32999, -32999, -32999, -32999, -32999]);
    assert.deepEqual(tokenCheck.refused_without_each_fact['read("invoices")'], ["get_invoice"]);
    assert.equal(tokenCheck.refused_without_a_valid_token.no_token.length, 5);
    // No token and no key is written to the report.
    assert.doesNotMatch(JSON.stringify(report), /fake\.[0-9a-f]{64}\.|ed25519-private/);
  });
});

test("exits 1 when a node lets the resolver's token read payments", async () => {
  await withMockFiberNode({}, async (url) => {
    const { code, report } = await runCheck({
      FIBER_RPC_URL: url,
      FIBER_COMPAT_EXPIRY_SECONDS: "1",
      FIBER_GUARDED_FNN_DIR: tools.fnn,
      FIBER_GUARDED_BISCUIT: tools.biscuit,
      FAKE_FNN: "lenient"
    });
    assert.equal(code, 1);
    const tokenCheck = report.checks.find((item) => item.id === "token-permissions");
    assert.equal(tokenCheck.status, "failed");
    assert.deepEqual(tokenCheck.error.details, ["the token is not refused get_payment"]);
  });
});

test("a release that was named must be usable: the token check then fails, and is not skipped", async () => {
  await withMockFiberNode({}, async (url) => {
    const noRelease = await runCheck({ FIBER_RPC_URL: url, FIBER_COMPAT_EXPIRY_SECONDS: "1", FIBER_GUARDED_FNN_DIR: emptyHome });
    assert.equal(noRelease.code, 1);
    assert.match(noRelease.report.checks.at(-1).error.message, /FIBER_GUARDED_FNN_DIR holds fnn/);

    const noBiscuit = await runCheck({ FIBER_RPC_URL: url, FIBER_COMPAT_EXPIRY_SECONDS: "1", FIBER_GUARDED_FNN_DIR: tools.fnn });
    assert.equal(noBiscuit.code, 1);
    assert.match(noBiscuit.report.checks.at(-1).error.message, /the Biscuit CLI is installed/);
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
