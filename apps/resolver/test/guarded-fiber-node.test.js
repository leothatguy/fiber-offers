// scripts/guarded-fiber-node.js starts a Fiber node whose RPC asks for a
// Biscuit token, for the live checks. Those need the real fnn and the real
// Biscuit CLI. Here both are stood in for by small programs
// (helpers/fake-fiber-tools.js), so that the helper's own work is tested
// everywhere: the configuration it writes, the tokens it hands out, how it
// waits, fails and cleans up, and how it reads a node's answers.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeFakeFiberTools } from "./helpers/fake-fiber-tools.js";

// Before the helper is loaded: its tools are looked for under this home, never
// in a developer's own .fiber-offers directory.
const home = await mkdtemp(join(tmpdir(), "fiber-guarded-test-home-"));
process.env.FIBER_LOCAL_HOME = home;
delete process.env.FIBER_GUARDED_BISCUIT;
delete process.env.FIBER_GUARDED_FNN_DIR;
const {
  biscuitProgram,
  fnnDirectory,
  installBiscuit,
  METHODS_REFUSED_TO_A_RESOLVER,
  refusalsOf,
  RESOLVER_METHODS,
  RESOLVER_TOKEN_FACTS,
  resolverTokenScope,
  startGuardedNode,
  UNAUTHORIZED_RPC_CODE
} = await import("../../../scripts/guarded-fiber-node.js");

const tools = await writeFakeFiberTools();
const { fnn, biscuit } = tools;
// Where these tests' nodes make their directories, apart from those of any
// other test running at the same time.
const parentDirectory = await mkdtemp(join(tmpdir(), "fiber-guarded-test-nodes-"));
test.after(async () => {
  await tools.remove();
  await rm(home, { recursive: true, force: true });
  await rm(parentDirectory, { recursive: true, force: true });
});

// Runs `run` with the stand-in node behaving as FAKE_FNN says.
async function withFakeFnn(behaviour, run) {
  process.env.FAKE_FNN = behaviour;
  try {
    return await run();
  } finally {
    delete process.env.FAKE_FNN;
  }
}

