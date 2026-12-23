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
  const sdk = path.join(temp, "node_modules/@aws-sdk/client-s3");
  const directory = path.join(temp, "pdfs/my-project");
  for (const dir of [scripts, sdk, directory]) fs.mkdirSync(dir, { recursive: true });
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
  fs.writeFileSync(path.join(scripts, "postgres-state-io.mjs"), `
    import fs from "node:fs";
    const snapshot = fs.readFileSync("state.json", "utf8");
    if (process.argv[2] === "read") process.stdout.write(snapshot);
    else {
      const state = JSON.parse(fs.readFileSync(0, "utf8"));
      const updated = state.__expectedRevision === JSON.parse(snapshot).__storageRevision;
      if (updated) fs.writeFileSync("state.json", JSON.stringify(state));
      process.stdout.write(JSON.stringify({ updated }));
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
  function run(storagePath, mode = "file", conflict = false) {
    const report = { id: "My Report", projectId: "My Project", fileName: "file.pdf", checksum, storagePath };
    fs.writeFileSync(statePath, JSON.stringify({ reports: [report], __storageRevision: "old" }));
    fs.writeFileSync(uploaded, "");
    const result = spawnSync(process.execPath, [cli], {
      cwd: temp, encoding: "utf8",
      env: {
        PRISMATICA_DATA_FILE: statePath, PRISMATICA_STORAGE_MODE: mode, CONFLICT: conflict ? "1" : "",
        PRISMATICA_S3_ENDPOINT: "https://unused.invalid", PRISMATICA_S3_BUCKET: "unused",
        PRISMATICA_S3_ACCESS_KEY: "unused", PRISMATICA_S3_SECRET_KEY: "unused"
      }
    });
    assert.equal(result.status, conflict ? 1 : 0, result.stderr);
    if (conflict) assert.match(result.stderr, /workspace changed during backfill/i);
    return JSON.parse(fs.readFileSync(statePath)).reports;
  }
  for (const mode of ["file", "postgres"]) {
    assert.equal(run(local, mode)[0].storagePath, objectKey);
    assert.equal(fs.readFileSync(uploaded, "utf8").trim(), objectKey);
    assert.deepEqual(run(local, mode, true), [], "a concurrent deletion must survive the backfill");
  }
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
