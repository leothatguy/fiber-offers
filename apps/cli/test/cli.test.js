import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  ckbScriptHash,
  createSignedOffer,
  decodeOffer,
  encodeOffer,
  generateOfferKeyPair,
  verifyOfferRevocation
} from "../../../packages/protocol/src/index.js";
import { MockInvoiceAdapter } from "../../resolver/src/invoice-adapter.js";
import { createServer, InMemoryOfferStore } from "../../resolver/src/server.js";
import { failureReport, main } from "../src/index.js";

const execFileAsync = promisify(execFile);

test("CLI executes through an npm-style binary symlink", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-bin-"));
  const binary = join(cwd, "fiber-offers");
  const source = new URL("../src/index.js", import.meta.url);
  await symlink(source, binary);

  const { stdout } = await execFileAsync(process.execPath, [binary, "--help"]);

  assert.match(stdout, /Fiber Offers merchant CLI/);
  assert.match(stdout, /fiber-offers create/);
});

test("CLI initializes private independent-merchant configuration", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-init-"));
  const output = captureOutput();
  await main([
    "init",
    "--resolver-url", "https://offers.merchant.example",
    "--fiber-rpc-url", "http://127.0.0.1:9227"
  ], { cwd, stdout: output });

  const envPath = join(cwd, ".env");
  const env = await readFile(envPath, "utf8");
  assert.match(env, /RESOLVER_API_KEY=[A-Za-z0-9_-]{40,}/);
  assert.match(env, /RESOLVER_SECRET_ENCRYPTION_KEY=[A-Za-z0-9_-]{60,}/);
  assert.match(env, /POSTGRES_PASSWORD=[A-Za-z0-9_-]{40,}/);
  assert.match(env, /FIBER_RPC_PORT=9227/);
  assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(cwd, ".fiber-offers/keys"))).mode & 0o777, 0o700);
  assert.equal(JSON.parse(output.value).ok, true);
  assert.doesNotMatch(output.value, /RESOLVER_API_KEY=/);
});

