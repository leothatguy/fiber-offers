#!/usr/bin/env node
// Runs real Fiber nodes (fnn) on this machine for development and live tests,
// without Docker. It downloads an official release, checks its SHA-256, and
// manages a merchant node and a payer node on the CKB testnet.
//
//   node scripts/local-fiber.js install [--version v0.10.1]
//   node scripts/local-fiber.js init    [--version v0.10.1]
//   node scripts/local-fiber.js add NAME --rpc-port N --p2p-port N [--version V]
//   node scripts/local-fiber.js start   [NAME...]
//   node scripts/local-fiber.js stop    [NAME...]
//   node scripts/local-fiber.js status
//   node scripts/local-fiber.js fund    [NAME...] [--min-ckb 2000] [--amount 10000]
//   node scripts/local-fiber.js mint-udt [--name TESTUDT] [--amount 100000000000]
//   node scripts/local-fiber.js channel [--amount 100000000000] [--udt RUSD]
//   node scripts/local-fiber.js setup   [--version v0.10.1] [--amount 100000000000]
//
// Everything lives under .fiber-offers/local-fiber (override with
// FIBER_LOCAL_HOME), which git ignores. The nodes are test nodes: their keys
// and key passwords are generated here and stored unencrypted beside them.
// Never fund them with mainnet assets.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { ckbHash, ckbScriptHash, serializeCkbScript } from "../packages/protocol/src/ckb-script.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");
export const home = resolve(process.env.FIBER_LOCAL_HOME ?? join(repoRoot, ".fiber-offers/local-fiber"));
const TESTNET_CHAIN_HASH = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const DEFAULT_CKB_TESTNET_RPC_URL = "https://testnet.ckbapp.dev/";
const DEFAULT_FAUCET_URL = "https://faucet-api.nervos.org/claim_events";
const SHANNONS_PER_CKB = 100_000_000n;
const CKB_HASH_PERSONALIZATION = new TextEncoder().encode("ckb-default-hash");
const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";
const SECP256K1_DEP_GROUP_TX_HASH = "0xf8de3bb47d055cdf460d93a2a6e1b05f7432f9777c8c474abf4eec1d4aee5d37";
const XUDT_CODE_HASH = "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb";
const XUDT_TYPE_ID_SCRIPT = {
  code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
  hash_type: "type",
  args: "0x44ec8b96663e06cc94c8c468a4d46d7d9af69eaf418f6390c9f11bb763dda0ae"
};
const DEFAULT_XUDT_CODE_OUT_POINT = {
  tx_hash: "0xbf6fb538763efec2a70a6a3dcb7242787087e1030c4e7d86585bc63a9d337f5f",
  index: "0x0"
};
const DEFAULT_UDT_NAME = "TESTUDT";
const DEFAULT_UDT_MINT_AMOUNT = "100000000000";
const DEFAULT_UDT_AUTO_ACCEPT = "1000000000";
const UDT_CELL_CAPACITY = 200n * SHANNONS_PER_CKB;
const MIN_CHANGE_CAPACITY = 61n * SHANNONS_PER_CKB;
const TX_FEE_SHANNONS = 100_000n;

// Official x86_64 Linux builds, pinned by the SHA-256 GitHub publishes for each
// asset. A download that does not match is discarded.
export const DEFAULT_VERSION = "v0.10.1";
const RELEASES = {
  "v0.10.1": "a60206ba5f7056ba939cb889c9468f9892f9279c4e735ff3cdd555a692586bd7",
  "v0.9.1": "6425bc90ce971a5b8f10bd93667227cc932ee2e50a70f584e2c07590ce446d0d"
};
const DEFAULT_NODES = [
  { name: "merchant", rpcPort: 8227, p2pPort: 8228 },
  { name: "payer", rpcPort: 8229, p2pPort: 8230 }
];

if (resolve(process.argv[1] ?? "") === scriptPath) {
  const { values: flags, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      version: { type: "string" },
      "rpc-port": { type: "string" },
      "p2p-port": { type: "string" },
      "min-ckb": { type: "string" },
      name: { type: "string" },
      amount: { type: "string" },
      udt: { type: "string" },
      "timeout-ms": { type: "string" },
      help: { type: "boolean", short: "h", default: false }
    }
  });
  const [command, ...names] = positionals;

  try {
    if (!command || flags.help) usage();
    else if (command === "install") await install(flags.version ?? DEFAULT_VERSION);
    else if (command === "init") await init(flags.version ?? DEFAULT_VERSION);
    else if (command === "add") await add(names[0], flags);
    else if (command === "start") await start(names);
    else if (command === "stop") await stop(names);
    else if (command === "status") await status();
    else if (command === "fund") await fund(names, flags);
    else if (command === "mint-udt") await mintUdt(flags);
    else if (command === "channel") await openDirectChannel(flags);
    else if (command === "setup") await setup(flags);
    else throw new Error(`unknown command: ${command}`);
  } catch (error) {
    console.error(`local-fiber: ${error.message}`);
    process.exitCode = 1;
  }
}

