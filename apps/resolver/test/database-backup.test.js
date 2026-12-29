// The backup and restore procedure in docs/deployment.md, run as written:
// scripts/database-backup.sh against databases of their own, with age and a
// post-quantum key. Needs TEST_DATABASE_URL with a role that may create
// databases, pg_dump and pg_restore, and age 1.3 or newer on PATH or in
// FIBER_OFFERS_AGE_DIR.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { createSignedOffer, encodeOffer, generateOfferKeyPair, verifyOffer } from "../../../packages/protocol/src/index.js";
import { runMigrations } from "../src/migrate.js";
import { PostgresOfferStore } from "../src/postgres-store.js";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("../../../scripts/database-backup.sh", import.meta.url));
const connectionString = process.env.TEST_DATABASE_URL;
const PATH = [process.env.FIBER_OFFERS_AGE_DIR, process.env.PATH].filter(Boolean).join(delimiter);
const encryptionKey = "backup-test-secret-encryption-key-0123456789";

const skip = !connectionString
  ? "TEST_DATABASE_URL is not set"
  : !(await succeeds("pg_dump", ["--version"]))
    ? "pg_dump is not installed"
    : !(await succeeds("age-keygen", ["-pq"]))
      ? "age 1.3 or newer is not installed (set FIBER_OFFERS_AGE_DIR)"
      : false;

test("a backup encrypted to a post-quantum key restores the database exactly", { skip }, async () => {
  await withDatabases(async ({ source, target, work }) => {
    await runMigrations({ connectionString: source });
    const fixture = await fill(source);
    const before = await contents(source);

    // The server holds only the recipient; the identity stays with the operator.
    const identity = join(work, "identity.txt");
    const recipients = join(work, "recipients.txt");
    await run("age-keygen", ["-pq", "-o", identity]);
    await writeFile(recipients, (await run("age-keygen", ["-y", identity])).stdout);

    const backups = join(work, "backups");
    const written = await runScript(["backup"], { DATABASE_URL: source, BACKUP_DIR: backups, BACKUP_RECIPIENTS_FILE: recipients });
    const [name, ...others] = await readdir(backups);
    assert.deepEqual(others, [], "nothing but the backup is left behind");
    assert.match(name, /^fiber-offers-\d{8}T\d{6}Z\.dump\.age$/);
    const file = join(backups, name);
    assert.match(written.stdout, new RegExp(`backup written: .*${name}`));
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    // An age file encrypted to the post-quantum hybrid alone, with nothing of
    // the data readable in it.
    const bytes = await readFile(file);
    const header = bytes.subarray(0, 8192).toString("latin1");
    assert.match(header, /^age-encryption\.org\/v1\n/);
    assert.match(header, /^-> mlkem768x25519 /m);
    assert.doesNotMatch(header, /^-> X25519 /m);
    for (const plain of [fixture.description, "fiber_offers", "fiber_webhooks"]) {
      assert.equal(bytes.includes(Buffer.from(plain)), false, `${plain} is readable in the backup`);
    }

    await runScript(["restore", "--yes", file], { DATABASE_URL: target, BACKUP_IDENTITY_FILE: identity });
    assert.deepEqual(await contents(target), before);

    // The resolver works on the restored database with the same encryption
    // key, and no migration runs again.
    const restored = new PostgresOfferStore({ connectionString: target, encryptionKey });
    try {
      const entry = await restored.getOffer(fixture.offerId);
      assert.equal(verifyOffer(entry.offer).ok, true);
      assert.equal(await restored.getUsernameForOffer(fixture.offerId), "backup-shop");
      const [webhook] = await restored.listWebhooks(fixture.offerId);
      assert.equal(webhook.secret, fixture.webhookSecret);
      assert.equal((await restored.getApiKey(fixture.keyId)).name, "backup test key");
      assert.equal((await restored.backlogSnapshot()).open_invoices, 1);
    } finally {
      await restored.close();
    }
    assert.deepEqual((await runMigrations({ connectionString: target })).applied, []);

    // Restoring over a database that has changed since puts it back as the
    // backup has it.
    await query(target, "DELETE FROM fiber_webhooks");
    await query(target, "UPDATE fiber_resolutions SET status = 'invoice_paid'");
    assert.notDeepEqual(await contents(target), before);
    await runScript(["restore", "--yes", file], { DATABASE_URL: target, BACKUP_IDENTITY_FILE: identity });
    assert.deepEqual(await contents(target), before);
  });
});

