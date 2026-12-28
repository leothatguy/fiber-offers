// Programs that stand in for fnn and for the Biscuit CLI, so that
// scripts/guarded-fiber-node.js and the checks built on it can be tested
// without either. They are written to disk and run as programs, as the real
// ones are.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// In place of fnn. It reads the config.yml it is started beside and answers
// JSON-RPC on the configured port. Like a node, it checks the caller's token
// before anything else: the token must be signed by the configured key and
// hold the fact its method asks for (Fiber 0.10.1's rules).
//
// FAKE_FNN changes how it behaves:
//   fails    it stops at once, as a node with a locked store does
//   silent   it runs but never listens
//   lenient  it lets a holder of read("invoices") read payments too
const FAKE_FNN = `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");
if (process.env.FAKE_FNN === "fails") {
  console.error("fake fnn: the store is locked");
  process.exit(1);
}
const config = fs.readFileSync("config.yml", "utf8");
const port = Number(/^rpc:[\\s\\S]*?listening_addr: "127\\.0\\.0\\.1:(\\d+)"/m.exec(config)[1]);
const key = /^  biscuit_public_key: "ed25519\\/([0-9a-f]{64})"$/m.exec(config)[1];
const RULES = {
  node_info: 'read("node")',
  new_invoice: 'write("invoices")',
  get_invoice: 'read("invoices")',
  list_peers: 'read("peers")',
  list_channels: 'read("channels")',
  send_payment: 'write("payments")',
  get_payment: process.env.FAKE_FNN === "lenient" ? 'read("invoices")' : 'read("payments")',
  open_channel: 'write("channels")',
  shutdown_channel: 'write("channels")',
  connect_peer: 'write("peers")',
  graph_nodes: 'read("graph")'
};
const started = {
  directory: process.cwd(),
  arguments: process.argv.slice(2),
  has_password: Boolean(process.env.FIBER_SECRET_KEY_PASSWORD),
  ckb_key: fs.readFileSync("ckb/key", "utf8"),
  ckb_key_mode: (fs.statSync("ckb/key").mode & 0o777).toString(8),
  p2p: /listening_addr: "(\\/ip4\\/[^"]+)"/.exec(config)[1],
  announces: /announce_listening_addr: true/.test(config)
};
const invoices = new Set();
const invalid = (params) => ({ error: { code: -32602, message: "Invalid params: " + JSON.stringify(params) } });
function answerTo(method, params) {
  const input = params[0] ?? {};
  if (method === "node_info") {
    return { result: { version: "0.10.1-fake", pubkey: "02" + "ab".repeat(32), chain_hash: "0x" + "10".repeat(32), started } };
  }
  if (method === "list_peers") return { result: { peers: [] } };
  if (method === "list_channels") return { result: { channels: [] } };
  if (method === "new_invoice") {
    if (!input.amount || !input.currency) return invalid(params);
    const hash = "0x" + crypto.randomBytes(32).toString("hex");
    invoices.add(hash);
    return { result: { invoice_address: "fibt1fake" + hash.slice(2, 18), invoice: { data: { payment_hash: hash } } } };
  }
  if (method === "get_invoice") return invoices.has(input.payment_hash) ? { result: { status: "Open" } } : invalid(params);
  return invalid(params);
}
if (process.env.FAKE_FNN !== "silent") {
  http
    .createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id, method, params } = JSON.parse(body);
        const [, signer, block] = /^Bearer fake\\.([0-9a-f]{64})\\.(.+)$/.exec(request.headers.authorization ?? "") ?? [];
        const facts = block ? Buffer.from(block, "base64url").toString("utf8") : "";
        const allowed = signer === key && facts.includes(RULES[method] + ";");
        const answer = allowed ? answerTo(method, params ?? []) : { error: { code: -32999, message: "Unauthorized" } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
      });
    })
    .listen(port, "127.0.0.1");
} else {
  setInterval(() => {}, 1000);
}
process.on("SIGTERM", () => process.exit(0));
`;

// In place of the Biscuit CLI. A key's public half is a hash of its file, and
// a token names the key that signed it and carries its facts in the clear.
const FAKE_BISCUIT = `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const publicHalf = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
if (args[0] === "keypair" && args.includes("--only-private-key")) {
  console.log("ed25519-private/" + crypto.randomBytes(32).toString("hex"));
} else if (args[0] === "keypair" && args.includes("--only-public-key")) {
  console.log("ed25519/" + publicHalf(after("--from-file")));
} else if (args[0] === "generate") {
  const key = after("--private-key-file");
  if ((fs.statSync(key).mode & 0o077) !== 0) throw new Error("the private key file is readable by others");
  console.log(["fake", publicHalf(key), Buffer.from(fs.readFileSync(args.at(-1), "utf8")).toString("base64url")].join("."));
} else {
  process.exit(2);
}
`;

// The lines of a release's config.yml that local-fiber.js rewrites.
const RELEASE_CONFIG = [
  "fiber:",
  '  listening_addr: "/ip4/0.0.0.0/tcp/8228"',
  "  announce_listening_addr: true",
  "",
  "rpc:",
  '  listening_addr: "127.0.0.1:8227"',
  ""
].join("\n");

// Writes both to a new directory. Returns { fnn, biscuit, remove }: `fnn` is a
// release directory as local-fiber.js installs one (a program named fnn and
// config/testnet/config.yml), and `biscuit` is the stand-in CLI.
export async function writeFakeFiberTools() {
  const directory = await mkdtemp(join(tmpdir(), "fiber-fake-tools-"));
  const fnn = join(directory, "release");
  const biscuit = join(directory, "biscuit");
  await mkdir(join(fnn, "config/testnet"), { recursive: true });
  await writeFile(join(fnn, "config/testnet/config.yml"), RELEASE_CONFIG);
  await writeFile(join(fnn, "fnn"), FAKE_FNN);
  await writeFile(biscuit, FAKE_BISCUIT);
  await chmod(join(fnn, "fnn"), 0o755);
  await chmod(biscuit, 0o755);
  return { fnn, biscuit, remove: () => rm(directory, { recursive: true, force: true }) };
}