test("CLI checks node ownership, creates, lists, and cryptographically revokes an offer", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-flow-"));
  const resolverUrl = "https://resolver.example";
  const fiberRpcUrl = "http://fiber.example:8227";
  const nodeId = `02${"a".repeat(64)}`;
  let offer;
  let revocation;
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (url === `${resolverUrl}/health`) {
      // As the resolver does: its node is named to operators only.
      return options.headers["x-api-key"] === "merchant-key"
        ? response({ ok: true, dependencies: { invoice_source: { ok: true, node_id: nodeId } } })
        : response({ ok: true, service: "fiber-offers-resolver", invoice_mode: "fiber-rpc" });
    }
    if (url === fiberRpcUrl) {
      // The management key is for the resolver, never for the node's RPC.
      assert.equal(options.headers["x-api-key"], undefined);
      assert.equal(options.headers.authorization, undefined);
      assert.equal(body.method, "node_info");
      return response({ jsonrpc: "2.0", id: body.id, result: { pubkey: nodeId, peers_count: "0x2", channel_count: "0x3" } });
    }
    if (url === `${resolverUrl}/offers` && options.method === "POST") {
      assert.equal(options.headers.authorization, "Bearer merchant-key");
      offer = decodeOffer(body.encoded_offer);
      assert.equal(body.username, "shop");
      // A hybrid offer comes with its proof, which the resolver keeps and returns.
      assert.equal(body.pq_proof.alg, "ML-DSA-65");
      return response({
        offer_id: offer.offer_id,
        pq_proof: body.pq_proof,
        payment_link: `${resolverUrl}/pay/${offer.offer_id}`,
        fiber_address: "shop@resolver.example"
      }, 201);
    }
    if (url === `${resolverUrl}/offers` && (options.method ?? "GET") === "GET") {
      assert.equal(options.headers.authorization, "Bearer merchant-key");
      return response({ offers: [{ offer_id: offer.offer_id, description: offer.description }] });
    }
    if (offer && url === `${resolverUrl}/offers/${offer.offer_id}` && options.method === "DELETE") {
      revocation = body.revocation;
      return response({ offer_id: offer.offer_id, revoked: true, revoked_at: new Date().toISOString() });
    }
    return response({ error: { code: "NOT_FOUND", message: `unexpected ${options.method ?? "GET"} ${url}` } }, 404);
  };
  const common = [
    "--resolver-url", resolverUrl,
    "--fiber-rpc-url", fiberRpcUrl,
    "--api-key", "merchant-key"
  ];

  const doctorOutput = captureOutput();
  await main(["doctor", ...common], { cwd, stdout: doctorOutput, fetchImpl });
  assert.deepEqual(JSON.parse(doctorOutput.value), {
    ok: true,
    resolver_url: resolverUrl,
    resolver_healthy: true,
    fiber_rpc_url: fiberRpcUrl,
    fiber_node_id: nodeId,
    resolver_node_id: nodeId,
    same_node: true,
    peers: 2,
    channels: 3
  });

  // A node whose RPC requires a Biscuit token gets it from the environment.
  const tokenSeen = [];
  process.env.FIBER_RPC_TOKEN = "node-biscuit-token";
  try {
    await main(["doctor", ...common], {
      cwd,
      stdout: captureOutput(),
      fetchImpl: async (url, options = {}) => {
        if (url === fiberRpcUrl) {
          tokenSeen.push(options.headers.authorization);
          return response({ jsonrpc: "2.0", id: "1", result: { pubkey: nodeId, peers_count: "0x0", channel_count: "0x0" } });
        }
        // The node's token is never sent to the resolver.
        assert.notEqual(options.headers?.authorization, "Bearer node-biscuit-token");
        return response({ ok: true, dependencies: { invoice_source: { ok: true, node_id: nodeId } } });
      }
    });
  } finally {
    delete process.env.FIBER_RPC_TOKEN;
  }
  assert.deepEqual(tokenSeen, ["Bearer node-biscuit-token"]);

  // Without the key the resolver does not say which node it uses, and doctor
  // reports that it could not compare rather than claiming a match.
  const keylessOutput = captureOutput();
  await main(["doctor", "--resolver-url", resolverUrl, "--fiber-rpc-url", fiberRpcUrl], {
    cwd,
    stdout: keylessOutput,
    fetchImpl
  });
  const keyless = JSON.parse(keylessOutput.value);
  assert.equal(keyless.same_node, null);
  assert.equal(keyless.resolver_node_id, undefined);
  assert.match(keyless.note, /RESOLVER_API_KEY/);

  const createOutput = captureOutput();
  await main([
    "create", ...common,
    "--description", "Independent merchant offer",
    "--amount", "100000000",
    "--username", "shop"
  ], { cwd, stdout: createOutput, fetchImpl });
  const created = JSON.parse(createOutput.value);
  assert.equal(created.registered, true);
  assert.equal(created.node_id, nodeId);
  assert.doesNotMatch(createOutput.value, /PRIVATE KEY/);
  assert.equal((await stat(created.key_file)).mode & 0o777, 0o600);
  const keyRecord = JSON.parse(await readFile(created.key_file, "utf8"));
  assert.match(keyRecord.offer_private_key_pem, /PRIVATE KEY/);
  assert.equal(keyRecord.username, "shop");

  const listOutput = captureOutput();
  await main(["list", ...common], { cwd, stdout: listOutput, fetchImpl });
  assert.equal(JSON.parse(listOutput.value).offers[0].offer_id, created.offer_id);

  const revokeOutput = captureOutput();
  await main(["revoke", created.offer_id, ...common, "--reason", "merchant test"], { cwd, stdout: revokeOutput, fetchImpl });
  assert.equal(JSON.parse(revokeOutput.value).revoked, true);
  assert.equal(verifyOfferRevocation(offer, revocation).ok, true);
});

