import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/fiber-direct-channel-fixture.js", import.meta.url));
const RUSD_SCRIPT = {
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
};

async function withPair(handlers, callback) {
  const startNode = async (handler) => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id, method, params } = JSON.parse(body);
        const answer = handler(method, params);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((resolve) => server.close(resolve))
    };
  };

  const merchant = await startNode(handlers.merchant);
  const payer = await startNode(handlers.payer);
  try {
    return await callback({ merchantUrl: merchant.url, payerUrl: payer.url });
  } finally {
    await Promise.all([merchant.close(), payer.close()]);
  }
}

function runFixture(env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => {
      resolve({
        code: error ? error.code : 0,
        stdout: stdout.trim() ? JSON.parse(stdout.trim()) : undefined,
        stderr: stderr.trim() ? JSON.parse(stderr.trim()) : undefined
      });
    });
  });
}

test("resolves UDT by symbol from merchant node_info and executes open_channel", async () => {
  const opened = [];
  let udtReady = false;

  await withPair(
    {
      merchant(method, params) {
        if (method === "node_info") {
          return {
            result: {
              pubkey: "03merchant",
              version: "0.10.1",
              peers_count: "0x1",
              channel_count: "0x1",
              udt_cfg_infos: [{ name: "RUSD", script: RUSD_SCRIPT, auto_accept_amount: "0x3b9aca00" }]
            }
          };
        }
        if (method === "list_peers") return { result: { peers: [{ pubkey: "02payer", address: "/ip4/127.0.0.1/tcp/8230" }] } };
        if (method === "list_channels") {
          if (params?.[0]?.only_pending) return { result: { channels: [] } };
          return {
            result: {
              channels: [
                {
                  pubkey: "02payer",
                  state: { state_name: "ChannelReady" },
                  enabled: true,
                  is_public: false,
                  funding_udt_type_script: null,
                  local_balance: "0x0",
                  remote_balance: "0x100"
                }
              ]
            }
          };
        }
        return { result: {} };
      },
      payer(method, params) {
        if (method === "node_info") return { result: { pubkey: "02payer", version: "0.10.1", peers_count: "0x1", channel_count: "0x1" } };
        if (method === "list_peers") return { result: { peers: [{ pubkey: "03merchant", address: "/ip4/127.0.0.1/tcp/8228" }] } };
        if (method === "open_channel") {
          opened.push(params[0]);
          udtReady = true;
          return { result: { temporary_channel_id: "0xtempudt" } };
        }
        if (method === "list_channels") {
          const onlyPending = Boolean(params?.[0]?.only_pending);
          if (onlyPending) return { result: { channels: [] } };
          const channels = [
            {
              pubkey: "03merchant",
              state: { state_name: "ChannelReady" },
              enabled: true,
              is_public: false,
              funding_udt_type_script: null,
              local_balance: "0x100",
              remote_balance: "0x0"
            }
          ];
          if (udtReady) {
            channels.push({
              pubkey: "03merchant",
              state: { state_name: "ChannelReady" },
              enabled: true,
              is_public: false,
              funding_udt_type_script: RUSD_SCRIPT,
              local_balance: "0x3b9aca00",
              remote_balance: "0x0"
            });
          }
          return { result: { channels } };
        }
        return { result: {} };
      }
    },
    async ({ merchantUrl, payerUrl }) => {
      const planned = await runFixture({
        MERCHANT_FIBER_RPC_URL: merchantUrl,
        PAYER_FIBER_RPC_URL: payerUrl,
        FIBER_DIRECT_CHANNEL_UDT: "RUSD"
      });
      assert.equal(planned.code, 0);
      assert.equal(planned.stdout.mode, "plan");
      assert.equal(planned.stdout.plan.status, "ready_to_execute");
      assert.deepEqual(planned.stdout.plan.funding_udt_type_script, RUSD_SCRIPT);

      const executed = await runFixture({
        MERCHANT_FIBER_RPC_URL: merchantUrl,
        PAYER_FIBER_RPC_URL: payerUrl,
        FIBER_DIRECT_CHANNEL_UDT: "RUSD",
        FIBER_FIXTURE_OPEN_DIRECT_CHANNEL: "true",
        FIBER_DIRECT_CHANNEL_WAIT_READY: "true",
        FIBER_DIRECT_CHANNEL_WAIT_TIMEOUT_MS: "5000"
      });
      assert.equal(executed.code, 0);
      assert.equal(executed.stdout.mode, "executed");
      assert.equal(opened.length, 1);
      assert.deepEqual(opened[0].funding_udt_type_script, RUSD_SCRIPT);
      assert.equal(opened[0].funding_amount, "0x3b9aca00");
    }
  );
});

test("fails with UDT_SCRIPT_NOT_FOUND when named UDT is absent from merchant whitelist", async () => {
  await withPair(
    {
      merchant(method) {
        if (method === "node_info") return { result: { pubkey: "03merchant", udt_cfg_infos: [] } };
        return { result: { peers: [], channels: [] } };
      },
      payer(method) {
        if (method === "node_info") return { result: { pubkey: "02payer" } };
        return { result: { peers: [], channels: [] } };
      }
    },
    async ({ merchantUrl, payerUrl }) => {
      const result = await runFixture({
        MERCHANT_FIBER_RPC_URL: merchantUrl,
        PAYER_FIBER_RPC_URL: payerUrl,
        FIBER_DIRECT_CHANNEL_UDT: "UNKNOWN_TOKEN"
      });
      assert.equal(result.code, 1);
      assert.equal(result.stderr.error.code, "UDT_SCRIPT_NOT_FOUND");
    }
  );
});
