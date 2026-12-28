#!/usr/bin/env node
// A throwaway Fiber node whose RPC asks for a Biscuit token, as a production
// node's does ("Fiber RPC Access" in docs/deployment.md), and a way to sign
// tokens for it. The live checks use it to show that the token the guide gives
// a resolver is enough for everything the resolver calls, and for nothing else.
//
//   node scripts/guarded-fiber-node.js install    the Biscuit CLI, once
//   node scripts/guarded-fiber-node.js start      a node, until Ctrl-C
//
// The node is new each time: a fresh CKB key with no funds, no channels, and a
// fresh Biscuit key pair. It listens on two free loopback ports and runs from
// a temporary directory, which is removed when it stops.
//
// It needs:
//   - a Fiber release, as scripts/local-fiber.js installs it. Another one can
//     be named with FIBER_GUARDED_FNN_DIR: a directory that holds `fnn` and
//     `config/testnet/config.yml`.
//   - the official Biscuit CLI, which makes the key pair and signs the tokens,
//     exactly as the deployment guide tells an operator to. `install` downloads
//     the x86_64 Linux build pinned below and checks its SHA-256, as
//     local-fiber.js does for fnn. Elsewhere, install biscuit-cli yourself and
//     name the program with FIBER_GUARDED_BISCUIT.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FiberRpcClient } from "../packages/sdk/src/index.js";
import { DEFAULT_VERSION, download, home, localNodeConfig, releaseDirectory } from "./local-fiber.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);

// The official x86_64 Linux build of the Biscuit CLI, pinned by the SHA-256
// GitHub publishes for the asset. 0.6.0 is built on biscuit-auth 6.0.0, the
// library Fiber 0.10.1 checks tokens with.
const BISCUIT_VERSION = "0.6.0";
const BISCUIT_SHA256 = "4d78916fe0b9feb63aba5fa913111bc428569c3dc71759023f1eb92cd1555859";

// What the deployment guide gives a resolver: enough for the five methods it
// calls on the merchant's node (node_info, new_invoice, get_invoice,
// list_peers and list_channels). A test holds this list to the guide's.
export const RESOLVER_TOKEN_FACTS = Object.freeze([
  'read("node")',
  'read("invoices")',
  'write("invoices")',
  'read("peers")',
  'read("channels")'
]);

// The fact each of those five methods needs. A token without one of the facts
// is refused that method and no other, so the guide's token is also the
// least that works.
export const RESOLVER_METHODS = Object.freeze({
  node_info: 'read("node")',
  new_invoice: 'write("invoices")',
  get_invoice: 'read("invoices")',
  list_peers: 'read("peers")',
  list_channels: 'read("channels")'
});

// Methods a resolver has no business calling, which a node must refuse the
// holder of that token: paying, reading payments, opening and closing
// channels, connecting peers and reading the network graph.
export const METHODS_REFUSED_TO_A_RESOLVER = Object.freeze([
  "send_payment",
  "get_payment",
  "open_channel",
  "shutdown_channel",
  "connect_peer",
  "graph_nodes"
]);

// The JSON-RPC error of a node that refuses a caller's token, or its lack of
// one (Fiber 0.10.1).
export const UNAUTHORIZED_RPC_CODE = -32999;

if (resolve(process.argv[1] ?? "") === scriptPath) {
  const [command] = process.argv.slice(2);
  try {
    if (command === "install") console.log(`Biscuit CLI ${BISCUIT_VERSION} (sha256 verified): ${await installBiscuit()}`);
    else if (command === "start") await runUntilInterrupted();
    else {
      console.log(
        [
          "Usage: node scripts/guarded-fiber-node.js <command>",
          `  install   download the Biscuit CLI ${BISCUIT_VERSION} and check its SHA-256`,
          "  start     run a throwaway Fiber node whose RPC asks for a token, until Ctrl-C"
        ].join("\n")
      );
      if (command && command !== "help") process.exitCode = 1;
    }
  } catch (error) {
    console.error(`guarded-fiber-node: ${error.message}`);
    process.exitCode = 1;
  }
}