function usage() {
  console.log(
    [
      "Usage: node scripts/local-fiber.js <command>",
      "  install [--version V]                  download and verify a Fiber release",
      "  init    [--version V]                  install, then create the merchant and payer nodes",
      "  add NAME --rpc-port N --p2p-port N     create another node",
      "  start   [NAME...]                      start nodes (all when none are named)",
      "  stop    [NAME...]                      stop nodes",
      "  status                                 show each node's identity, peers and funding address",
      "  fund    [NAME...] [--min-ckb N]        top up testnet CKB via the Nervos faucet when below minimum",
      "  mint-udt [--name N] [--amount N]       mint a testnet xUDT to payer and whitelist it on both nodes",
      "  channel [--amount N] [--udt NAME|JSON] connect payer to merchant, open channel and wait until ready",
      "  setup   [--version V] [--amount N]     init, start, fund both nodes, and open the direct CKB channel",
      `Releases: ${Object.keys(RELEASES).join(", ")} (default ${DEFAULT_VERSION}). Home: ${home}`
    ].join("\n")
  );
}

async function install(version) {
  const expected = RELEASES[version];
  if (!expected) throw new Error(`no pinned checksum for ${version}; known: ${Object.keys(RELEASES).join(", ")}`);
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("only x86_64 Linux builds are pinned here; install fnn yourself and point FIBER_RPC_URL at it");
  }
  const directory = releaseDirectory(version);
  if (existsSync(join(directory, "fnn"))) return directory;

  const asset = `fnn_${version}-x86_64-linux-portable.tar.gz`;
  const url = `https://github.com/nervosnetwork/fiber/releases/download/${version}/${asset}`;
  console.log(`Downloading ${url}`);
  await mkdir(directory, { recursive: true });
  const archivePath = join(directory, asset);
  await download(url, archivePath);
  const actual = createHash("sha256").update(await readFile(archivePath)).digest("hex");
  if (actual !== expected) {
    await rm(archivePath, { force: true });
    throw new Error(`checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);
  }

  await execFileAsync("tar", ["-xzf", archivePath, "-C", directory]);
  await rm(archivePath);
  console.log(`Installed Fiber ${version} (sha256 verified) in ${directory}`);
  return directory;
}

// curl when it is available (much faster than Node's fetch on some links),
// otherwise fetch. The caller verifies the checksum either way.
export async function download(url, destination) {
  try {
    await execFileAsync("curl", [
      "--fail", "--location", "--silent", "--show-error",
      "--retry", "2", "--connect-timeout", "20", "--max-time", "900",
      "--output", destination, url
    ]);
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`download failed: ${error.stderr?.trim() || error.message}`);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(900000) });
  if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`);
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

async function init(version) {
  await install(version);
  for (const node of DEFAULT_NODES) await createNode({ ...node, version });
  console.log("Nodes ready. Start them with: npm run fiber:local -- start");
}

async function add(name, options) {
  if (!name || !/^[a-z0-9][a-z0-9.-]*$/.test(name)) throw new Error("add needs a lowercase node NAME");
  const rpcPort = port(options["rpc-port"], "--rpc-port");
  const p2pPort = port(options["p2p-port"], "--p2p-port");
  const version = options.version ?? DEFAULT_VERSION;
  await install(version);
  await createNode({ name, rpcPort, p2pPort, version });
}

async function createNode({ name, rpcPort, p2pPort, version }) {
  const directory = nodeDirectory(name);
  if (existsSync(join(directory, "node.json"))) {
    console.log(`${name}: already exists, left unchanged`);
    return;
  }
  const template = await readFile(join(releaseDirectory(version), "config/testnet/config.yml"), "utf8");
  const config = localNodeConfig(template, { rpcPort, p2pPort });

  await mkdir(join(directory, "ckb"), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "config.yml"), config);
  // The node's CKB key: a fresh secp256k1 private key. fnn encrypts this file
  // with the password on first start.
  await writeFile(join(directory, "ckb/key"), `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  await writeFile(join(directory, ".password"), `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  await writeFile(join(directory, "node.json"), `${JSON.stringify({ name, version, rpcPort, p2pPort }, null, 2)}\n`);
  await chmod(directory, 0o700);
  console.log(`${name}: created (Fiber ${version}, RPC 127.0.0.1:${rpcPort}, P2P 127.0.0.1:${p2pPort})`);
}

// A release's testnet configuration, for a node on this machine. Loopback
// only: the node dials out to the testnet but accepts no inbound connections
// and does not announce an address. With `biscuitPublicKey`
// ("ed25519/<64 hex>") its RPC asks every caller for a Biscuit token signed by
// that key, as a production node's does.
export function localNodeConfig(template, { rpcPort, p2pPort, biscuitPublicKey }) {
  const config = replaceOnce(
    replaceOnce(
      replaceOnce(template, /listening_addr: "\/ip4\/0\.0\.0\.0\/tcp\/\d+"/, `listening_addr: "/ip4/127.0.0.1/tcp/${p2pPort}"`),
      /listening_addr: "127\.0\.0\.1:\d+"/,
      `listening_addr: "127.0.0.1:${rpcPort}"`
    ),
    /announce_listening_addr: true/,
    "announce_listening_addr: false"
  );
  if (biscuitPublicKey === undefined) return config;
  if (!/^ed25519\/[0-9a-f]{64}$/.test(biscuitPublicKey)) {
    throw new Error("biscuitPublicKey must be ed25519/ followed by 64 hex characters");
  }
  // Beside the RPC's own listening address, in the same section.
  return replaceOnce(
    config,
    new RegExp(`^([ \\t]+)listening_addr: "127\\.0\\.0\\.1:${rpcPort}"$`, "m"),
    `$1listening_addr: "127.0.0.1:${rpcPort}"\n$1biscuit_public_key: "${biscuitPublicKey}"`
  );
}

async function start(selected) {
  for (const node of await selectNodes(selected)) {
    if (await runningPid(node)) {
      console.log(`${node.name}: already running`);
      continue;
    }
    const directory = nodeDirectory(node.name);
    const binary = join(releaseDirectory(node.version), "fnn");
    if (!existsSync(binary)) await install(node.version);
    const password = (await readFile(join(directory, ".password"), "utf8")).trim();
    const log = openSync(join(directory, "fnn.log"), "a");
    const child = spawn(binary, ["-c", "config.yml", "-d", "."], {
      cwd: directory,
      env: { ...process.env, FIBER_SECRET_KEY_PASSWORD: password, RUST_LOG: process.env.RUST_LOG ?? "info" },
      detached: true,
      stdio: ["ignore", log, log]
    });
    closeSync(log);
    child.unref();
    await writeFile(join(directory, "fnn.pid"), `${child.pid}\n`);

    const info = await waitForRpc(node, 45000);
    if (info) console.log(`${node.name}: running (pid ${child.pid}), pubkey ${info.pubkey}`);
    else console.log(`${node.name}: started (pid ${child.pid}) but RPC is not answering yet; see ${join(directory, "fnn.log")}`);
  }
}

async function stop(selected) {
  for (const node of await selectNodes(selected)) {
    const pid = await runningPid(node);
    if (!pid) {
      console.log(`${node.name}: not running`);
      continue;
    }
    process.kill(pid, "SIGTERM");
    for (let waited = 0; waited < 15000 && isAlive(pid); waited += 250) await sleep(250);
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
    await rm(join(nodeDirectory(node.name), "fnn.pid"), { force: true });
    console.log(`${node.name}: stopped`);
  }
}

async function status() {
  const report = [];
  for (const node of await selectNodes([])) {
    const pid = await runningPid(node);
    const info = pid ? await rpc(node, "node_info").catch(() => undefined) : undefined;
    const peerAddress = info ? await nodePeerAddress(node, info) : undefined;
    report.push({
      name: node.name,
      version: node.version,
      running: Boolean(pid),
      rpc_url: `http://127.0.0.1:${node.rpcPort}`,
      ...(info
        ? {
            node_version: info.version,
            pubkey: info.pubkey,
            chain_hash: info.chain_hash,
            peers: Number(info.peers_count),
            channels: Number(info.channel_count),
            ...(peerAddress ? { peer_address: peerAddress } : {}),
            // Send testnet CKB here to fund channels.
            funding_address: ckbAddress(info.default_funding_lock_script, "ckt")
          }
        : {})
    });
  }
  console.log(JSON.stringify(report, null, 2));
}

async function fund(selected, options = {}) {
  const minCkb = positiveInteger(options["min-ckb"] ?? "2000", "--min-ckb");
  const claimAmount = String(positiveInteger(options.amount ?? "10000", "--amount"));
  const timeoutMs = positiveInteger(options["timeout-ms"] ?? "90000", "--timeout-ms");
  const ckbRpcUrl = process.env.CKB_TESTNET_RPC_URL ?? DEFAULT_CKB_TESTNET_RPC_URL;
  const faucetUrl = process.env.FIBER_TESTNET_FAUCET_URL ?? DEFAULT_FAUCET_URL;
  const results = [];

  for (const node of await selectNodes(selected)) {
    const pid = await runningPid(node);
    if (!pid) throw new Error(`${node.name}: not running; start it first with: npm run fiber:local -- start`);
    const info = await rpc(node, "node_info");
    results.push(
      await ensureNodeFunded({
        name: node.name,
        info,
        minCkb,
        claimAmount,
        timeoutMs,
        ckbRpcUrl,
        faucetUrl
      })
    );
  }
  console.log(JSON.stringify(results, null, 2));
}

async function mintUdt(options = {}) {
  const name = (options.name ?? DEFAULT_UDT_NAME).trim();
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(name)) {
    throw new Error("--name must be 1-24 letters, digits, underscores or hyphens");
  }
  const targetAmount = positiveBigInt(options.amount ?? DEFAULT_UDT_MINT_AMOUNT, "--amount");
  const timeoutMs = positiveInteger(options["timeout-ms"] ?? "120000", "--timeout-ms");
  const ckbRpcUrl = process.env.CKB_TESTNET_RPC_URL ?? DEFAULT_CKB_TESTNET_RPC_URL;
  const faucetUrl = process.env.FIBER_TESTNET_FAUCET_URL ?? DEFAULT_FAUCET_URL;

  const nodes = await selectNodes(["merchant", "payer"]);
  const [merchant, payer] = nodes;
  for (const node of nodes) {
    if (!(await runningPid(node))) {
      throw new Error(`${node.name}: not running; start nodes first with: npm run fiber:local -- start`);
    }
  }
  const payerInfo = await rpc(payer, "node_info");
  if (payerInfo?.chain_hash && payerInfo.chain_hash.toLowerCase() !== TESTNET_CHAIN_HASH) {
    throw new Error(`mint-udt refuses non-testnet chain ${payerInfo.chain_hash}`);
  }
  const payerLock = payerInfo?.default_funding_lock_script;
  if (!payerLock) throw new Error("payer node_info did not include default_funding_lock_script");

  const issuer = await loadOrCreateUdtIssuer();
  const udtScript = issuer.udt_script;
  let balance = await queryUdtBalance(ckbRpcUrl, payerLock, udtScript);
  let minted = false;
  let txHash;

  if (balance < targetAmount) {
    const mintAmount = targetAmount - balance;
    await ensureNodeFunded({
      name: "udt-issuer",
      info: { chain_hash: TESTNET_CHAIN_HASH, default_funding_lock_script: issuer.lock_script },
      minCkb: 400,
      claimAmount: "10000",
      timeoutMs,
      ckbRpcUrl,
      faucetUrl
    });

    const inputs = await collectPureCkbCells(ckbRpcUrl, issuer.lock_script, UDT_CELL_CAPACITY + MIN_CHANGE_CAPACITY + TX_FEE_SHANNONS);
    const totalInput = inputs.reduce((sum, cell) => sum + BigInt(cell.output.capacity), 0n);
    const xudtCodeOutPoint = await resolveXudtCodeOutPoint(ckbRpcUrl);
    const change = totalInput - UDT_CELL_CAPACITY - TX_FEE_SHANNONS;
    const outputs = [
      { capacity: hexQuantity(change >= MIN_CHANGE_CAPACITY ? UDT_CELL_CAPACITY : totalInput - TX_FEE_SHANNONS), lock: payerLock, type: udtScript }
    ];
    const outputsData = [encodeU128Le(mintAmount)];
    if (change >= MIN_CHANGE_CAPACITY) {
      outputs.push({ capacity: hexQuantity(change), lock: issuer.lock_script, type: null });
      outputsData.push("0x");
    }

    const rawTx = {
      version: "0x0",
      cell_deps: [
        { out_point: { tx_hash: SECP256K1_DEP_GROUP_TX_HASH, index: "0x0" }, dep_type: "dep_group" },
        { out_point: xudtCodeOutPoint, dep_type: "code" }
      ],
      header_deps: [],
      inputs: inputs.map((cell) => ({ previous_output: cell.out_point, since: "0x0" })),
      outputs,
      outputs_data: outputsData
    };
    const rawTxHash = `0x${bytesToHex(ckbHash(serializeRawTransaction(rawTx)))}`;
    const extraWitnesses = inputs.slice(1).map(() => new Uint8Array(0));
    const signedWitness = signSecp256k1Witness(rawTxHash, hexToBytes(issuer.private_key_hex), extraWitnesses);
    const signedTx = { ...rawTx, witnesses: [signedWitness, ...inputs.slice(1).map(() => "0x")] };

    txHash = await ckbRpc(ckbRpcUrl, "send_transaction", [signedTx, "passthrough"]);
    await waitForTransactionCommitted(ckbRpcUrl, txHash, timeoutMs);
    balance = await queryUdtBalance(ckbRpcUrl, payerLock, udtScript);
    minted = true;
  }

  let configUpdated = false;
  for (const node of [merchant, payer]) {
    const configPath = join(nodeDirectory(node.name), "config.yml");
    const before = await readFile(configPath, "utf8");
    const after = upsertUdtWhitelistYaml(before, {
      name,
      script: udtScript,
      autoAcceptAmount: DEFAULT_UDT_AUTO_ACCEPT
    });
    if (after !== before) {
      await writeFile(configPath, after);
      configUpdated = true;
    }
  }
  if (configUpdated) {
    await stop(["merchant", "payer"]);
    await start(["merchant", "payer"]);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        name,
        type_script_hash: issuer.udt_type_script_hash,
        script: udtScript,
        minted,
        ...(txHash ? { tx_hash: txHash } : {}),
        payer_udt_balance: balance.toString(),
        config_updated: configUpdated
      },
      null,
      2
    )
  );
}