test("the node is fresh, on loopback, and its RPC checks tokens signed with its key", async () => {
  const node = await startGuardedNode({ fnn, biscuit, parentDirectory });
  try {
    const { started } = node.info;
    assert.equal(node.info.version, "0.10.1-fake");
    assert.match(node.rpcUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(node.biscuitPublicKey, /^ed25519\/[0-9a-f]{64}$/);
    // Started as local-fiber.js starts a node, from a directory of its own.
    assert.deepEqual(started.arguments, ["-c", "config.yml", "-d", "."]);
    assert.deepEqual(await readdir(parentDirectory), [started.directory.split("/").at(-1)]);
    assert.match(started.directory, /\/fiber-guarded-[A-Za-z0-9]{6}$/);
    assert.equal(started.has_password, true);
    assert.match(started.ckb_key, /^[0-9a-f]{64}\n$/);
    assert.equal(started.ckb_key_mode, "600");
    assert.match(started.p2p, /^\/ip4\/127\.0\.0\.1\/tcp\/\d+$/);
    assert.notEqual(started.p2p.split("/").at(-1), new URL(node.rpcUrl).port);
    assert.equal(started.announces, false);

    // The resolver's token is refused everything outside its five methods...
    const resolverToken = await node.mint(RESOLVER_TOKEN_FACTS);
    const refusals = await refusalsOf(node.rpcUrl, resolverToken);
    assert.deepEqual(Object.keys(refusals), [...METHODS_REFUSED_TO_A_RESOLVER]);
    for (const [method, answer] of Object.entries(refusals)) {
      assert.deepEqual(answer, { refused: true, code: UNAUTHORIZED_RPC_CODE }, method);
    }
    // ...and allowed what it names.
    assert.deepEqual(await refusalsOf(node.rpcUrl, resolverToken, ["list_peers"]), { list_peers: { refused: false } });

    // A token that does allow a method is not reported as refused, even when
    // the node then turns the empty request down for its own reasons.
    const payer = await node.mint(['write("payments")']);
    assert.deepEqual(await refusalsOf(node.rpcUrl, payer, ["send_payment"]), { send_payment: { refused: false, code: -32602 } });

    // No token, and a token signed with a key the node does not know.
    assert.equal((await refusalsOf(node.rpcUrl, undefined, ["node_info"])).node_info.refused, true);
    const stranger = await node.mintWithAnotherKey(RESOLVER_TOKEN_FACTS);
    assert.notEqual(stranger.split(".")[1], resolverToken.split(".")[1]);
    assert.equal((await refusalsOf(node.rpcUrl, stranger, ["node_info"])).node_info.refused, true);

    await node.stop();
    // Nothing is left: no directory, and nothing listening.
    assert.deepEqual(await readdir(parentDirectory), []);
    await assert.rejects(fetch(node.rpcUrl, { method: "POST", body: "{}" }));
  } finally {
    await node.stop();
  }
});

test("a node that follows the guide has no problems with the resolver's token", async () => {
  const node = await startGuardedNode({ fnn, biscuit, parentDirectory });
  try {
    const scope = await resolverTokenScope(node);
    assert.deepEqual(scope.problems, []);
    assert.deepEqual(
      scope.refused_to_the_token,
      Object.fromEntries(METHODS_REFUSED_TO_A_RESOLVER.map((method) => [method, UNAUTHORIZED_RPC_CODE]))
    );
    // Each fact opens exactly the method that needs it.
    assert.deepEqual(scope.refused_without_each_fact, {
      'read("node")': ["node_info"],
      'read("invoices")': ["get_invoice"],
      'write("invoices")': ["new_invoice"],
      'read("peers")': ["list_peers"],
      'read("channels")': ["list_channels"]
    });
    const all = Object.keys(RESOLVER_METHODS);
    assert.deepEqual(scope.refused_without_a_valid_token, { no_token: all, signed_with_another_key: all });
    // The token it used is the guide's, and works.
    assert.deepEqual(await refusalsOf(node.rpcUrl, scope.token, ["node_info"]), { node_info: { refused: false } });
  } finally {
    await node.stop();
  }
});

test("a node that lets the resolver's token do more is reported", async () => {
  await withFakeFnn("lenient", async () => {
    const node = await startGuardedNode({ fnn, biscuit, parentDirectory });
    try {
      const scope = await resolverTokenScope(node);
      assert.deepEqual(scope.problems, ["the token is not refused get_payment"]);
      assert.equal(scope.refused_to_the_token.get_payment, -32602);
    } finally {
      await node.stop();
    }
  });
});

test("a node that stops while starting is reported with its log, and cleaned up", async () => {
  await withFakeFnn("fails", () =>
    assert.rejects(startGuardedNode({ fnn, biscuit, parentDirectory }), /stopped while starting:\nfake fnn: the store is locked/)
  );
  assert.deepEqual(await readdir(parentDirectory), []);
});

test("a node that never answers is given up on, stopped and cleaned up", async () => {
  await withFakeFnn("silent", () =>
    assert.rejects(startGuardedNode({ fnn, biscuit, parentDirectory, timeoutMs: 1200 }), /did not answer within 1200 ms/)
  );
  assert.deepEqual(await readdir(parentDirectory), []);
});

test("without a Fiber release or the Biscuit CLI it says what to install", async () => {
  // Nothing is installed under this test's home.
  assert.equal(fnnDirectory(), undefined);
  assert.equal(biscuitProgram(), undefined);
  await assert.rejects(startGuardedNode({ biscuit }), /no Fiber release to start: run `npm run fiber:local -- install`/);
  await assert.rejects(startGuardedNode({ fnn }), /the Biscuit CLI is not installed: run `npm run fiber:guarded -- install`/);

  // Both can be named instead.
  process.env.FIBER_GUARDED_FNN_DIR = fnn;
  process.env.FIBER_GUARDED_BISCUIT = biscuit;
  try {
    assert.equal(fnnDirectory(), fnn);
    assert.equal(biscuitProgram(), biscuit);
  } finally {
    delete process.env.FIBER_GUARDED_FNN_DIR;
    delete process.env.FIBER_GUARDED_BISCUIT;
  }
});

test(
  "a download that is not the pinned Biscuit CLI is discarded",
  { skip: process.platform !== "linux" || process.arch !== "x64" ? "only the x86_64 Linux build is pinned" : false },
  async () => {
    let asked;
    await assert.rejects(
      installBiscuit({
        fetchArchive: async (url, destination) => {
          asked = url;
          await writeFile(destination, "not the archive");
        }
      }),
      /checksum mismatch for biscuit-0\.6\.0-x86_64-unknown-linux-musl\.tar\.gz/
    );
    assert.equal(asked, "https://github.com/eclipse-biscuit/biscuit-cli/releases/download/0.6.0/biscuit-0.6.0-x86_64-unknown-linux-musl.tar.gz");
    assert.equal(biscuitProgram(), undefined);
    assert.equal(existsSync(join(home, "releases/biscuit-0.6.0")), false);
  }
);

test("the resolver's token and the refused methods are the deployment guide's", async () => {
  const guide = await readFile(new URL("../../../docs/deployment.md", import.meta.url), "utf8");
  const section = guide.slice(guide.indexOf("## Fiber RPC Access"), guide.indexOf("## Webhook Targets")).replace(/\n/g, " ");

  // The token: the guide's datalog block, line for line.
  const [, datalog] = /```datalog (.*?)```/.exec(section);
  assert.deepEqual(datalog.trim().split(/;\s*/).filter(Boolean), [...RESOLVER_TOKEN_FACTS]);

  // The five methods the resolver calls, each needing one of the token's facts.
  const [, called] = /calls five methods on the merchant node: ([^.]*)\./.exec(section);
  assert.deepEqual([...called.matchAll(/`([a-z_]+)`/g)].map(([, method]) => method), Object.keys(RESOLVER_METHODS));
  assert.deepEqual([...new Set(Object.values(RESOLVER_METHODS))].sort(), [...RESOLVER_TOKEN_FACTS].sort());

  // The methods it says are refused.
  const [, refused] = /while ([^.]*?) are refused/.exec(section);
  assert.deepEqual([...refused.matchAll(/`([a-z_]+)`/g)].map(([, method]) => method), [...METHODS_REFUSED_TO_A_RESOLVER]);
});
