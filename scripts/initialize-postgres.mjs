import { initializePostgres } from "../lib/postgresSchema.mjs";

try {
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL before initializing PostgreSQL.");
  const applied = await initializePostgres();
  console.log(applied.length ? `Applied PostgreSQL migrations: ${applied.join(", ")}.` : "PostgreSQL schema is up to date.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