async function loadOrCreateUdtIssuer() {
  const issuerPath = join(home, "udt-issuer.json");
  if (existsSync(issuerPath)) {
    const existing = JSON.parse(await readFile(issuerPath, "utf8"));
    const udtScript = { code_hash: XUDT_CODE_HASH, hash_type: "type", args: ckbScriptHash(existing.lock_script) };
    const expectedHash = ckbScriptHash(udtScript);
    if (existing.udt_script?.code_hash !== XUDT_CODE_HASH || existing.udt_type_script_hash !== expectedHash) {
      const updated = { ...existing, udt_script: udtScript, udt_type_script_hash: expectedHash };
      await writeFile(issuerPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
      await chmod(issuerPath, 0o600);
      return updated;
    }
    return existing;
  }
  const privateKey = randomBytes(32);
  const publicKey = secp256k1.getPublicKey(privateKey, true);
  const lockArgs = `0x${bytesToHex(blake2b(publicKey, { dkLen: 32, personalization: CKB_HASH_PERSONALIZATION }).subarray(0, 20))}`;
  const lockScript = { code_hash: SECP256K1_CODE_HASH, hash_type: "type", args: lockArgs };
  const udtScript = { code_hash: XUDT_CODE_HASH, hash_type: "type", args: ckbScriptHash(lockScript) };
  const issuer = {
    private_key_hex: privateKey.toString("hex"),
    lock_script: lockScript,
    udt_script: udtScript,
    udt_type_script_hash: ckbScriptHash(udtScript)
  };
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(issuerPath, `${JSON.stringify(issuer, null, 2)}\n`, { mode: 0o600 });
  await chmod(issuerPath, 0o600);
  return issuer;
}

async function resolveXudtCodeOutPoint(ckbRpcUrl) {
  try {
    const result = await ckbRpc(ckbRpcUrl, "get_cells", [
      { script: XUDT_TYPE_ID_SCRIPT, script_type: "type" },
      "asc",
      "0x5"
    ]);
    const live = result?.objects?.[0]?.out_point;
    if (live?.tx_hash) return live;
  } catch {
    // Fall back to the verified testnet xUDT code cell out_point.
  }
  return DEFAULT_XUDT_CODE_OUT_POINT;
}

async function queryUdtBalance(ckbRpcUrl, lockScript, typeScript) {
  let cursor;
  let total = 0n;
  do {
    const params = [
      { script: lockScript, script_type: "lock", filter: { script: typeScript } },
      "asc",
      "0x64",
      ...(cursor ? [cursor] : [])
    ];
    const result = await ckbRpc(ckbRpcUrl, "get_cells", params);
    for (const cell of result?.objects ?? []) {
      if (typeof cell.output_data === "string" && cell.output_data.length >= 34) {
        total += decodeU128Le(cell.output_data);
      }
    }
    cursor = result?.last_cursor && result.objects?.length > 0 ? result.last_cursor : undefined;
  } while (cursor);
  return total;
}

async function collectPureCkbCells(ckbRpcUrl, lockScript, neededShannons) {
  const collected = [];
  let total = 0n;
  let cursor;
  do {
    const params = [
      { script: lockScript, script_type: "lock" },
      "asc",
      "0x64",
      ...(cursor ? [cursor] : [])
    ];
    const result = await ckbRpc(ckbRpcUrl, "get_cells", params);
    for (const cell of result?.objects ?? []) {
      if (cell.output?.type !== null || cell.output_data !== "0x") continue;
      collected.push(cell);
      total += BigInt(cell.output.capacity);
      if (total >= neededShannons) return collected;
    }
    cursor = result?.last_cursor && result.objects?.length > 0 ? result.last_cursor : undefined;
  } while (cursor);
  throw new Error(`udt-issuer has only ${formatCkb(total)} CKB in plain cells; need ${formatCkb(neededShannons)} CKB`);
}

async function waitForTransactionCommitted(ckbRpcUrl, txHash, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await ckbRpc(ckbRpcUrl, "get_transaction", [txHash]);
    const status = result?.tx_status?.status;
    if (status === "committed") return result;
    if (status === "rejected") {
      throw new Error(`xUDT mint transaction ${txHash} was rejected: ${result?.tx_status?.reason ?? "unknown reason"}`);
    }
    await sleep(2000);
  }
  throw new Error(`xUDT mint transaction ${txHash} did not commit within ${timeoutMs}ms`);
}

