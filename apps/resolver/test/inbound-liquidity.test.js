import assert from "node:assert/strict";
import test from "node:test";
import { ckbScriptHash, normalizeCkbScript } from "../../../packages/protocol/src/index.js";
import { checkInboundMinimum, formatCkb, inboundLiquidity, parseMinimumInboundCkb } from "../src/inbound-liquidity.js";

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

test("the minimum is read in CKB, with up to 8 decimals", () => {
  assert.equal(parseMinimumInboundCkb("200"), 20_000_000_000n);
  assert.equal(parseMinimumInboundCkb(" 150.5 "), 15_050_000_000n);
  assert.equal(parseMinimumInboundCkb("0.00000001"), 1n);
  assert.equal(parseMinimumInboundCkb("0"), 0n);
  for (const unset of [undefined, null, "", "  "]) assert.equal(parseMinimumInboundCkb(unset), undefined);
  for (const bad of ["-1", "1e3", "1.123456789", "two hundred", "0x64", "1,000"]) {
    assert.throws(() => parseMinimumInboundCkb(bad), { code: "INVALID_MIN_INBOUND_CKB" }, bad);
  }
});

test("the minimum is compared with the CKB inbound only", () => {
  const inbound = [
    { asset: "CKB", channels: 1, total: "15000000000", largest: "15000000000" },
    { asset: "RUSD", type_script_hash: RUSD_HASH, channels: 1, total: "999999999999", largest: "999999999999" }
  ];
  assert.deepEqual(checkInboundMinimum(inbound, 20_000_000_000n), {
    asset: "CKB", ok: false, total: "15000000000", minimum: "20000000000"
  });
  assert.equal(checkInboundMinimum(inbound, 15_000_000_000n).ok, true);
  assert.equal(checkInboundMinimum([], 1n).ok, false);
  assert.equal(checkInboundMinimum(inbound, undefined), undefined);
});

test("shannons read as CKB", () => {
  assert.equal(formatCkb("15000000000"), "150");
  assert.equal(formatCkb("15050000000"), "150.5");
  assert.equal(formatCkb("1"), "0.00000001");
  assert.equal(formatCkb(0n), "0");
});
