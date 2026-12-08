import assert from "node:assert/strict";
import test from "node:test";
import { ckbAddress, ensureNodeFunded, extractPeerId } from "../../../scripts/local-fiber.js";

const TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const LOCK_SCRIPT = {
  code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hash_type: "type",
  args: "0x466ff5908330bd918601619791f5649020818196"
};

test("extractPeerId reads the node's own PeerId and ignores remote /p2p/ dial lines", () => {
  const log = [
    "INFO fnn::fiber::network: Started listening tentacle on [\"/ip4/127.0.0.1/tcp/8228/p2p/QmTZSbQGRYpVeArxuFMxbxUWPkyFvngEH7W3SnxMyJtRGU\"], peer id PeerId(QmTZSbQGRYpVeArxuFMxbxUWPkyFvngEH7W3SnxMyJtRGU), announced addresses []",
    "INFO Dialed /ip4/18.162.235.225/tcp/8119/p2p/QmXen3eUHhywmutEzydCsW4hXBoeVmdET2FJvMX69XJ1Eo"
  ].join("\n");
  assert.equal(extractPeerId(log), "QmTZSbQGRYpVeArxuFMxbxUWPkyFvngEH7W3SnxMyJtRGU");
  assert.equal(extractPeerId("no peer here"), undefined);
});

test("ckbAddress encodes a secp256k1 testnet lock script", () => {
  assert.equal(
    ckbAddress(LOCK_SCRIPT, "ckt"),
    "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq2xdl6epqeshkgcvqtpj7gl2eysyzqcr9s98rzmm"
  );
});

test("ensureNodeFunded skips faucet claim when capacity is already above minimum", async () => {
  let faucetCalled = false;
  const fetchImpl = async (url) => {
    if (url.includes("faucet")) {
      faucetCalled = true;
      throw new Error("should not call faucet");
    }
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: { capacity: "0x4a817c8000" } }); // 3200 CKB
  };

  const result = await ensureNodeFunded({
    name: "payer",
    info: { chain_hash: TESTNET_CHAIN_HASH, default_funding_lock_script: LOCK_SCRIPT },
    minCkb: 2000,
    ckbRpcUrl: "http://ckb.test",
    faucetUrl: "http://faucet.test/claim_events",
    fetchImpl
  });

  assert.equal(faucetCalled, false);
  assert.equal(result.status, "already_funded");
  assert.equal(result.capacity_ckb, "3200");
});

test("ensureNodeFunded claims from faucet and polls until confirmed", async () => {
  let balanceCalls = 0;
  const claimed = [];
  const fetchImpl = async (url, init) => {
    if (url.includes("faucet")) {
      claimed.push(JSON.parse(init.body));
      return jsonResponse({ data: { id: "claim-42" } });
    }
    balanceCalls += 1;
    // First call: 0 CKB; second call: 10000 CKB.
    const capacity = balanceCalls === 1 ? "0x0" : "0xe8d4a51000";
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: { capacity } });
  };

  const result = await ensureNodeFunded({
    name: "payer",
    info: { chain_hash: TESTNET_CHAIN_HASH, default_funding_lock_script: LOCK_SCRIPT },
    minCkb: 2000,
    claimAmount: "10000",
    pollIntervalMs: 1,
    timeoutMs: 5000,
    ckbRpcUrl: "http://ckb.test",
    faucetUrl: "http://faucet.test/claim_events",
    fetchImpl,
    sleepImpl: async () => {}
  });

  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].claim_event.amount, "10000");
  assert.equal(result.status, "funded");
  assert.equal(result.claim_id, "claim-42");
  assert.equal(result.capacity_ckb, "10000");
});

test("ensureNodeFunded refuses non-testnet chains", async () => {
  await assert.rejects(
    () =>
      ensureNodeFunded({
        name: "mainnet-node",
        info: {
          chain_hash: "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5",
          default_funding_lock_script: LOCK_SCRIPT
        },
        fetchImpl: async () => {
          throw new Error("should not call network");
        }
      }),
    /non-testnet chain/
  );
});

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}