// The Biscuit CLI to use: the one named by FIBER_GUARDED_BISCUIT, otherwise
// the pinned one if `install` has put it there. Undefined when there is none.
export function biscuitProgram() {
  if (process.env.FIBER_GUARDED_BISCUIT) return process.env.FIBER_GUARDED_BISCUIT;
  const pinned = join(biscuitDirectory(), "biscuit");
  return existsSync(pinned) ? pinned : undefined;
}

// A directory holding `fnn` and its testnet configuration: the one named by
// FIBER_GUARDED_FNN_DIR, otherwise the release local-fiber.js installed.
// Undefined when it is not there.
export function fnnDirectory(version = DEFAULT_VERSION) {
  const directory = process.env.FIBER_GUARDED_FNN_DIR ?? releaseDirectory(version);
  return existsSync(join(directory, "fnn")) && existsSync(join(directory, "config/testnet/config.yml")) ? directory : undefined;
}

// `fetchArchive(url, destination)` is local-fiber.js's download unless a test
// gives another.
export async function installBiscuit({ fetchArchive = download } = {}) {
  const directory = biscuitDirectory();
  const program = join(directory, "biscuit");
  if (existsSync(program)) return program;
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("only the x86_64 Linux build is pinned here; install biscuit-cli yourself and set FIBER_GUARDED_BISCUIT to the program");
  }

  const asset = `biscuit-${BISCUIT_VERSION}-x86_64-unknown-linux-musl.tar.gz`;
  const url = `https://github.com/eclipse-biscuit/biscuit-cli/releases/download/${BISCUIT_VERSION}/${asset}`;
  console.log(`Downloading ${url}`);
  await mkdir(directory, { recursive: true });
  const archivePath = join(directory, asset);
  await fetchArchive(url, archivePath);
  const actual = createHash("sha256").update(await readFile(archivePath)).digest("hex");
  if (actual !== BISCUIT_SHA256) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`checksum mismatch for ${asset}: expected ${BISCUIT_SHA256}, got ${actual}`);
  }
  // The archive holds one directory, named after the asset.
  await execFileAsync("tar", ["-xzf", archivePath, "-C", directory, "--strip-components=1"]);
  await rm(archivePath);
  return program;
}

