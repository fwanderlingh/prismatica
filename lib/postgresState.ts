import { Pool, type PoolClient } from "pg";
import type { PostgresAction } from "./postgresQueries.mjs" with { "resolution-mode": "import" };

// Next.js may load the store in multiple route bundles or reload it in development.
const runtime = globalThis as typeof globalThis & {
  prismaticaStatePool?: { connectionString: string; pool: Pool };
};

export async function closePostgresStatePool() {
  const current = runtime.prismaticaStatePool;
  delete runtime.prismaticaStatePool;
  await current?.pool.end();
}

export function getPostgresStatePool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("PostgreSQL state operations require DATABASE_URL.");
  const current = runtime.prismaticaStatePool;
  if (current?.connectionString === connectionString) return current.pool;

  const pool = new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    allowExitOnIdle: true
  });
  pool.on("error", () => console.warn("PostgreSQL state connection closed."));
  runtime.prismaticaStatePool = { connectionString, pool };
  if (current) void current.pool.end().catch(() => console.warn("Failed to close previous PostgreSQL state pool."));
  return pool;
}

export async function runPostgresStateIo<T = unknown>(action: PostgresAction, payload?: unknown): Promise<T> {
  const { executePostgresOperation } = await import("./postgresQueries.mjs");
  return withPostgresStateClient(action, client => executePostgresOperation(client, action, payload) as Promise<T>);
}

export async function withPostgresStateClient<T>(action: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    const client = await getPostgresStatePool().connect();
    let discard = true;
    try {
      const result = await operation(client);
      discard = false;
      return result;
    } finally {
      // A failed transaction or rollback must never leak to the next request.
      client.release(discard);
    }
  } catch (error) {
    // PostgreSQL diagnostics can contain account rows, credentials or other sensitive values.
    const code = (error as NodeJS.ErrnoException)?.code;
    const suffix = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (database code ${code})` : "";
    throw new Error(`PostgreSQL state operation ${action} failed${suffix}.`);
  }
}