test("CLI reports a resolver that drops a hybrid offer's post-quantum proof", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-old-resolver-"));
  const resolverUrl = "https://resolver.example";
  const fiberRpcUrl = "http://fiber.example:8227";
  const registered = [];
  // A resolver that predates hybrid offers: it takes the offer, which is a
  // valid v1 offer, and ignores the proof it does not know.
  const fetchImpl = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    if (url === fiberRpcUrl) return response({ jsonrpc: "2.0", id: body.id, result: { pubkey: `02${"e".repeat(64)}` } });
    if (url === `${resolverUrl}/offers` && options.method === "POST") {
      registered.push(body);
      const offer = decodeOffer(body.encoded_offer);
      return response({ offer_id: offer.offer_id, offer, encoded_offer: body.encoded_offer }, 201);
    }
    return response({ error: { code: "NOT_FOUND", message: `unexpected ${url}` } }, 404);
  };
  const create = async (...flags) => {
    const output = captureOutput();
    await main(
      ["create", "--resolver-url", resolverUrl, "--fiber-rpc-url", fiberRpcUrl, "--api-key", "merchant-key",
        "--description", "Coffee", "--amount", "1000", ...flags],
      { cwd, stdout: output, fetchImpl }
    );
    return JSON.parse(output.value);
  };

  await assert.rejects(() => create(), (error) => {
    assert.equal(error.code, "PQ_PROOF_NOT_KEPT");
    assert.match(error.message, /npm run cli -- register 0x[0-9a-f]{64}/);
    assert.match(error.message, /--classical/);
    return true;
  });
  assert.equal(registered[0].pq_proof.alg, "ML-DSA-65");

  // A classical offer registers there as before.
  const classical = await create("--classical");
  assert.equal(classical.registered, true);
  assert.equal(classical.post_quantum, false);
  assert.equal(registered[1].pq_proof, undefined);
});

test("CLI signs offers for the network its Fiber node is on", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-network-"));
  const fiberRpcUrl = "http://fiber.example:8227";
  const mainnetGenesis = "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5";
  const fetchImpl = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    assert.equal(url, fiberRpcUrl);
    return response({
      jsonrpc: "2.0",
      id: body.id,
      result: { pubkey: `03${"b".repeat(64)}`, chain_hash: mainnetGenesis }
    });
  };
  const common = ["--resolver-url", "https://resolver.example", "--fiber-rpc-url", fiberRpcUrl, "--local-only"];

  const output = captureOutput();
  await main(["create", ...common, "--description", "Mainnet offer", "--amount", "100000000"], {
    cwd,
    stdout: output,
    fetchImpl
  });
  const created = JSON.parse(output.value);
  const keyRecord = JSON.parse(await readFile(created.key_file, "utf8"));

  assert.equal(created.network, "mainnet");
  assert.equal(keyRecord.offer.network, "mainnet");
  await assert.rejects(
    () =>
      main(["create", ...common, "--description", "Wrong network", "--amount", "100000000", "--network", "testnet"], {
        cwd,
        stdout: captureOutput(),
        fetchImpl
      }),
    (error) => error.code === "OFFER_NETWORK_MISMATCH"
  );
});