test("a restore that fails, for a wrong key or a cut-short file, leaves the database as it was", { skip }, async () => {
  await withDatabases(async ({ source, target, work }) => {
    await runMigrations({ connectionString: source });
    await runMigrations({ connectionString: target });
    await fill(source);
    await fill(target);
    const before = await contents(target);

    const right = join(work, "right.txt");
    const wrong = join(work, "wrong.txt");
    await run("age-keygen", ["-pq", "-o", right]);
    await run("age-keygen", ["-pq", "-o", wrong]);
    await writeFile(join(work, "recipients.txt"), (await run("age-keygen", ["-y", right])).stdout);
    const backups = join(work, "backups");
    await runScript(["backup"], { DATABASE_URL: source, BACKUP_DIR: backups, BACKUP_RECIPIENTS_FILE: join(work, "recipients.txt") });
    const [name] = await readdir(backups);

    const failure = await runScript(["restore", "--yes", join(backups, name)], { DATABASE_URL: target, BACKUP_IDENTITY_FILE: wrong }, { fails: true });
    assert.match(failure.stderr, /no identity matched/i);
    assert.deepEqual(await contents(target), before);

    // An encrypted file cut short: age refuses the missing end.
    const encrypted = await readFile(join(backups, name));
    const cutEncrypted = join(work, "cut-short.dump.age");
    await writeFile(cutEncrypted, encrypted.subarray(0, Math.floor(encrypted.length * 0.9)));
    const cutAge = await runScript(["restore", "--yes", cutEncrypted], { DATABASE_URL: target, BACKUP_IDENTITY_FILE: right }, { fails: true });
    assert.match(cutAge.stderr, /age: error/);
    assert.deepEqual(await contents(target), before);

    // A file cut short fails part way through, after the old tables were
    // dropped and new ones made: the transaction undoes all of it.
    const plain = join(work, "plain");
    await runScript(["backup", "--unencrypted"], { DATABASE_URL: source, BACKUP_DIR: plain });
    const [dump] = await readdir(plain);
    const whole = await readFile(join(plain, dump));
    const cut = join(work, "cut-short.dump");
    await writeFile(cut, whole.subarray(0, Math.floor(whole.length * 0.9)));
    const cutShort = await runScript(["restore", "--yes", cut], { DATABASE_URL: target }, { fails: true });
    assert.match(cutShort.stderr, /pg_restore/);
    assert.deepEqual(await contents(target), before);
  });
});

test("an unencrypted backup restores too, and only old backups are removed after a new one", { skip }, async () => {
  await withDatabases(async ({ source, target, work }) => {
    await runMigrations({ connectionString: source });
    await fill(source);
    const backups = join(work, "backups");
    // Ten days old and twenty days old, kept for 14 days.
    const recent = join(backups, "fiber-offers-20261120T000000Z.dump.age");
    const old = join(backups, "fiber-offers-20261110T000000Z.dump.age");
    const unrelated = join(backups, "notes-20261101.txt");
    await mkdir(backups);
    for (const [path, days] of [[recent, 10], [old, 20], [unrelated, 40]]) {
      await writeFile(path, "x");
      const when = new Date(Date.now() - days * 86_400_000);
      await utimes(path, when, when);
    }

    const written = await runScript(["backup", "--unencrypted"], { DATABASE_URL: source, BACKUP_DIR: backups });
    assert.match(written.stdout, /removed old backup: .*fiber-offers-20261110T000000Z\.dump\.age/);
    const left = (await readdir(backups)).sort();
    assert.ok(left.includes("fiber-offers-20261120T000000Z.dump.age"));
    assert.ok(left.includes("notes-20261101.txt"));
    assert.ok(!left.includes("fiber-offers-20261110T000000Z.dump.age"));
    const dumps = left.filter((name) => /^fiber-offers-\d{8}T\d{6}Z\.dump$/.test(name));
    assert.equal(dumps.length, 1);

    await runScript(["restore", "--yes", join(backups, dumps[0])], { DATABASE_URL: target });
    assert.deepEqual(await contents(target), await contents(source));
  });
});

