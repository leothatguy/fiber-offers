import assert from "node:assert/strict";
import test from "node:test";
import { ckbScriptHash, normalizeCkbScript } from "../../../packages/protocol/src/index.js";
import { inboundLiquidity } from "../src/inbound-liquidity.js";

const RUSD = {
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
};
const RUSD_HASH = ckbScriptHash(normalizeCkbScript(RUSD));

function channel(remote, extra = {}) {
  return {
    state: { state_name: "ChannelReady" },
    enabled: true,
    funding_udt_type_script: null,
    local_balance: "0x0",
    remote_balance: remote,
    ...extra
  };
}

test("inbound liquidity is the partners' balance per asset, with the largest channel", () => {
  const inbound = inboundLiquidity({
    channels: [
      channel("0x37e11d600"), // 150 CKB
      channel("0x14f46b0400"), // 900 CKB
      channel("0x3e8", { funding_udt_type_script: RUSD })
    ]
  }, new Map([[RUSD_HASH, { name: "RUSD" }]]));

  assert.deepEqual(inbound, [
    { asset: "CKB", channels: 2, total: "105000000000", largest: "90000000000" },
    { asset: "RUSD", type_script_hash: RUSD_HASH, channels: 1, total: "1000", largest: "1000" }
  ]);
});

test("only ready, enabled channels count", () => {
  const inbound = inboundLiquidity({
    channels: [
      channel("0x64"),
      channel("0x1000", { enabled: false }),
      channel("0x1000", { state: { state_name: "NegotiatingFunding" } }),
      channel("0x1000", { state: { state_name: "Closed", state_flags: "COOPERATIVE" } })
    ]
  });
  assert.deepEqual(inbound, [{ asset: "CKB", channels: 1, total: "100", largest: "100" }]);
});

test("a token without a configured name is labelled by its type script hash, never as CKB", () => {
  const unnamed = inboundLiquidity({ channels: [channel("0x1", { funding_udt_type_script: RUSD })] });
  assert.equal(unnamed[0].asset, RUSD_HASH);

  const misnamed = inboundLiquidity(
    { channels: [channel("0x1", { funding_udt_type_script: RUSD })] },
    new Map([[RUSD_HASH, { name: "CKB" }]])
  );
  assert.equal(misnamed[0].asset, RUSD_HASH);
});

test("no channels, or an answer without a channel list, is no inbound liquidity", () => {
  assert.deepEqual(inboundLiquidity({ channels: [] }), []);
  assert.deepEqual(inboundLiquidity(undefined), []);
  assert.deepEqual(inboundLiquidity({ channels: [channel("not hex")] }), [{ asset: "CKB", channels: 1, total: "0", largest: "0" }]);
});
