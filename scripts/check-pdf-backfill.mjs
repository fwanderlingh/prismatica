import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Run a copy of the real CLI with private substitutes for both external services.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prismatica-pdf-backfill-"));
try {
  const scripts = path.join(temp, "scripts");
  const lib = path.join(temp, "lib");
  const pg = path.join(temp, "node_modules/pg");
  const sdk = path.join(temp, "node_modules/@aws-sdk/client-s3");
  const directory = path.join(temp, "pdfs/my-project");
  for (const dir of [scripts, lib, pg, sdk, directory]) fs.mkdirSync(dir, { recursive: true });
  const cli = path.join(scripts, "backfill-pdfs-to-minio.mjs");
  fs.copyFileSync(new URL("./backfill-pdfs-to-minio.mjs", import.meta.url), cli);
  fs.writeFileSync(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(sdk, "index.js"), `
    import fs from "node:fs";
    export class HeadObjectCommand { constructor(input) { this.input = input; } }
    export class PutObjectCommand { constructor(input) { this.input = input; } }
    export class S3Client {
      async send(command) {
        if (command instanceof HeadObjectCommand) throw Object.assign(new Error(), { name: "NotFound" });
        fs.appendFileSync("uploaded", command.input.Key + "\\n");
        if (process.env.CONFLICT) fs.writeFileSync("state.json", JSON.stringify({ reports: [], __storageRevision: "new" }));
      }
    }
  `);
  fs.writeFileSync(path.join(pg, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(pg, "index.js"), `
    import fs from "node:fs";
    export class Client {
      constructor({ connectionString }) {
        if (connectionString !== process.env.DATABASE_URL) throw new Error("Missing database URL");
      }
      async connect() {
        this.connected = true;
        fs.appendFileSync("connections", "open ");
      }
      async end() {
        this.connected = false;
        fs.appendFileSync("connections", "close ");
      }
    }
  `);
  fs.writeFileSync(path.join(lib, "postgresQueries.mjs"), `
    import fs from "node:fs";
    export async function executePostgresOperation(client, action, state) {
      await new Promise(resolve => setImmediate(resolve));
      if (!client.connected) throw new Error("No database connection");
      fs.appendFileSync("connections", action + " ");
      if (process.env.FAIL_READ && action === "read") throw new Error("Test database failure");
      const snapshot = JSON.parse(fs.readFileSync("state.json", "utf8"));
      if (action === "read") return snapshot;
      if (action !== "write") throw new Error("Unexpected action");
      const updated = state.__expectedRevision === snapshot.__storageRevision;
      if (updated) fs.writeFileSync("state.json", JSON.stringify(state));
      return { updated };
    }
  `);

  const pdf = Buffer.from("%PDF-1.4\n%%EOF");
  const checksum = crypto.createHash("sha256").update(pdf).digest("hex");
  const name = `my-report-${checksum}-${crypto.randomUUID()}.pdf`;
  const legacy = `my-report-${checksum}.pdf`;
  const objectKey = `reports/my-project/${name}`;
  const statePath = path.join(temp, "state.json");
  const uploaded = path.join(temp, "uploaded");
  const connections = path.join(temp, "connections");
  const local = path.join(directory, name);
  fs.writeFileSync(local, pdf);
  fs.writeFileSync(path.join(directory, legacy), pdf);
  function run(storagePath, mode = "file", { conflict = false, dryRun = false, failRead = false } = {}) {
    const report = { id: "My Report", projectId: "My Project", fileName: "file.pdf", checksum, storagePath };
    fs.writeFileSync(statePath, JSON.stringify({ reports: [report], __storageRevision: "old" }));
    fs.writeFileSync(uploaded, "");
    fs.writeFileSync(connections, "");
    const result = spawnSync(process.execPath, dryRun ? [cli, "--dry-run"] : [cli], {
      cwd: temp, encoding: "utf8",
      env: {
        PRISMATICA_DATA_FILE: statePath, PRISMATICA_STORAGE_MODE: mode, CONFLICT: conflict ? "1" : "",
        DATABASE_URL: "postgresql://unused.invalid/test", FAIL_READ: failRead ? "1" : "",
        PRISMATICA_S3_ENDPOINT: "https://unused.invalid", PRISMATICA_S3_BUCKET: "unused",
        PRISMATICA_S3_ACCESS_KEY: "unused", PRISMATICA_S3_SECRET_KEY: "unused"
      }
    });
    assert.equal(result.status, conflict || failRead ? 1 : 0, result.stderr);
    if (conflict) assert.match(result.stderr, /workspace changed during backfill/i);
    if (failRead) assert.match(result.stderr, /test database failure/i);
    const expectedConnections = dryRun || failRead ? "open read close " : "open read close open write close ";
    assert.equal(fs.readFileSync(connections, "utf8"), mode === "postgres" ? expectedConnections : "");
    return JSON.parse(fs.readFileSync(statePath)).reports;
  }
  for (const mode of ["file", "postgres"]) {
    assert.equal(run(local, mode)[0].storagePath, objectKey);
    assert.equal(fs.readFileSync(uploaded, "utf8").trim(), objectKey);
    assert.deepEqual(run(local, mode, { conflict: true }), [], "a concurrent deletion must survive the backfill");
    assert.equal(run(local, mode, { dryRun: true })[0].storagePath, local);
    assert.equal(fs.readFileSync(uploaded, "utf8"), "", "dry runs must not upload PDFs");
  }
  assert.equal(run(local, "postgres", { failRead: true })[0].storagePath, local);
  assert.equal(fs.readFileSync(uploaded, "utf8"), "", "failed database reads must not upload PDFs");
  assert.equal(run(objectKey)[0].storagePath, objectKey);
  assert.equal(fs.readFileSync(uploaded, "utf8").trim(), objectKey);
  assert.equal(run("")[0].storagePath, `reports/my-project/${legacy}`);
  for (const wrong of [objectKey.replace("my-report", "another-report"), objectKey.replace("my-project", "another-project"),
    objectKey.replace(checksum, "a".repeat(64)), objectKey.replace(/-[a-f0-9-]{36}\.pdf$/, "-invalid.pdf")]) {
    assert.equal(run(wrong)[0].storagePath, wrong);
    assert.equal(fs.readFileSync(uploaded, "utf8"), "", "invalid versions must not fall back to a legacy file");
  }
  fs.unlinkSync(local);
  assert.equal(run(local)[0].storagePath, local);
  assert.equal(fs.readFileSync(uploaded, "utf8"), "", "a missing version cannot borrow another copy");
  console.log("PDF backfill checks passed for versioned and legacy keys, missing files and concurrent deletions.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
