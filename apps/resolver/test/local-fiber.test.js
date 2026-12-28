import assert from "node:assert/strict";
import test from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { ckbHash } from "../../../packages/protocol/src/ckb-script.js";
import {
  ckbAddress,
  decodeU128Le,
  encodeU128Le,
  ensureNodeFunded,
  extractPeerId,
  localNodeConfig,
  serializeRawTransaction,
  serializeWitnessArgs,
  signSecp256k1Witness,
  upsertUdtWhitelistYaml
} from "../../../scripts/local-fiber.js";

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

test("encodeU128Le and decodeU128Le round-trip xUDT amounts", () => {
  assert.equal(encodeU128Le("1000000000"), "0x00ca9a3b000000000000000000000000");
  assert.equal(decodeU128Le("0x00ca9a3b000000000000000000000000"), 1000000000n);
  assert.equal(decodeU128Le(encodeU128Le("100000000000")), 100000000000n);
  assert.equal(decodeU128Le("0x00ca9a3b000000000000000000000000deadbeef"), 1000000000n);
  assert.throws(() => encodeU128Le("-1"), /out of range/);
  assert.throws(() => decodeU128Le("0x0001"), /at least 16 bytes/);
});

test("serializeRawTransaction produces a deterministic CKB tx hash", () => {
  const tx = {
    version: "0x0",
    cell_deps: [
      {
        out_point: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" },
        dep_type: "dep_group"
      }
    ],
    header_deps: [],
    inputs: [
      {
        previous_output: { tx_hash: `0x${"22".repeat(32)}`, index: "0x1" },
        since: "0x0"
      }
    ],
    outputs: [
      {
        capacity: "0x4a817c800",
        lock: LOCK_SCRIPT,
        type: null
      }
    ],
    outputs_data: ["0x"]
  };
  const first = `0x${bytesToHex(ckbHash(serializeRawTransaction(tx)))}`;
  const second = `0x${bytesToHex(ckbHash(serializeRawTransaction(tx)))}`;
  assert.match(first, /^0x[0-9a-f]{64}$/);
  assert.equal(first, second);
  // Changing capacity must change the tx hash.
  const modified = { ...tx, outputs: [{ ...tx.outputs[0], capacity: "0x4a817c801" }] };
  assert.notEqual(`0x${bytesToHex(ckbHash(serializeRawTransaction(modified)))}`, first);
});

test("signSecp256k1Witness encodes signature in CKB [r, s, recovery] byte order", () => {
  const privateKey = hexToBytes("01".repeat(32));
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  const personal = new TextEncoder().encode("ckb-default-hash");
  const expectedArgs = `0x${bytesToHex(blake2b(publicKey, { dkLen: 32, personalization: personal }).subarray(0, 20))}`;
  const rawTxHash = `0x${"aa".repeat(32)}`;
  const witnessHex = signSecp256k1Witness(rawTxHash, privateKey);
  const witnessBytes = hexToBytes(witnessHex.slice(2));
  // WitnessArgs table with only lock (header 16 bytes + length 4 bytes + 65-byte sig).
  assert.equal(witnessBytes.length, 85);
  const sig65 = witnessBytes.subarray(20, 85);

  const zeroWitness = serializeWitnessArgs({ lock: new Uint8Array(65) });
  const lenBytes = new Uint8Array(8);
  new DataView(lenBytes.buffer).setBigUint64(0, BigInt(zeroWitness.length), true);
  const hasher = blake2b.create({ dkLen: 32, personalization: personal });
  hasher.update(hexToBytes(rawTxHash.slice(2)));
  hasher.update(lenBytes);
  hasher.update(zeroWitness);
  const digest = hasher.digest();

  const nobleRec = new Uint8Array(65);
  nobleRec[0] = sig65[64];
  nobleRec.set(sig65.subarray(0, 64), 1);
  const recovered = secp256k1.recoverPublicKey(nobleRec, digest, { prehash: false });
  const recoveredArgs = `0x${bytesToHex(blake2b(recovered, { dkLen: 32, personalization: personal }).subarray(0, 20))}`;
  assert.equal(recoveredArgs, expectedArgs);
});