async function ckbRpc(ckbRpcUrl, method, params, fetchImpl = fetch) {
  const response = await fetchImpl(ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json();
  if (!response.ok || body.error) {
    throw new Error(`CKB RPC ${method} failed: ${body.error?.message ?? `HTTP ${response.status}`}`);
  }
  return body.result;
}

export function encodeU128Le(amount) {
  let value = BigInt(amount);
  if (value < 0n || value >= (1n << 128n)) throw new Error("u128 amount out of range");
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return `0x${bytesToHex(bytes)}`;
}

export function decodeU128Le(hex) {
  const bytes = hexToBytes(String(hex).replace(/^0x/, ""));
  if (bytes.length < 16) throw new Error("xUDT cell data must be at least 16 bytes");
  let value = 0n;
  for (let index = 15; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[index]);
  }
  return value;
}

export function serializeRawTransaction(tx) {
  return moleculeTable([
    u32le(Number(tx.version)),
    moleculeFixVec(tx.cell_deps.map(serializeCellDep)),
    moleculeFixVec(tx.header_deps.map((hash) => hexToBytes(hash.replace(/^0x/, "")))),
    moleculeFixVec(tx.inputs.map(serializeCellInput)),
    moleculeDynVec(tx.outputs.map(serializeCellOutput)),
    moleculeDynVec(tx.outputs_data.map((hex) => moleculeBytes(hexToBytes(hex.replace(/^0x/, "")))))
  ]);
}

