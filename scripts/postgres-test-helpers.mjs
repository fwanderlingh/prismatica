import fs from "node:fs";
import path from "node:path";

// The isolated TypeScript test builds emit .js files but do not copy ESM sources.
export function copyPostgresQueries(out) {
  for (const file of ["postgresQueries.mjs", "postgresManagement.mjs"]) {
    fs.copyFileSync(new URL(`../lib/${file}`, import.meta.url), path.join(out, "lib", file));
  }
}