test("upsertUdtWhitelistYaml preserves RUSD and updates TESTUDT idempotently", () => {
  const initial = [
    "ckb:",
    '  rpc_url: "https://testnet.ckbapp.dev/"',
    "  udt_whitelist:",
    "    - name: RUSD",
    "      script:",
    "        code_hash: 0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
    "        hash_type: type",
    "        args: 0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
    "      auto_accept_amount: 1000000000",
    "",
    "services:",
    "  - fiber"
  ].join("\n");
  const scriptA = {
    code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
    hash_type: "type",
    args: `0x${"ab".repeat(32)}`
  };
  const once = upsertUdtWhitelistYaml(initial, { name: "TESTUDT", script: scriptA });
  assert.match(once, /- name: RUSD/);
  assert.match(once, /- name: TESTUDT/);
  assert.match(once, new RegExp(scriptA.args));
  assert.equal(upsertUdtWhitelistYaml(once, { name: "TESTUDT", script: scriptA }), once);

  const scriptB = { ...scriptA, args: `0x${"cd".repeat(32)}` };
  const updated = upsertUdtWhitelistYaml(once, { name: "TESTUDT", script: scriptB });
  assert.equal((updated.match(/- name: TESTUDT/g) ?? []).length, 1);
  assert.match(updated, new RegExp(scriptB.args));
  assert.doesNotMatch(updated, new RegExp(scriptA.args));
  assert.match(updated, /services:\n  - fiber/);
});

// The lines of a release's config.yml that localNodeConfig rewrites.
const RELEASE_CONFIG = [
  "fiber:",
  '  listening_addr: "/ip4/0.0.0.0/tcp/8228"',
  "  announce_listening_addr: true",
  "",
  "rpc:",
  "  # By default RPC only binds to localhost.",
  '  listening_addr: "127.0.0.1:8227"',
  "",
  "ckb:",
  '  rpc_url: "https://testnet.ckbapp.dev/"',
  ""
].join("\n");

test("localNodeConfig keeps a node on loopback, on its own ports, unannounced", () => {
  const config = localNodeConfig(RELEASE_CONFIG, { rpcPort: 18227, p2pPort: 18228 });
  assert.match(config, /^  listening_addr: "\/ip4\/127\.0\.0\.1\/tcp\/18228"$/m);
  assert.match(config, /^  listening_addr: "127\.0\.0\.1:18227"$/m);
  assert.match(config, /^  announce_listening_addr: false$/m);
  assert.doesNotMatch(config, /biscuit_public_key|0\.0\.0\.0/);
});

test("localNodeConfig gives the RPC a Biscuit public key, in the rpc section", () => {
  const key = `ed25519/${"ab".repeat(32)}`;
  const config = localNodeConfig(RELEASE_CONFIG, { rpcPort: 18227, p2pPort: 18228, biscuitPublicKey: key });
  assert.ok(
    config.includes(`rpc:\n  # By default RPC only binds to localhost.\n  listening_addr: "127.0.0.1:18227"\n  biscuit_public_key: "${key}"\n\nckb:`),
    config
  );
  // Only a key in the form Fiber reads is written.
  for (const bad of ["", "ed25519/abc", `ed25519-private/${"ab".repeat(32)}`, `${"ab".repeat(32)}`, `ed25519/${"AB".repeat(32)}`]) {
    assert.throws(() => localNodeConfig(RELEASE_CONFIG, { rpcPort: 18227, p2pPort: 18228, biscuitPublicKey: bad }), /biscuitPublicKey/, bad);
  }
});

test("localNodeConfig stops when a release's config has changed shape", () => {
  const changed = RELEASE_CONFIG.replace('listening_addr: "127.0.0.1:8227"', 'listen: "127.0.0.1:8227"');
  assert.throws(() => localNodeConfig(changed, { rpcPort: 18227, p2pPort: 18228 }), /release config no longer contains/);
});

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}
