import { Client } from "pg";
import { executePostgresOperation } from "../lib/postgresQueries.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function run() {
  const action = process.argv[2];
  if (!["read", "read-auth-config", "read-login-account", "read-session-account", "read-workspace-state", "read-import-state", "read-screening-state", "write", "write-screening-patch", "write-import-batch", "write-import-study", "write-dedup-decisions", "write-user-role", "detach-report-pdf"].includes(action)) {
    throw new Error("Usage: node scripts/postgres-state-io.mjs <read|read-auth-config|read-login-account|read-session-account|read-workspace-state|read-import-state|read-screening-state|write|write-screening-patch|write-import-batch|write-import-study|write-dedup-decisions|write-user-role|detach-report-pdf>");
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required when PRISMATICA_STORAGE_MODE=postgres.");
  }

  const payload = action === "read" || action === "read-auth-config" ? undefined : JSON.parse(await readStdin());
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await executePostgresOperation(client, action, payload);
    if (result != null || action !== "read") process.stdout.write(JSON.stringify(result));
  } finally {
    await client.end();
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (typeof error?.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code)) {
    console.error(`PRISMATICA_ERROR_CODE=${error.code}`);
  }
  process.exit(1);
});