export function serializeWitnessArgs({ lock, inputType, outputType } = {}) {
  const optional = (bytes) => (bytes ? moleculeBytes(bytes) : new Uint8Array(0));
  return moleculeTable([optional(lock), optional(inputType), optional(outputType)]);
}

// Noble returns [recovery, ...r(32), ...s(32)]; CKB secp256k1_blake160 expects
// [...r(32), ...s(32), recovery].
export function signSecp256k1Witness(rawTxHashHex, privateKeyBytes, extraWitnesses = []) {
  const zeroWitness = serializeWitnessArgs({ lock: new Uint8Array(65) });
  const hasher = blake2b.create({ dkLen: 32, personalization: CKB_HASH_PERSONALIZATION });
  hasher.update(hexToBytes(rawTxHashHex.replace(/^0x/, "")));
  hasher.update(u64le(zeroWitness.length));
  hasher.update(zeroWitness);
  for (const extra of extraWitnesses) {
    hasher.update(u64le(extra.length));
    hasher.update(extra);
  }
  const digest = hasher.digest();
  const rec = secp256k1.sign(digest, privateKeyBytes, { prehash: false, format: "recovered" });
  const sig65 = concatBytes([rec.subarray(1), rec.subarray(0, 1)]);
  return `0x${bytesToHex(serializeWitnessArgs({ lock: sig65 }))}`;
}

