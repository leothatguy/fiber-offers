import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/live-fiber-invoice-check.js", import.meta.url));
const TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";

test("live-fiber-invoice-check sends offer network currency and forwards Biscuit token", async () => {
  const authHeaders = [];
  const invoiceParams = [];
  const paymentHash = `0x${"ab".repeat(32)}`;
  const server = createServer((request, response) => {
    authHeaders.push(request.headers.authorization);
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      let result = {};
      if (method === "node_info") {
        result = { pubkey: `02${"a".repeat(64)}`, chain_hash: TESTNET_CHAIN_HASH, peers_count: "0x1", channel_count: "0x1" };
      } else if (method === "list_peers") {
        result = { peers: [] };
      } else if (method === "list_channels") {
        result = { channels: [] };
      } else if (method === "new_invoice") {
        invoiceParams.push(params[0]);
        result = { invoice_address: "fibt1000testinvoice", invoice: { amount: params[0].amount, currency: params[0].currency, data: { payment_hash: paymentHash, timestamp: `0x${Date.now().toString(16)}` } } };
      } else if (method === "get_invoice") {
        result = { status: "Open", invoice: { amount: "0x5f5e100", currency: "Fibt" } };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const result = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [SCRIPT],
        {
          env: {
            PATH: process.env.PATH,
            FIBER_RPC_URL: url,
            FIBER_RPC_TOKEN: "biscuit-secret",
            FIBER_CHECK_AMOUNT: "100000000"
          }
        },
        (error, stdout, stderr) => {
          resolve({
            code: error ? error.code : 0,
            stdout: stdout.trim() ? JSON.parse(stdout.trim()) : undefined,
            stderr: stderr.trim()
          });
        }
      );
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.ok, true);
    assert.equal(result.stdout.network, "testnet");
    assert.equal(result.stdout.fiber_currency, "Fibt");
    assert.equal(result.stdout.fiber_invoice_status, "Open");
    assert.equal(invoiceParams.length, 1);
    assert.equal(invoiceParams[0].currency, "Fibt");
    assert.equal(invoiceParams[0].amount, "0x5f5e100");
    assert.match(invoiceParams[0].expiry, /^0x[0-9a-f]+$/);
    assert.ok(authHeaders.length >= 3);
    assert.ok(authHeaders.every((header) => header === "Bearer biscuit-secret"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