// Starts the node and waits until its RPC answers. Returns:
//   rpcUrl                 where the RPC listens
//   info                   its node_info
//   biscuitPublicKey       the key its RPC checks tokens against
//   mint(facts)            a token signed with that key's private half
//   mintWithAnotherKey(f)  a well-formed token the node must refuse
//   stop()                 stops the node and removes everything it wrote
// The node's directory is made under `parentDirectory`, the system's temporary
// directory unless another is given.
export async function startGuardedNode({
  fnn = fnnDirectory(),
  biscuit = biscuitProgram(),
  timeoutMs = 60000,
  parentDirectory = tmpdir()
} = {}) {
  if (!fnn) throw new Error("no Fiber release to start: run `npm run fiber:local -- install`, or set FIBER_GUARDED_FNN_DIR");
  if (!biscuit) throw new Error("the Biscuit CLI is not installed: run `npm run fiber:guarded -- install`, or set FIBER_GUARDED_BISCUIT");

  const directory = await mkdtemp(join(parentDirectory, "fiber-guarded-"));
  let child;
  const killWithParent = () => child?.kill("SIGKILL");
  const stop = async () => {
    process.off("exit", killWithParent);
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.kill("SIGTERM");
      // Fiber closes its store on SIGTERM. One that does not is not waited for.
      const impatient = setTimeout(() => child.kill("SIGKILL"), 15000);
      await exited;
      clearTimeout(impatient);
    }
    await rm(directory, { recursive: true, force: true });
  };

  try {
    const rootKey = await createBiscuitKey(biscuit, join(directory, "biscuit-root.key"));
    const [rpcPort, p2pPort] = await freePorts(2);
    const template = await readFile(join(fnn, "config/testnet/config.yml"), "utf8");
    await writeFile(join(directory, "config.yml"), localNodeConfig(template, { rpcPort, p2pPort, biscuitPublicKey: rootKey.publicKey }));
    // The node's CKB key: fresh, and never funded.
    await mkdir(join(directory, "ckb"), { mode: 0o700 });
    await writeFile(join(directory, "ckb/key"), `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });

    const log = openSync(join(directory, "fnn.log"), "a");
    child = spawn(join(fnn, "fnn"), ["-c", "config.yml", "-d", "."], {
      cwd: directory,
      env: {
        ...process.env,
        FIBER_SECRET_KEY_PASSWORD: randomBytes(24).toString("base64url"),
        RUST_LOG: process.env.RUST_LOG ?? "info"
      },
      stdio: ["ignore", log, log]
    });
    closeSync(log);
    // If this process ends without stop(), the node does not outlive it.
    process.once("exit", killWithParent);

    const mint = (facts, { key = rootKey.file } = {}) => mintToken(biscuit, directory, key, facts);
    const rpcUrl = `http://127.0.0.1:${rpcPort}`;
    const info = await waitUntilAnswering(child, rpcUrl, await mint(['read("node")']), timeoutMs, directory);
    let otherKey;
    return {
      rpcUrl,
      info,
      biscuitPublicKey: rootKey.publicKey,
      mint,
      mintWithAnotherKey: async (facts) => {
        otherKey ??= await createBiscuitKey(biscuit, join(directory, "biscuit-other.key"));
        return mint(facts, { key: otherKey.file });
      },
      stop
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// Calls each method with the token and says how the node answered: for each,
// { refused, code }. A node checks the token before it reads the parameters,
// so these empty requests are refused as such, and one that got past the
// token would still fail for lack of parameters, never be carried out.
export async function refusalsOf(rpcUrl, token, methods = METHODS_REFUSED_TO_A_RESOLVER) {
  const rpc = new FiberRpcClient({ url: rpcUrl, token });
  const answers = {};
  for (const method of methods) {
    try {
      await rpc.call(method, [{}]);
      answers[method] = { refused: false };
    } catch (error) {
      answers[method] = { refused: error.code === UNAUTHORIZED_RPC_CODE, code: error.code };
    }
  }
  return answers;
}

// Asks a node started here what the guide's token may do, what it may not,
// and what becomes of it with one fact fewer or signed by a stranger. Returns
// what the node answered and, in `problems`, every way in which that differs
// from what the guide says: none when the node behaves as described.
export async function resolverTokenScope(node) {
  const methods = Object.keys(RESOLVER_METHODS);
  const refusedOf = (answers) => Object.keys(answers).filter((method) => answers[method].refused);
  const problems = [];

  const token = await node.mint(RESOLVER_TOKEN_FACTS);
  const own = refusedOf(await refusalsOf(node.rpcUrl, token, methods));
  if (own.length > 0) problems.push(`the token is refused ${own.join(", ")}`);
  const others = await refusalsOf(node.rpcUrl, token);
  const letThrough = Object.keys(others).filter((method) => !others[method].refused);
  if (letThrough.length > 0) problems.push(`the token is not refused ${letThrough.join(", ")}`);

  // The token is also the least that works: without any one of its facts, the
  // method that needs that fact is refused, and only that one.
  const refusedWithoutEachFact = {};
  for (const fact of RESOLVER_TOKEN_FACTS) {
    const lesser = await node.mint(RESOLVER_TOKEN_FACTS.filter((other) => other !== fact));
    const refused = refusedOf(await refusalsOf(node.rpcUrl, lesser, methods));
    const needing = methods.filter((method) => RESOLVER_METHODS[method] === fact);
    refusedWithoutEachFact[fact] = refused;
    if (refused.join() !== needing.join()) {
      problems.push(`without ${fact} the node refuses ${refused.join(", ") || "nothing"}, where ${needing.join(", ")} was expected`);
    }
  }

  // No token, and one that is well formed but signed with another key.
  const refusedWithoutAValidToken = {};
  for (const [name, strangerToken] of [
    ["no_token", undefined],
    ["signed_with_another_key", await node.mintWithAnotherKey(RESOLVER_TOKEN_FACTS)]
  ]) {
    const refused = refusedOf(await refusalsOf(node.rpcUrl, strangerToken, methods));
    refusedWithoutAValidToken[name] = refused;
    if (refused.length !== methods.length) {
      problems.push(`${name}: ${methods.filter((method) => !refused.includes(method)).join(", ")} is not refused`);
    }
  }

  return {
    token,
    refused_to_the_token: Object.fromEntries(Object.entries(others).map(([method, answer]) => [method, answer.code ?? null])),
    refused_without_each_fact: refusedWithoutEachFact,
    refused_without_a_valid_token: refusedWithoutAValidToken,
    problems
  };
}

async function runUntilInterrupted() {
  const node = await startGuardedNode();
  console.log(
    JSON.stringify(
      {
        rpc_url: node.rpcUrl,
        fiber_version: node.info.version,
        node_pubkey: node.info.pubkey,
        biscuit_public_key: node.biscuitPublicKey,
        // For a resolver: FIBER_RPC_URL and FIBER_RPC_TOKEN.
        resolver_token: await node.mint(RESOLVER_TOKEN_FACTS),
        resolver_token_allows: RESOLVER_TOKEN_FACTS
      },
      null,
      2
    )
  );
  console.error("The node runs until this is interrupted (Ctrl-C). It has no funds and is removed afterwards.");
  await new Promise((resolveSignal) => {
    process.once("SIGINT", resolveSignal);
    process.once("SIGTERM", resolveSignal);
  });
  await node.stop();
}

async function createBiscuitKey(biscuit, file) {
  const { stdout: privateKey } = await execFileAsync(biscuit, ["keypair", "--only-private-key"]);
  await writeFile(file, privateKey, { mode: 0o600 });
  const { stdout: publicKey } = await execFileAsync(biscuit, ["keypair", "--from-file", file, "--only-public-key"]);
  return { file, publicKey: publicKey.trim() };
}

// The authority block is the facts alone, as in the guide: no expiry, no
// checks. The file is gone as soon as the token is signed.
async function mintToken(biscuit, directory, keyFile, facts) {
  const block = join(directory, `block-${randomBytes(6).toString("hex")}.bc`);
  await writeFile(block, facts.map((fact) => `${fact};\n`).join(""), { mode: 0o600 });
  try {
    const { stdout } = await execFileAsync(biscuit, ["generate", "--private-key-file", keyFile, block]);
    return stdout.trim();
  } finally {
    await rm(block, { force: true });
  }
}

async function waitUntilAnswering(child, rpcUrl, token, timeoutMs, directory) {
  const rpc = new FiberRpcClient({ url: rpcUrl, token, timeoutMs: 3000 });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`the Fiber node stopped while starting:\n${await logTail(directory)}`);
    }
    try {
      return await rpc.call("node_info", []);
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`the Fiber node did not answer within ${timeoutMs} ms (${error.message}):\n${await logTail(directory)}`);
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
    }
  }
}

async function logTail(directory) {
  try {
    // Without the colour codes fnn writes.
    const log = (await readFile(join(directory, "fnn.log"), "utf8")).replace(/\u001b\[[0-9;]*m/g, "");
    return log.trim().split("\n").slice(-15).join("\n");
  } catch {
    return "(no log)";
  }
}

// Ports nothing listens on, held open together so that they differ.
async function freePorts(count) {
  const servers = await Promise.all(
    Array.from({ length: count }, () =>
      new Promise((resolveListen, rejectListen) => {
        const server = createServer();
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => resolveListen(server));
      })
    )
  );
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolveClose) => server.close(resolveClose))));
  return ports;
}

function biscuitDirectory() {
  return join(home, "releases", `biscuit-${BISCUIT_VERSION}`);
}