test("CLI creates token and recurring offers from flags", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-token-"));
  const fiberRpcUrl = "http://fiber.example:8227";
  const fetchImpl = async (_url, options = {}) =>
    response({ jsonrpc: "2.0", id: JSON.parse(options.body).id, result: { pubkey: `02${"c".repeat(64)}` } });
  const script = { code_hash: `0x${"aa".repeat(32)}`, hash_type: "type", args: `0x${"01".repeat(32)}` };
  const hash = ckbScriptHash(script);
  const create = async (...flags) => {
    const output = captureOutput();
    await main(
      ["create", "--resolver-url", "https://resolver.example", "--fiber-rpc-url", fiberRpcUrl, "--local-only", ...flags],
      { cwd, stdout: output, fetchImpl }
    );
    return JSON.parse(await readFile(JSON.parse(output.value).key_file, "utf8")).offer;
  };
  const token = ["--description", "Token offer", "--amount", "1000", "--asset-type", "udt", "--symbol", "usdi"];

  const fromScript = await create(...token, "--type-script", JSON.stringify(script));
  const fromHash = await create(...token, "--type-script-hash", hash.toUpperCase().replace("0X", "0x"));
  const fromBoth = await create(...token, "--type-script", JSON.stringify(script), "--type-script-hash", hash);
  const recurring = await create(
    "--description", "Monthly plan", "--amount", "500", "--recurrence-interval", "monthly", "--cap-cycles", "12"
  );
  const custom = await create(
    "--description", "Metered", "--amount-min", "100", "--recurrence-interval", "custom_seconds",
    "--custom-seconds", "3600", "--recurrence-amount", "250", "--spending-cap-total", "10000"
  );

  const expectedAsset = { asset_type: "udt", symbol: "USDI", type_script_hash: hash };
  assert.deepEqual(fromScript.assets, [expectedAsset]);
  assert.deepEqual(fromHash.assets, [expectedAsset]);
  assert.deepEqual(fromBoth.assets, [expectedAsset]);
  assert.deepEqual(recurring.recurrence, { interval: "monthly", amount: "500", cap_cycles: 12 });
  assert.deepEqual(custom.recurrence, {
    interval: "custom_seconds",
    amount: "250",
    spending_cap_total: "10000",
    custom_seconds: 3600
  });

  const rejects = (flags, code) => assert.rejects(() => create(...flags), (error) => error.code === code);
  await rejects(token, "MISSING_TYPE_SCRIPT_HASH");
  await rejects([...token, "--type-script", JSON.stringify(script), "--type-script-hash", `0x${"9".repeat(64)}`], "TYPE_SCRIPT_HASH_MISMATCH");
  await rejects([...token, "--type-script", "{not json"], "INVALID_TYPE_SCRIPT");
  await rejects([...token, "--type-script", JSON.stringify({ ...script, hash_type: "nope" })], "INVALID_TYPE_SCRIPT");
  await rejects([...token, "--type-script-hash", "0x1234"], "INVALID_TYPE_SCRIPT_HASH");
  await rejects(
    ["--description", "No symbol", "--amount", "1000", "--asset-type", "udt", "--type-script-hash", hash],
    "MISSING_SYMBOL"
  );
  await rejects(["--description", "CKB", "--amount", "1000", "--type-script-hash", hash], "UNEXPECTED_TYPE_SCRIPT");
  await rejects(["--description", "Stray cap", "--amount", "1000", "--cap-cycles", "3"], "MISSING_RECURRENCE_INTERVAL");
  await rejects(["--description", "No cap", "--amount", "1000", "--recurrence-interval", "daily"], "RECURRENCE_CAP_REQUIRED");
  await rejects(
    ["--description", "No amount", "--amount-min", "100", "--recurrence-interval", "daily", "--cap-cycles", "3"],
    "MISSING_RECURRENCE_AMOUNT"
  );
});

test("CLI signs the merchant's other resolvers into an offer as fallbacks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-fallback-"));
  const fiberRpcUrl = "http://fiber.example:8227";
  const fetchImpl = async (_url, options = {}) =>
    response({ jsonrpc: "2.0", id: JSON.parse(options.body).id, result: { pubkey: `02${"d".repeat(64)}` } });
  const create = async (...flags) => {
    const output = captureOutput();
    await main(
      ["create", "--resolver-url", "https://pay.merchant.example", "--fiber-rpc-url", fiberRpcUrl, "--local-only",
        "--description", "Coffee", "--amount", "1000", ...flags],
      { cwd, stdout: output, fetchImpl }
    );
    const printed = JSON.parse(output.value);
    return { printed, offer: JSON.parse(await readFile(printed.key_file, "utf8")).offer };
  };

  const { printed, offer } = await create(
    "--fallback-resolver", "https://backup.merchant.example/",
    "--fallback-resolver", "https://pay.other-host.example/fiber"
  );
  const expected = ["https://backup.merchant.example", "https://pay.other-host.example/fiber"];
  assert.deepEqual(offer.extensions.fallback_resolvers, expected);
  assert.deepEqual(printed.fallback_resolvers, expected);

  // From the environment, the same list every resolver of the merchant can
  // share: the resolver the offer names first is left out of it.
  process.env.RESOLVER_FALLBACK_URLS = "https://pay.merchant.example, https://backup.merchant.example";
  try {
    const fromEnvironment = await create();
    assert.deepEqual(fromEnvironment.offer.extensions.fallback_resolvers, ["https://backup.merchant.example"]);
  } finally {
    delete process.env.RESOLVER_FALLBACK_URLS;
  }

  const plain = await create();
  assert.equal(plain.offer.extensions?.fallback_resolvers, undefined);
  assert.equal(plain.printed.fallback_resolvers, undefined);
  await assert.rejects(() => create("--fallback-resolver", "http://backup.merchant.example"), (error) => error.code === "INSECURE_RESOLVER_URL");
  await assert.rejects(() => create("--fallback-resolver", "not a url"), (error) => error.code === "INVALID_URL");
});

