import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

// Each filename is applied once. Append new migrations instead of editing
// SQL that existing installations have already recorded.
export async function initializePostgres() {
  const primary = process.env.PRISMATICA_STORAGE_MODE?.toLowerCase() === "postgres";
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    if (primary) throw new Error("DATABASE_URL is required for PostgreSQL storage.");
    return [];
  }

  const migrations = ["website.sql"];
  if (primary || process.env.PRISMATICA_USERS_SYNC_POSTGRES === "true") {
    migrations.push("users_preferences.sql", "review_notification_duration.sql");
  }
  if (primary) migrations.push("workspace.sql", "project_access.sql");

  const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
  const applied = [];
  try {
    await client.connect();
    await client.query("BEGIN");
    // Serialize first deployment and rolling restarts, including ledger creation.
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('prismatica:schema'))");
    const ledger = await client.query("SELECT to_regclass('prismatica_schema_migrations') AS name");
    if (!ledger.rows[0].name) {
      await client.query(`CREATE TABLE prismatica_schema_migrations (
        name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    }
    const result = await client.query("SELECT name FROM prismatica_schema_migrations");
    const completed = new Set(result.rows.map(row => row.name));
    for (const name of migrations) {
      if (completed.has(name)) continue;
      const sql = await readFile(path.join(process.cwd(), "db", name), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO prismatica_schema_migrations (name) VALUES ($1)", [name]);
      applied.push(name);
    }
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Avoid logging connection strings, SQL or database contents on startup.
    const code = /^[A-Z0-9_]{1,32}$/.test(error?.code ?? "") ? ` (${error.code})` : "";
    throw new Error(`PostgreSQL schema initialization failed${code}. Check database access and run npm run db:init.`);
  } finally {
    await client.end();
  }
}
