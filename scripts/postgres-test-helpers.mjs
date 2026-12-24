import fs from "node:fs";
import path from "node:path";

// The isolated TypeScript test builds emit .js files but do not copy ESM sources.
export function copyPostgresQueries(out) {
  fs.copyFileSync(new URL("../lib/postgresQueries.mjs", import.meta.url), path.join(out, "lib", "postgresQueries.mjs"));
}
