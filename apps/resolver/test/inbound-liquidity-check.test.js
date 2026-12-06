import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/inbound-liquidity-check.js", import.meta.url));

// A Fiber node answering node_info, list_peers and list_channels; `channels`
// is what list_channels returns, or an Error for a failed call.
async function withNode(channels, callback) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method } = JSON.parse(body);
      const answer =
        method === "list_channels" && channels instanceof Error
          ? { error: { code: -32601, message: channels.message } }
          : {
              result:
                method === "list_channels" ? { channels }
                : method === "list_peers" ? { peers: [{ pubkey: "02peer", address: "/ip4/127.0.0.1/tcp/8228" }] }
                : { pubkey: "02merchant", version: "0.10.1", peers_count: "0x1", channel_count: "0x1" }
            };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function run(env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env } }, (error, stdout) => {
      resolve({ code: error ? error.code : 0, report: JSON.parse(stdout.trim()) });
    });
  });
}

const ready = (remote) => ({
  pubkey: "02peer",
  is_public: true,
  funding_udt_type_script: null,
  state: { state_name: "ChannelReady" },
  enabled: true,
  local_balance: "0x0",
  remote_balance: remote,
  pending_tlcs: []
});

test("exits 0 when the node can receive the minimum, and 1 when it cannot", async () => {
  await withNode([ready("0x37e11d600"), ready("0x14f46b0400")], async (url) => {
    const enough = await run({ FIBER_RPC_URL: url, FIBER_MIN_INBOUND_CKB: "200" });
    assert.equal(enough.code, 0);
    assert.deepEqual(enough.report, {
      check: "inbound_liquidity",
      ok: true,
      node: "02merchant",
      asset: "CKB",
      inbound_ckb: "1050",
      minimum_ckb: "200",
      largest_channel_ckb: "900",
      channels: 2
    });

    const short = await run({ FIBER_RPC_URL: url, FIBER_MIN_INBOUND_CKB: "1050.00000001" });
    assert.equal(short.code, 1);
    assert.equal(short.report.ok, false);
    assert.equal(short.report.inbound_ckb, "1050");
  });
});

test("a node with no channel cannot receive the minimum", async () => {
  await withNode([], async (url) => {
    const { code, report } = await run({ FIBER_RPC_URL: url, FIBER_MIN_INBOUND_CKB: "1" });
    assert.equal(code, 1);
    assert.equal(report.inbound_ckb, "0");
    assert.equal(report.channels, 0);
  });
});

test("exits 2 when it cannot tell", async () => {
  await withNode(new Error("Method not found"), async (url) => {
    const unreadable = await run({ FIBER_RPC_URL: url, FIBER_MIN_INBOUND_CKB: "200" });
    assert.equal(unreadable.code, 2);
    assert.equal(unreadable.report.error, "CHANNELS_UNAVAILABLE");

    const unset = await run({ FIBER_RPC_URL: url });
    assert.equal(unset.code, 2);
    assert.equal(unset.report.error, "NO_MINIMUM");

    const invalid = await run({ FIBER_RPC_URL: url, FIBER_MIN_INBOUND_CKB: "lots" });
    assert.equal(invalid.code, 2);
    assert.equal(invalid.report.error, "INVALID_MIN_INBOUND_CKB");
  });

  const mock = await run({ FIBER_INVOICE_MODE: "mock", FIBER_MIN_INBOUND_CKB: "200" });
  assert.equal(mock.code, 2);
  assert.equal(mock.report.error, "NO_NODE");

  const down = await run({ FIBER_RPC_URL: "http://127.0.0.1:1", FIBER_MIN_INBOUND_CKB: "200", FIBER_RPC_TIMEOUT_MS: "2000" });
  assert.equal(down.code, 2);
  assert.equal(down.report.ok, false);
});
