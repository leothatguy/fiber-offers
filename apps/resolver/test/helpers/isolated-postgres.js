// A PostgreSQL store in a schema of its own, for tests that run queries across
// every offer or every webhook. In the shared test schema such a query would
// pick up, and act on, rows that belong to other test files or another run.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { runMigrations } from "../../src/migrate.js";
import { PostgresOfferStore } from "../../src/postgres-store.js";

export async function isolatedPostgresStore(connectionString, options = {}) {
  const schema = `test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  // Every connection opened with this string sees only the new schema.
  const confined = new URL(connectionString);
  confined.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: confined.href, max: options.maxConnections ?? 10 });
  await runMigrations({ pool });
  const store = new PostgresOfferStore({ pool, encryptionKey: options.encryptionKey });
  return {
    store,
    pool,
    schema,
    // For a store with a pool or a key of its own.
    connectionString: confined.href,
    // A second store on the same schema, as another replica or worker would be.
    another: () => new PostgresOfferStore({ pool, encryptionKey: options.encryptionKey }),
    async close() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  };
}