export function upsertUdtWhitelistYaml(configYaml, { name, script, autoAcceptAmount = DEFAULT_UDT_AUTO_ACCEPT }) {
  const entry = [
    `    - name: ${name}`,
    "      script:",
    `        code_hash: ${script.code_hash}`,
    `        hash_type: ${script.hash_type}`,
    `        args: ${script.args}`,
    "      cell_deps:",
    "        - type_id:",
    `            code_hash: ${XUDT_TYPE_ID_SCRIPT.code_hash}`,
    `            hash_type: ${XUDT_TYPE_ID_SCRIPT.hash_type}`,
    `            args: ${XUDT_TYPE_ID_SCRIPT.args}`,
    `      auto_accept_amount: ${autoAcceptAmount}`
  ].join("\n");

  const lines = configYaml.split(/\r?\n/);
  const listStart = lines.findIndex((line) => /^  udt_whitelist:(\s*\[\s*\])?\s*$/.test(line));
  if (listStart === -1) throw new Error("config.yml does not contain ckb.udt_whitelist");
  lines[listStart] = "  udt_whitelist:";

  let listEnd = listStart + 1;
  while (listEnd < lines.length) {
    const line = lines[listEnd];
    if (line.trim() === "" || /^\s{4,}/.test(line)) listEnd += 1;
    else break;
  }
  while (listEnd > listStart + 1 && lines[listEnd - 1].trim() === "") listEnd -= 1;

  const existingStart = lines.findIndex(
    (line, index) => index > listStart && index < listEnd && line === `    - name: ${name}`
  );
  if (existingStart !== -1) {
    let existingEnd = existingStart + 1;
    while (existingEnd < listEnd && !/^    - name: /.test(lines[existingEnd])) existingEnd += 1;
    const before = lines.slice(0, existingStart);
    const after = lines.slice(existingEnd);
    return [...before, entry, ...after].join("\n");
  }

  const before = lines.slice(0, listEnd);
  const after = lines.slice(listEnd);
  return [...before, entry, ...after].join("\n");
}

function serializeCellDep(dep) {
  const depType = { code: 0, dep_group: 1 }[dep.dep_type];
  if (depType === undefined) throw new Error(`unsupported cell_dep type: ${dep.dep_type}`);
  return concatBytes([
    hexToBytes(dep.out_point.tx_hash.replace(/^0x/, "")),
    u32le(Number(dep.out_point.index)),
    new Uint8Array([depType])
  ]);
}

function serializeCellInput(input) {
  return concatBytes([
    u64le(input.since),
    hexToBytes(input.previous_output.tx_hash.replace(/^0x/, "")),
    u32le(Number(input.previous_output.index))
  ]);
}

function serializeCellOutput(output) {
  return moleculeTable([
    u64le(output.capacity),
    serializeCkbScript(output.lock),
    output.type ? serializeCkbScript(output.type) : new Uint8Array(0)
  ]);
}

function moleculeBytes(bytes) {
  return concatBytes([u32le(bytes.length), bytes]);
}

function moleculeFixVec(items) {
  return concatBytes([u32le(items.length), ...items]);
}

