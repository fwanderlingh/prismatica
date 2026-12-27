import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";

// Run a copy of the real CLI with a private PostgreSQL socket and a simulated S3 client.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prismatica-pdf-backfill-"));
const db = path.join(temp, "db");
let pgCtl;
let sql;
let otherWriter;
let started = false;
try {
  const bin = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  pgCtl = path.join(bin, "pg_ctl");
  execFileSync(path.join(bin, "initdb"), ["-D", db, "-A", "trust", "-U", "backfill-test", "--no-locale"]);
  execFileSync(pgCtl, ["-D", db, "-l", path.join(temp, "postgres.log"), "-o", `-k ${temp} -c listen_addresses=''`, "-w", "start"]);
  started = true;
  const connectionString = `postgresql://backfill-test@localhost/postgres?host=${encodeURIComponent(temp)}`;
  sql = new Client({ connectionString });
  await sql.connect();
  // Only install the tables and columns needed by the backfill. Accessing
  // accounts, study abstracts or any other workspace data will fail the test.
  await sql.query(`
    ALTER DATABASE postgres SET lock_timeout = '2s';
    CREATE TABLE review_projects (id text PRIMARY KEY);
    INSERT INTO review_projects VALUES ('My Project'), ('Other');
    CREATE TABLE review_reports (id text PRIMARY KEY, project_id text, position int, file_name text,
      pdf_name text, checksum text, storage_path text, payload jsonb);
    INSERT INTO review_reports VALUES ('other', 'Other', 1, 'other.pdf', NULL, 'ignore', '/unused', '{}');
  `);
  otherWriter = new Client({ connectionString });
  await otherWriter.connect();
  await otherWriter.query(`
    BEGIN;
    SELECT id FROM review_projects WHERE id = 'Other' FOR UPDATE;
    SELECT id FROM review_reports WHERE id = 'other' FOR UPDATE;
  `);
  const scripts = path.join(temp, "scripts");
  const pg = path.join(temp, "node_modules/pg");
  const sdk = path.join(temp, "node_modules/@aws-sdk/client-s3");
  const directory = path.join(temp, "pdfs/my-project");
  for (const dir of [scripts, sdk, directory]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(new URL("../node_modules/pg", import.meta.url), pg, "dir");
  const cli = path.join(scripts, "backfill-pdfs-to-minio.mjs");
  fs.copyFileSync(new URL("./backfill-pdfs-to-minio.mjs", import.meta.url), cli);
  fs.writeFileSync(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(sdk, "index.js"), `
    import fs from "node:fs";
    import { Client } from "pg";
    export class HeadObjectCommand { constructor(input) { this.input = input; } }
    export class PutObjectCommand { constructor(input) { this.input = input; } }
    export class S3Client {
      async send(command) {
        if (command instanceof HeadObjectCommand) throw Object.assign(new Error(), { name: "NotFound" });
        fs.appendFileSync("uploaded", command.input.Key + "\\n");
        if (process.env.PRISMATICA_STORAGE_MODE === "postgres") {
          const client = new Client({ connectionString: process.env.DATABASE_URL });
          await client.connect();
          try {
            const open = await client.query("SELECT pid FROM pg_stat_activity WHERE application_name = 'backfill-cli' AND pid <> pg_backend_pid()");
            if (open.rowCount) throw new Error("Backfill connection still held during S3 upload");
            if (process.env.CONFLICT === "delete") {
              await client.query("DELETE FROM review_reports WHERE id = 'My Report'");
            } else if (process.env.CONFLICT === "replace") {
              await client.query("UPDATE review_reports SET storage_path = 'new-version', payload = payload || jsonb_build_object('storagePath','new-version') WHERE id = 'My Report'");
            } else {
              await client.query("UPDATE review_reports SET payload = payload || jsonb_build_object('notes',42) WHERE id = 'My Report'");
            }
          } finally {
            await client.end();
          }
        } else if (process.env.CONFLICT) {
          fs.writeFileSync("state.json", JSON.stringify({ reports: [] }));
        }
      }
    }
  `);
  const pdf = Buffer.from("%PDF-1.4\n%%EOF");
  const checksum = crypto.createHash("sha256").update(pdf).digest("hex");
  const name = `my-report-${checksum}-${crypto.randomUUID()}.pdf`;
  const legacy = `my-report-${checksum}.pdf`;
  const objectKey = `reports/my-project/${name}`;
  const statePath = path.join(temp, "state.json");
  const uploaded = path.join(temp, "uploaded");
  const local = path.join(directory, name);
  fs.writeFileSync(local, pdf);
  fs.writeFileSync(path.join(directory, legacy), pdf);
  async function run(storagePath, mode = "file", { conflict = "", dryRun = false, failRead = false, legacyRow = false } = {}) {
    const report = { id: "My Report", projectId: "My Project", fileName: "file.pdf", checksum, storagePath };
    if (mode === "postgres") {
      await sql.query("DELETE FROM review_reports WHERE id = 'My Report'");
      if (legacyRow) {
        await sql.query("INSERT INTO review_reports (id, position, payload) VALUES ($1, 0, $2)", [report.id, report]);
      } else {
        await sql.query(`INSERT INTO review_reports (id, project_id, position, file_name, checksum, storage_path, payload)
          VALUES ($1, $2, 0, $3, $4, $5, $6)`, [report.id, report.projectId, report.fileName, checksum, storagePath, report]);
      }
    } else {
      fs.writeFileSync(statePath, JSON.stringify({ reports: [report] }));
    }
    fs.writeFileSync(uploaded, "");
    const args = [cli];
    if (!legacyRow) args.push("--project-id=My Project");
    if (dryRun) args.push("--dry-run");
    const result = spawnSync(process.execPath, args, {
      cwd: temp, encoding: "utf8", timeout: 15_000,
      env: {
        PRISMATICA_DATA_FILE: statePath, PRISMATICA_STORAGE_MODE: mode, CONFLICT: conflict,
        DATABASE_URL: connectionString + "&application_name=backfill-cli" + (failRead ? "&options=-csearch_path%3Dpg_catalog" : ""),
        PRISMATICA_S3_ENDPOINT: "https://unused.invalid", PRISMATICA_S3_BUCKET: "unused",
        PRISMATICA_S3_ACCESS_KEY: "unused", PRISMATICA_S3_SECRET_KEY: "unused"
      }
    });
    assert.equal(result.status, conflict || failRead ? 1 : 0, result.stderr);
    if (conflict) assert.match(result.stderr, /workspace changed during backfill/i);
    if (failRead) assert.match(result.stderr, /review_reports.*does not exist/i);
    if (mode === "file") return JSON.parse(fs.readFileSync(statePath)).reports;
    const { rows } = await sql.query("SELECT storage_path, payload FROM review_reports WHERE id = 'My Report'");
    if (!dryRun && !failRead && rows.length) assert.equal(rows[0].storage_path, rows[0].payload.storagePath);
    return rows.map(row => row.payload);
  }
  for (const mode of ["file", "postgres"]) {
    const [saved] = await run(local, mode);
    assert.equal(saved.storagePath, objectKey);
    if (mode === "postgres") assert.equal(saved.notes, 42, "a concurrent change to another field survives");
    assert.equal(fs.readFileSync(uploaded, "utf8").trim(), objectKey);
    assert.deepEqual(await run(local, mode, { conflict: "delete" }), [], "a concurrent deletion must survive the backfill");
    assert.equal((await run(local, mode, { dryRun: true }))[0].storagePath, local);
    assert.equal(fs.readFileSync(uploaded, "utf8"), "", "dry runs must not upload PDFs");
  }
  assert.equal((await run(local, "postgres", { legacyRow: true }))[0].storagePath, objectKey);
  assert.equal((await run(local, "postgres", { conflict: "replace" }))[0].storagePath, "new-version");
  assert.equal((await run(local, "postgres", { failRead: true }))[0].storagePath, local);
  assert.equal(fs.readFileSync(uploaded, "utf8"), "", "failed database reads must not upload PDFs");
  assert.equal((await run(objectKey))[0].storagePath, objectKey);
  assert.equal(fs.readFileSync(uploaded, "utf8").trim(), objectKey);
  assert.equal((await run(""))[0].storagePath, `reports/my-project/${legacy}`);
  for (const wrong of [objectKey.replace("my-report", "another-report"), objectKey.replace("my-project", "another-project"),
    objectKey.replace(checksum, "a".repeat(64)), objectKey.replace(/-[a-f0-9-]{36}\.pdf$/, "-invalid.pdf")]) {
    assert.equal((await run(wrong))[0].storagePath, wrong);
    assert.equal(fs.readFileSync(uploaded, "utf8"), "", "invalid versions must not fall back to a legacy file");
  }
  fs.unlinkSync(local);
  assert.equal((await run(local))[0].storagePath, local);
  assert.equal(fs.readFileSync(uploaded, "utf8"), "", "a missing version cannot borrow another copy");
  console.log("PDF backfill checks passed for versioned and legacy keys, missing files, concurrent edits, replacements and deletions.");
} finally {
  if (otherWriter) await otherWriter.end();
  if (sql) await sql.end();
  if (started) execFileSync(pgCtl, ["-D", db, "-m", "immediate", "-w", "stop"]);
  fs.rmSync(temp, { recursive: true, force: true });
}
