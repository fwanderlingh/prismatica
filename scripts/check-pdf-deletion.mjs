import assert from 'node:assert/strict';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { S3Client, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-delete-pdf-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
const originalSend = S3Client.prototype.send;
let client;
let pgCtl;
let started = false;

let postgresState;
try {
  const out = path.join(temp, 'out');
  const config = path.join(temp, 'tsconfig.json');
  fs.writeFileSync(config, JSON.stringify({
    compilerOptions: {
      target: 'ES2020', module: 'Node16', moduleResolution: 'Node16', esModuleInterop: true,
      skipLibCheck: true, types: ['node'], typeRoots: [path.join(root, 'node_modules/@types')],
      rootDir: root, outDir: out, paths: { '@/*': [path.join(root, '*')] }
    },
    files: [path.join(root, 'lib/serverStore.ts')]
  }));
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', config], { stdio: 'inherit' });
  copyPostgresQueries(out);
  Module._resolveFilename = function (request, parent, ...args) {
    if (request.startsWith('@/')) request = path.join(out, request.slice(2));
    return originalResolve.call(this, request, { ...parent, paths: [...(parent?.paths ?? []), path.join(root, 'node_modules')] }, ...args);
  };

  // Only accept connections on this test's private Unix socket.
  const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  pgCtl = path.join(bin, 'pg_ctl');
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'pdf-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://pdf-test@localhost/postgres?host=${encodeURIComponent(temp)}`,
    PRISMATICA_STORAGE_MODE: 'postgres', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'minio', PRISMATICA_PDF_LOCAL_FALLBACK: 'true',
    PRISMATICA_S3_ENDPOINT: 'http://unused.invalid', PRISMATICA_S3_BUCKET: 'test',
    PRISMATICA_S3_ACCESS_KEY: 'test', PRISMATICA_S3_SECRET_KEY: 'test'
  });
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  client = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
  await client.connect();

  const objects = new Map();
  const deletes = [];
  let onDelete;
  S3Client.prototype.send = async function (command) {
    const { Key, Body } = command.input;
    if (command instanceof PutObjectCommand) {
      objects.set(Key, Buffer.from(Body));
      return {};
    }
    if (command instanceof DeleteObjectCommand) {
      deletes.push(Key);
      await onDelete?.(Key);
      objects.delete(Key);
      return {};
    }
    if (!objects.has(Key)) throw Object.assign(new Error('Missing PDF'), { name: 'NoSuchKey' });
    if (command instanceof HeadObjectCommand) return {};
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => objects.get(Key) } };
    assert.fail(`Unexpected S3 command: ${command.constructor.name}`);
  };

  postgresState = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  const seeds = require(path.join(out, 'lib/prismaData.js'));
  const admin = {
    id: 'admin-root', name: 'Admin', email: 'admin@example.test', isAdmin: true,
    initials: 'AD', organization: 'Test', title: 'Reviewer', timezone: 'UTC', avatarColor: '#000',
    passwordHash: 'test', passwordSalt: 'test'
  };
  const outsider = { ...admin, id: 'other-user', email: 'other@example.test', isAdmin: false };
  const project = { ...seeds.reviewProjects[0], id: 'review', ownerId: admin.id, ownerIds: [admin.id], memberIds: [] };
  const study = { ...seeds.screeningStudies[0], id: 'study', projectId: project.id, stage: 'full_text' };
  const report = {
    id: 'report', projectId: project.id, studyId: study.id, title: study.title, citation: 'Test citation',
    retrievalStatus: 'not_sought', notes: 0, isPdfValidated: false, validationNotes: []
  };
  const fixture = {
    users: [admin, outsider], projects: [project, { ...project, id: 'other' }], studies: [study], reports: [report]
  };
  assert.equal((await postgresState.runPostgresStateIo('write', fixture)).updated, true);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const upload = async () => (await store.uploadReportPdfForUser(admin.id, project.id, report.id, {
    fileName: 'test.pdf', mimeType: 'application/pdf', size: pdf.length, contentBase64: pdf.toString('base64')
  })).reports[0];
  const remove = ({ checksum, storagePath }, userId = admin.id) =>
    store.deleteReportPdfForUser(userId, project.id, report.id, checksum, storagePath);
  const download = () => store.getReportPdfForUser(admin.id, project.id, report.id);
  const readReport = async () => (await client.query(
    'SELECT storage_path, checksum, payload FROM review_reports WHERE id = $1', [report.id]
  )).rows[0];
  const deletionEvents = async () => (await client.query(
    "SELECT id FROM workflow_events WHERE entity = $1 AND payload->>'action' LIKE 'Deleted PDF%'", [report.id]
  )).rowCount;
  const pendingJobs = async () => (await client.query('SELECT id FROM pdf_deletion_queue')).rowCount;

  const uploaded = await upload();
  assert.deepEqual(objects.get(uploaded.storagePath), pdf);
  await assert.rejects(remove(uploaded, outsider.id), { status: 403 });
  await assert.rejects(remove({ ...uploaded, checksum: '0'.repeat(64) }), { status: 409 });
  assert.equal(deletes.length, 0, 'unauthorized and stale requests never touch the object');

  // Force a failure at COMMIT, after all metadata and event changes are staged.
  await client.query(`
    CREATE FUNCTION fail_detach() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'simulated failure committing PDF removal';
    END $$;
    CREATE CONSTRAINT TRIGGER fail_detach AFTER INSERT OR UPDATE ON review_reports
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (COALESCE(NEW.storage_path, '') = '') EXECUTE FUNCTION fail_detach();
  `);
  await assert.rejects(remove(uploaded));
  await client.query('DROP TRIGGER fail_detach ON review_reports');
  assert.equal(deletes.length, 0, 'a rolled-back database transaction must leave the PDF intact');
  assert.equal(await pendingJobs(), 0, 'cleanup must roll back with the metadata change');
  await store.retryPendingPdfDeletions();
  assert.equal(deletes.length, 0);
  assert.equal((await readReport()).storage_path, uploaded.storagePath);
  assert.equal(await deletionEvents(), 0);
  assert.deepEqual((await download()).buffer, pdf);

  // Another connection can commit unrelated work while MinIO handles deletion.
  let atDelete;
  let jobsAtDelete;
  onDelete = async () => {
    atDelete = await readReport();
    jobsAtDelete = await pendingJobs();
    await client.query("UPDATE review_projects SET title = 'Concurrent change' WHERE id = 'other'");
  };
  const result = await remove(uploaded);
  onDelete = undefined;
  assert.ok(!result.reports[0].storagePath && !result.reports[0].checksum);
  assert.deepEqual(deletes, [uploaded.storagePath]);
  assert.equal(objects.has(uploaded.storagePath), false);
  assert.equal(jobsAtDelete, 1, 'cleanup must be durably queued before removing the object');
  assert.equal(await pendingJobs(), 0);
  for (const row of [atDelete, await readReport()]) {
    assert.ok(!row.storage_path && !row.checksum, 'metadata must be detached before MinIO deletion');
    assert.ok(!row.payload.storagePath && !row.payload.checksum, 'JSON fallback must also be detached');
  }
  assert.equal((await client.query("SELECT title FROM review_projects WHERE id = 'other'")).rows[0].title, 'Concurrent change');
  assert.equal(await deletionEvents(), 1);
  await assert.rejects(download(), { status: 404 });

  // Temporary object storage failure leaves a retryable cleanup job, never a
  // downloadable report or an instruction to repeat the committed deletion.
  const retryable = await upload();
  onDelete = async () => { throw new Error('Simulated object storage outage'); };
  const detached = await remove(retryable);
  onDelete = undefined;
  assert.match(detached.message, /cleanup.*pending/i);
  assert.equal(objects.has(retryable.storagePath), true);
  assert.equal(await pendingJobs(), 1);
  assert.ok(!(await readReport()).storage_path);
  await assert.rejects(download(), { status: 404 });
  await store.retryPendingPdfDeletions();
  assert.equal(objects.has(retryable.storagePath), false);
  assert.equal(await pendingJobs(), 0);
  const deletedCount = deletes.length;
  await store.retryPendingPdfDeletions();
  assert.equal(deletes.length, deletedCount, 'successful cleanup retires its job');
  assert.equal(await deletionEvents(), 2, 'retrying cleanup must not duplicate the deletion event');

  // Re-upload identical bytes before the original delete completes. A distinct
  // version key protects the new upload during both cleanup and a stale DELETE.
  const old = await upload();
  let replacement;
  onDelete = async () => {
    onDelete = undefined;
    replacement = await upload();
  };
  await remove(old);
  assert.equal(replacement.checksum, old.checksum);
  assert.notEqual(replacement.storagePath, old.storagePath);
  assert.equal(objects.has(old.storagePath), false);
  await assert.rejects(remove(old), { status: 409 });
  assert.equal((await readReport()).storage_path, replacement.storagePath);
  assert.deepEqual((await download()).buffer, pdf);

  // A direct replacement queues the previous version in the same commit.
  // A scheduled retry must preserve the newer, byte-identical attachment.
  const previous = replacement;
  onDelete = async () => { throw new Error('Temporary cleanup failure after replacement'); };
  replacement = await upload();
  onDelete = undefined;
  assert.notEqual(replacement.storagePath, previous.storagePath);
  assert.equal(await pendingJobs(), 1);
  assert.equal((await readReport()).storage_path, replacement.storagePath);
  await store.retryPendingPdfDeletions(true);
  assert.equal(await pendingJobs(), 1, 'scheduled cleanup observes the retry delay');
  await client.query("UPDATE pdf_deletion_queue SET last_attempt = NOW() - INTERVAL '2 minutes'");
  await store.retryPendingPdfDeletions(true);
  assert.equal(await pendingJobs(), 0);
  assert.equal(objects.has(previous.storagePath), false);
  assert.deepEqual((await download()).buffer, pdf);

  // A pre-upgrade upload may have both a deterministic key and a migration
  // copy on local disk. Deleting it must clean up both locations.
  const legacyName = `${report.id}-${replacement.checksum}.pdf`;
  const legacyKey = `reports/${project.id}/${legacyName}`;
  const localFile = path.join(temp, 'pdfs', project.id, legacyName);
  fs.mkdirSync(path.dirname(localFile), { recursive: true });
  fs.writeFileSync(localFile, pdf);
  objects.delete(replacement.storagePath);
  objects.set(legacyKey, pdf);
  await client.query(`
    UPDATE review_reports SET storage_path = $1, payload = jsonb_set(payload, '{storagePath}', to_jsonb($1::text))
    WHERE id = $2`, [legacyKey, report.id]);
  await remove({ ...replacement, storagePath: legacyKey });
  assert.equal(objects.has(legacyKey), false);
  assert.equal(fs.existsSync(localFile), false);
  await assert.rejects(download(), { status: 404 });
  console.log('PDF deletion checks passed: authorization, stale versions, rollback, concurrent edits, retries, identical re-uploads and legacy fallback cleanup.');
} finally {
  await postgresState?.closePostgresStatePool();
  Module._resolveFilename = originalResolve;
  S3Client.prototype.send = originalSend;
  if (client) await client.end();
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