test("CLI manages named resolver keys and switches an offer off and on", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-keys-"));
  const store = new InMemoryOfferStore();
  const server = createServer({
    store,
    invoiceAdapter: new MockInvoiceAdapter(),
    apiKey: "cli-root-key",
    topologyClient: false,
    enforceNodeOwnership: false,
    workers: false,
    logger: { error() {}, warn() {}, info() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const resolverUrl = `http://127.0.0.1:${server.address().port}`;
  const run = async (args, apiKey = "cli-root-key") => {
    const output = captureOutput();
    await main([...args, "--resolver-url", resolverUrl, "--api-key", apiKey, "--env-file", join(cwd, "none.env")], { cwd, stdout: output });
    return JSON.parse(output.value);
  };
  try {
    const keys = generateOfferKeyPair();
    const offer = createSignedOffer(
      {
        node_id: `02${"e".repeat(64)}`,
        public_key: keys.publicKeyPem,
        resolver_url: resolverUrl,
        network: "testnet",
        assets: [{ asset_type: "ckb", symbol: "CKB" }],
        amount_min: "1000"
      },
      keys.privateKeyPem
    );
    await store.upsertOffer(offer, encodeOffer(offer));

    const created = await run(["keys", "create", "--name", "shop backend", "--scope", "manage"]);
    assert.equal(created.ok, true);
    assert.match(created.token, /^fok_/);
    assert.match(created.note, /cannot show it again/);
    const listed = await run(["keys", "list"]);
    assert.deepEqual(listed.keys.map((key) => key.name), ["RESOLVER_API_KEY", "shop backend"]);

    // The new key switches the offer off without the offer's lifecycle key.
    const off = await run(["disable", offer.offer_id, "--reason", "lifecycle key lost"], created.token);
    assert.equal(off.disabled, true);
    assert.equal(off.operator_disabled.key_name, "shop backend");
    assert.equal(off.operator_disabled.reason, "lifecycle key lost");
    assert.equal((await run(["enable", offer.offer_id], created.token)).disabled, false);
    // It cannot manage keys.
    await assert.rejects(() => run(["keys", "list"], created.token), { code: "INSUFFICIENT_SCOPE" });

    const revoked = await run(["keys", "revoke", created.key.id]);
    assert.ok(revoked.key.revoked_at);
    await assert.rejects(() => run(["disable", offer.offer_id], created.token), { code: "UNAUTHORIZED" });

    await assert.rejects(() => run(["keys", "create", "--scope", "read"]), { code: "MISSING_KEY_NAME" });
    await assert.rejects(() => run(["keys", "rotate"]), { code: "UNKNOWN_COMMAND" });
    await assert.rejects(() => run(["disable"]), { code: "MISSING_OFFER_ID" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function captureOutput() {
  return {
    value: "",
    write(chunk) {
      this.value += chunk;
    }
  };
}

test("CLI reports the request ID of a request the resolver refused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-request-id-"));
  const resolverUrl = "https://offers.merchant.example";
  const fiberRpcUrl = "http://127.0.0.1:9227";
  const requestId = "0f9e8d7c-6b5a-4c3d-8e1f-2a3b4c5d6e7f";
  const fetchImpl = async (url) => {
    if (url === fiberRpcUrl) {
      return response({ jsonrpc: "2.0", id: "1", result: { pubkey: `02${"a".repeat(64)}` } });
    }
    return new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "internal server error" } }), {
      status: 500,
      headers: { "content-type": "application/json", "x-request-id": requestId }
    });
  };
  const run = (command) =>
    main([command, "--resolver-url", resolverUrl, "--fiber-rpc-url", fiberRpcUrl, "--api-key", "merchant-key", "--env-file", join(cwd, "none.env")], {
      cwd,
      stdout: captureOutput(),
      fetchImpl
    });
  const expected = { ok: false, error: { code: "INTERNAL_ERROR", message: "internal server error", request_id: requestId } };

  // doctor uses the CLI's own request helper; list goes through the SDK.
  for (const command of ["doctor", "list"]) {
    await assert.rejects(() => run(command), (error) => {
      assert.deepEqual(failureReport(error), expected, command);
      return true;
    });
  }
  // A failure the resolver had no part in has no request ID to report.
  assert.deepEqual(failureReport(Object.assign(new Error("bad URL"), { code: "INVALID_URL" })), {
    ok: false,
    error: { code: "INVALID_URL", message: "bad URL" }
  });
});

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("CLI init writes .gitignore inside custom --keys-dir without touching cwd", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-custom-keys-"));
  await main(["init", "--keys-dir", "my-keys"], { cwd, stdout: captureOutput() });
  assert.equal(await readFile(join(cwd, "my-keys/.gitignore"), "utf8"), "*\n");
  await assert.rejects(() => readFile(join(cwd, ".gitignore"), "utf8"), { code: "ENOENT" });
});