function moleculeDynVec(items) {
  let offset = 4 + items.length * 4;
  const offsets = items.map((item) => {
    const encoded = u32le(offset);
    offset += item.length;
    return encoded;
  });
  return concatBytes([u32le(offset), ...offsets, ...items]);
}

function moleculeTable(fields) {
  return moleculeDynVec(fields);
}

function u32le(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64le(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function hexQuantity(value) {
  return `0x${BigInt(value).toString(16)}`;
}

function positiveBigInt(value, flag) {
  if (!/^[1-9][0-9]*$/.test(String(value))) throw new Error(`${flag} must be a positive integer`);
  return BigInt(value);
}

async function openDirectChannel(options = {}) {
  const nodes = await selectNodes(["merchant", "payer"]);
  const [merchant, payer] = nodes;
  for (const node of nodes) {
    if (!(await runningPid(node))) {
      throw new Error(`${node.name}: not running; start nodes first with: npm run fiber:local -- start`);
    }
  }
  const merchantInfo = await rpc(merchant, "node_info");
  const merchantPeerAddress = await nodePeerAddress(merchant, merchantInfo);
  if (!merchantPeerAddress) {
    throw new Error("could not determine merchant peer address from node_info or fnn.log");
  }
  const fixtureScript = join(repoRoot, "scripts/fiber-direct-channel-fixture.js");
  const env = {
    ...process.env,
    MERCHANT_FIBER_RPC_URL: `http://127.0.0.1:${merchant.rpcPort}`,
    PAYER_FIBER_RPC_URL: `http://127.0.0.1:${payer.rpcPort}`,
    FIBER_MERCHANT_PEER_ADDRESS: merchantPeerAddress,
    FIBER_FIXTURE_OPEN_DIRECT_CHANNEL: "true",
    FIBER_DIRECT_CHANNEL_WAIT_READY: "true",
    ...(options.amount ? { FIBER_DIRECT_CHANNEL_FUNDING_AMOUNT: options.amount } : {}),
    ...(options.udt ? { FIBER_DIRECT_CHANNEL_UDT: options.udt } : {}),
    ...(options["timeout-ms"] ? { FIBER_DIRECT_CHANNEL_WAIT_TIMEOUT_MS: options["timeout-ms"] } : {})
  };
  const { stdout } = await execFileAsync(process.execPath, [fixtureScript], { env });
  process.stdout.write(stdout);
}

async function setup(options = {}) {
  await init(options.version ?? DEFAULT_VERSION);
  await start([]);
  await fund([], {
    "min-ckb": options["min-ckb"] ?? "2000",
    amount: "10000",
    "timeout-ms": options["timeout-ms"] ?? "90000"
  });
  await openDirectChannel({
    amount: options.amount ?? "100000000000",
    udt: options.udt,
    "timeout-ms": options["timeout-ms"] ?? "120000"
  });
}

export async function ensureNodeFunded({
  name,
  info,
  minCkb = 2000,
  claimAmount = "10000",
  timeoutMs = 90000,
  pollIntervalMs = 2000,
  ckbRpcUrl = DEFAULT_CKB_TESTNET_RPC_URL,
  faucetUrl = DEFAULT_FAUCET_URL,
  fetchImpl = fetch,
  sleepImpl = sleep
}) {
  if (info?.chain_hash && info.chain_hash.toLowerCase() !== TESTNET_CHAIN_HASH) {
    throw new Error(`${name}: refusing faucet claim on non-testnet chain ${info.chain_hash}`);
  }
  const lockScript = info?.default_funding_lock_script;
  const address = ckbAddress(lockScript, "ckt");
  if (!address) throw new Error(`${name}: node_info did not include default_funding_lock_script`);
  const minShannons = BigInt(minCkb) * SHANNONS_PER_CKB;
  const before = await queryCkbCapacity(ckbRpcUrl, lockScript, fetchImpl);
  if (before >= minShannons) {
    return {
      name,
      status: "already_funded",
      address,
      capacity_ckb: formatCkb(before),
      min_ckb: String(minCkb)
    };
  }

  const claimResponse = await fetchImpl(faucetUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claim_event: { address_hash: address, amount: String(claimAmount) } }),
    signal: AbortSignal.timeout(15000)
  });
  const claimBody = await claimResponse.json().catch(() => ({}));
  if (!claimResponse.ok) {
    const detail = claimBody?.errors?.[0]?.detail ?? claimBody?.error ?? `HTTP ${claimResponse.status}`;
    throw new Error(`${name}: faucet claim failed (${detail})`);
  }

  const deadline = Date.now() + timeoutMs;
  let current = before;
  while (Date.now() < deadline) {
    await sleepImpl(pollIntervalMs);
    current = await queryCkbCapacity(ckbRpcUrl, lockScript, fetchImpl);
    if (current >= minShannons) {
      return {
        name,
        status: "funded",
        address,
        claim_id: claimBody?.data?.id,
        capacity_ckb: formatCkb(current),
        min_ckb: String(minCkb)
      };
    }
  }
  throw new Error(`${name}: faucet claim submitted for ${address} but balance stayed at ${formatCkb(current)} CKB after ${timeoutMs}ms`);
}