test("the script refuses what would lose data or leave a backup unencrypted", { skip }, async () => {
  const work = await mkdtemp(join(tmpdir(), "fiber-offers-backup-refusals-"));
  try {
    const database = { DATABASE_URL: connectionString };
    const noRecipients = await runScript(["backup"], database, { fails: true, cwd: work });
    assert.match(noRecipients.stderr, /BACKUP_RECIPIENTS_FILE/);
    assert.deepEqual(await readdir(work), [], "a refused backup writes nothing");

    await writeFile(join(work, "backup.dump.age"), "not a backup");
    const unconfirmed = await runScript(["restore", join(work, "backup.dump.age")], database, { fails: true, cwd: work });
    assert.match(unconfirmed.stderr, /--yes/);
    const noIdentity = await runScript(["restore", "--yes", join(work, "backup.dump.age")], database, { fails: true, cwd: work });
    assert.match(noIdentity.stderr, /BACKUP_IDENTITY_FILE/);
    const missing = await runScript(["restore", "--yes", join(work, "no-such.dump")], database, { fails: true, cwd: work });
    assert.match(missing.stderr, /cannot read/);
    const unknown = await runScript(["copy"], database, { fails: true, cwd: work });
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /backup \[--unencrypted\]/);
    // Without DATABASE_URL, it looks for the Compose stack, and says so when there is none.
    const noStack = await runScript(["backup", "--unencrypted"], {}, { fails: true, cwd: work });
    assert.match(noStack.stderr, /set DATABASE_URL, or run this from the repository's directory/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

// Two new, empty databases, dropped afterwards, and a scratch directory.
async function withDatabases(callback) {
  const admin = new pg.Pool({ connectionString, max: 1 });
  const suffix = randomBytes(5).toString("hex");
  const names = { source: `fiber_offers_backup_source_${suffix}`, target: `fiber_offers_backup_target_${suffix}` };
  const work = await mkdtemp(join(tmpdir(), "fiber-offers-backup-"));
  try {
    for (const name of Object.values(names)) await admin.query(`CREATE DATABASE ${name}`);
    await callback({ source: databaseUrl(names.source), target: databaseUrl(names.target), work });
  } finally {
    // A plain drop waits for connections that are still closing. FORCE cuts them
    // off, which fails the test, so it is kept for one that left some open.
    for (const name of Object.values(names)) {
      await admin
        .query(`DROP DATABASE IF EXISTS ${name}`)
        .catch(() => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    }
    await admin.end();
    await rm(work, { recursive: true, force: true });
  }
}

// What a resolver keeps: an offer and its name, an open invoice, a webhook
// with its encrypted secret and an event to deliver, a key and a session.
async function fill(url) {
  const store = new PostgresOfferStore({ connectionString: url, encryptionKey });
  try {
    const keys = generateOfferKeyPair();
    const description = `Backup fixture ${randomBytes(6).toString("hex")}`;
    const offer = createSignedOffer(
      {
        node_id: `02${"b".repeat(64)}`,
        public_key: keys.publicKeyPem,
        resolver_url: "https://resolver.example",
        description,
        network: "testnet",
        assets: [{ asset_type: "ckb", symbol: "CKB" }],
        amount_min: "1000",
        amount_max: "5000"
      },
      keys.privateKeyPem
    );
    await store.upsertOffer(offer, encodeOffer(offer));
    await store.bindUsername("backup-shop", offer.offer_id);
    await store.addResolution(offer.offer_id, {
      amount: "1000",
      asset: { asset_type: "ckb", symbol: "CKB" },
      invoice: { invoice: "fibt_backup", payment_hash: `0x${"c".repeat(64)}`, mode: "fiber-rpc" }
    });
    const webhookSecret = `whsec_${randomBytes(12).toString("hex")}`;
    await store.addWebhook(offer.offer_id, { url: "https://merchant.example/hook", events: ["invoice.created"], secret: webhookSecret });
    await store.addWebhookEvent(offer.offer_id, { type: "invoice.created", payload: { offer_id: offer.offer_id } });
    const keyId = "key_backupaaaaaaaaaa";
    await store.createApiKey({ id: keyId, name: "backup test key", scope: "read", secret_hash: "d".repeat(64), created_by: "key_env" });
    await store.createOperatorSession({
      // Session IDs are 16 characters of base32's alphabet.
      id: `ses_${[...randomBytes(16)].map((byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("")}`,
      key_id: keyId,
      secret_hash: "e".repeat(64),
      expires_at: new Date(Date.now() + 3_600_000).toISOString()
    });
    return { offerId: offer.offer_id, description, webhookSecret, keyId };
  } finally {
    await store.close();
  }
}

// Every row of every table, as JSON, sorted: two databases with equal
// contents give equal results.
async function contents(url) {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    const result = {};
    for (const { table_name: table } of tables.rows) {
      const rows = await pool.query(`SELECT to_jsonb(t)::text AS row FROM "${table}" t`);
      result[table] = rows.rows.map((row) => row.row).sort();
    }
    return result;
  } finally {
    await pool.end();
  }
}

async function query(url, sql) {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}

function databaseUrl(name) {
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  return url.toString();
}

async function runScript(args, env, options = {}) {
  try {
    const result = await execFileAsync("bash", [script, ...args], {
      cwd: options.cwd ?? tmpdir(),
      env: { PATH, HOME: process.env.HOME ?? tmpdir(), ...env }
    });
    if (options.fails) assert.fail(`expected ${args.join(" ")} to fail:\n${result.stdout}${result.stderr}`);
    return { code: 0, ...result };
  } catch (error) {
    if (!options.fails || error.code === "ERR_ASSERTION") throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

function run(command, args) {
  return execFileAsync(command, args, { env: { ...process.env, PATH } });
}

async function succeeds(command, args) {
  try {
    await run(command, args);
    return true;
  } catch {
    return false;
  }
}