test("CLI doctor prints structured diagnostics when resolver /health answers 503", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-doctor-503-"));
  const resolverUrl = "https://offers.merchant.example";
  const fiberRpcUrl = "http://127.0.0.1:9227";
  const nodeId = `02${"c".repeat(64)}`;
  const output = captureOutput();
  const fetchImpl = async (url) => {
    if (url === `${resolverUrl}/health`) {
      return response({ ok: false, dependencies: { invoice_source: { ok: false, node_id: nodeId } } }, 503);
    }
    return response({ jsonrpc: "2.0", id: "1", result: { pubkey: nodeId, peers_count: "0x0", channel_count: "0x0" } });
  };
  await assert.rejects(
    () => main(["doctor", "--resolver-url", resolverUrl, "--fiber-rpc-url", fiberRpcUrl, "--api-key", "k", "--env-file", join(cwd, "none.env")], { cwd, stdout: output, fetchImpl }),
    { code: "DOCTOR_CHECK_FAILED" }
  );
  const report = JSON.parse(output.value);
  assert.equal(report.resolver_healthy, false);
  assert.equal(report.same_node, true);
});

test("CLI list follows next_cursor across pages and register accepts --username", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "fiber-offers-cli-pages-"));
  const resolverUrl = "https://offers.merchant.example";
  const fiberRpcUrl = "http://127.0.0.1:9227";
  const nodeId = `02${"d".repeat(64)}`;
  const seenUsernames = [];
  let createdOfferId;
  const fetchImpl = async (url, options = {}) => {
    if (url === fiberRpcUrl) return response({ jsonrpc: "2.0", id: "1", result: { pubkey: nodeId } });
    if (url === `${resolverUrl}/offers` && (options.method ?? "GET") === "GET") {
      return response({ offers: [{ offer_id: "0x1" }], next_cursor: "page2" });
    }
    if (url === `${resolverUrl}/offers?cursor=page2` && (options.method ?? "GET") === "GET") {
      return response({ offers: [{ offer_id: "0x2" }] });
    }
    if (url === `${resolverUrl}/offers` && options.method === "POST") {
      const body = JSON.parse(options.body);
      seenUsernames.push(body.username);
      const offer = decodeOffer(body.encoded_offer);
      return response({ offer_id: offer.offer_id, pq_proof: body.pq_proof, payment_link: `${resolverUrl}/pay/${offer.offer_id}` }, 201);
    }
    return response({ error: { code: "NOT_FOUND", message: `unexpected ${url}` } }, 404);
  };
  const common = ["--resolver-url", resolverUrl, "--fiber-rpc-url", fiberRpcUrl, "--api-key", "k", "--env-file", join(cwd, "none.env")];

  const listOutput = captureOutput();
  await main(["list", ...common], { cwd, stdout: listOutput, fetchImpl });
  const listed = JSON.parse(listOutput.value);
  assert.equal(listed.count, 2);
  assert.deepEqual(listed.offers.map((o) => o.offer_id), ["0x1", "0x2"]);

  const createOutput = captureOutput();
  await main(["create", ...common, "--local-only", "--description", "Override name", "--amount", "1000"], { cwd, stdout: createOutput, fetchImpl });
  createdOfferId = JSON.parse(createOutput.value).offer_id;
  await main(["register", createdOfferId, ...common, "--username", "override-shop"], { cwd, stdout: captureOutput(), fetchImpl });
  assert.deepEqual(seenUsernames, ["override-shop"]);
});