async function queryCkbCapacity(ckbRpcUrl, lockScript, fetchImpl = fetch) {
  const response = await fetchImpl(ckbRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "get_cells_capacity",
      params: [{ script: lockScript, script_type: "lock" }]
    }),
    signal: AbortSignal.timeout(10000)
  });
  const body = await response.json();
  if (!response.ok || body.error) {
    throw new Error(`CKB RPC get_cells_capacity failed: ${body.error?.message ?? `HTTP ${response.status}`}`);
  }
  return BigInt(body.result?.capacity ?? "0x0");
}

function formatCkb(shannons) {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = shannons % SHANNONS_PER_CKB;
  if (frac === 0n) return whole.toString();
  return `${whole}.${frac.toString().padStart(8, "0").replace(/0+$/, "")}`;
}

async function nodePeerAddress(node, info) {
  if (Array.isArray(info?.addresses) && info.addresses.length > 0) return info.addresses[0];
  try {
    const log = await readFile(join(nodeDirectory(node.name), "fnn.log"), "utf8");
    const peerId = extractPeerId(log);
    return peerId ? `/ip4/127.0.0.1/tcp/${node.p2pPort}/p2p/${peerId}` : undefined;
  } catch {
    return undefined;
  }
}

export function extractPeerId(logText) {
  if (typeof logText !== "string") return undefined;
  const ownMatches = [...logText.matchAll(/peer id PeerId\(([1-9A-HJ-NP-Za-km-z]+)\)/g)];
  if (ownMatches.length > 0) return ownMatches.at(-1)[1];
  const fallback = [...logText.matchAll(/PeerId\(([1-9A-HJ-NP-Za-km-z]+)\)/g)];
  return fallback.at(-1)?.[1];
}

function positiveInteger(value, flag) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${flag} must be a positive integer`);
  return parsed;
}

async function selectNodes(selected) {
  const directory = join(home, "nodes");
  const all = [];
  for (const name of existsSync(directory) ? await readdir(directory) : []) {
    const file = join(directory, name, "node.json");
    if (existsSync(file)) all.push(JSON.parse(await readFile(file, "utf8")));
  }
  if (all.length === 0) throw new Error("no nodes yet; run: npm run fiber:local -- init");
  if (selected.length === 0) return all.sort((left, right) => left.rpcPort - right.rpcPort);
  return selected.map((name) => {
    const node = all.find((candidate) => candidate.name === name);
    if (!node) throw new Error(`unknown node: ${name}`);
    return node;
  });
}

async function runningPid(node) {
  try {
    const pid = Number((await readFile(join(nodeDirectory(node.name), "fnn.pid"), "utf8")).trim());
    return Number.isInteger(pid) && isAlive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForRpc(node, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await rpc(node, "node_info").catch(() => undefined);
    if (info) return info;
    await sleep(500);
  }
  return undefined;
}

async function rpc(node, method, params = []) {
  const response = await fetch(`http://127.0.0.1:${node.rpcPort}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(5000)
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

// CKB full-format address (bech32m) of a lock script.
export function ckbAddress(script, prefix) {
  if (!script?.code_hash) return undefined;
  const hashType = { data: 0, type: 1, data1: 2, data2: 4 }[script.hash_type];
  const payload = [0x00, ...hexBytes(script.code_hash), hashType, ...hexBytes(script.args)];
  const words = convertBits(payload, 8, 5);
  const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const expanded = [...prefix].map((c) => c.charCodeAt(0) >> 5).concat(0, [...prefix].map((c) => c.charCodeAt(0) & 31));
  const polymod = bech32Polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  const checksum = Array.from({ length: 6 }, (_, index) => (polymod >>> (5 * (5 - index))) & 31);
  return `${prefix}1${[...words, ...checksum].map((word) => charset[word]).join("")}`;
}

function bech32Polymod(values) {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let index = 0; index < 5; index += 1) if ((top >>> index) & 1) checksum ^= generators[index];
  }
  return checksum >>> 0;
}

function convertBits(values, fromBits, toBits) {
  let accumulator = 0;
  let bits = 0;
  const result = [];
  for (const value of values) {
    accumulator = (accumulator << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((accumulator >>> bits) & ((1 << toBits) - 1));
    }
    accumulator &= (1 << bits) - 1;
  }
  if (bits > 0) result.push((accumulator << (toBits - bits)) & ((1 << toBits) - 1));
  return result;
}

function hexBytes(hex) {
  return [...Buffer.from(hex.replace(/^0x/, ""), "hex")];
}

function replaceOnce(text, pattern, replacement) {
  if (!pattern.test(text)) throw new Error(`release config no longer contains ${pattern}; update scripts/local-fiber.js`);
  return text.replace(pattern, replacement);
}

function port(value, flag) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) throw new Error(`${flag} must be a port between 1024 and 65535`);
  return parsed;
}

export function releaseDirectory(version) {
  return join(home, "releases", version);
}

function nodeDirectory(name) {
  return join(home, "nodes", name);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
