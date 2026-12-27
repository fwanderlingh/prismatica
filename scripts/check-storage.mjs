import assert from 'node:assert/strict';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const { Pool } = require('pg');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-storage-test-'));
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const originalEnv = { ...process.env };
const originalConnect = Pool.prototype.connect;
let postgresState;
try {
  const out = path.join(temp, 'out');
  const config = path.join(temp, 'tsconfig.json');
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: {
    target: 'ES2020', module: 'Node16', moduleResolution: 'Node16', esModuleInterop: true,
    skipLibCheck: true, noEmitOnError: true, types: ['node'], typeRoots: [path.join(root, 'node_modules/@types')],
    rootDir: root, outDir: out, paths: { '@/*': [path.join(root, '*')] }
  }, files: [path.join(root, 'lib/serverStore.ts')] }));
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', config], { stdio: 'inherit' });
  copyPostgresQueries(out);
  Module._resolveFilename = function (request, parent, ...args) {
    if (request.startsWith('@/')) request = path.join(out, request.slice(2));
    return originalResolve.call(this, request, { ...parent, paths: [...(parent?.paths ?? []), path.join(root, 'node_modules')] }, ...args);
  };
  const sdk = require('@aws-sdk/client-s3');
  const queries = [];
  let failListing = false;
  Module._load = function (request, parent, ...args) {
    if (request === '@aws-sdk/client-s3') return { ...sdk, S3Client: class {
      async send(command) {
        assert.ok(command instanceof sdk.ListObjectsV2Command, 'Inventory must not download PDFs');
        queries.push(command.input);
        if (failListing) throw new Error('Storage unavailable');
        return command.input.ContinuationToken
          ? { IsTruncated: false, Contents: [{ Key: 'reports/review-b/b.pdf', Size: 500 }, { Key: 'reports/deleted/c.pdf', Size: 25 }] }
          : { IsTruncated: true, NextContinuationToken: 'page-two', Contents: [{ Key: 'reports/review-a/a.pdf', Size: 1000 }, { Key: 'reports/review-a/', Size: 0 }] };
      }
    } };
    return originalLoad.call(this, request, parent, ...args);
  };
  Object.assign(process.env, {
    PRISMATICA_STORAGE_MODE: 'file', PRISMATICA_USERS_SYNC_POSTGRES: 'false',
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'local', PRISMATICA_DATA_FILE: path.join(temp, 'data/state.json'),
    PRISMATICA_ADMIN_EMAIL: 'storage-admin@example.test', PRISMATICA_ADMIN_PASSWORD: 'isolated-storage-password',
    PRISMATICA_S3_ENDPOINT: 'http://example.test', PRISMATICA_S3_BUCKET: 'test',
    PRISMATICA_S3_ACCESS_KEY: 'test', PRISMATICA_S3_SECRET_KEY: 'test'
  });
  const { collectStorageInfo } = require(path.join(out, 'lib/storageInfo.js'));
  const projects = [{ id: 'review-a', title: 'Review A' }, { id: 'review-b', title: 'Review B' }, { id: 'empty', title: 'Empty' }];
  let result = await collectStorageInfo(projects, process.env.PRISMATICA_DATA_FILE);
  assert.equal(result.total.bytes, 0);
  assert.equal(result.reviews.length, 3);
  assert.ok(result.disk.totalBytes > 0, 'Disk capacity is available before the first upload');
  for (const [name, size] of [['review-a/a.pdf', 400], ['review-a/old.pdf', 200], ['review-b/nested/b.pdf', 50], ['deleted/x.pdf', 70], ['orphan.pdf', 99]]) {
    const target = path.join(temp, 'data/pdfs', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.alloc(size));
  }
  fs.writeFileSync(path.join(temp, 'outside.pdf'), Buffer.alloc(1000));
  fs.symlinkSync(path.join(temp, 'outside.pdf'), path.join(temp, 'data/pdfs/review-a/link.pdf'));
  result = await collectStorageInfo(projects, process.env.PRISMATICA_DATA_FILE);
  assert.equal(result.total.bytes, 819);
  assert.equal(result.total.files, 5);
  assert.equal(result.reviews[0].bytes, 600);
  assert.equal(result.reviews[1].bytes, 50);
  assert.equal(result.unassigned.bytes, 169);
  assert.equal(result.reviews[2].bytes, 0);
  const disk = fs.statfsSync(path.join(temp, 'data/pdfs'));
  assert.equal(result.disk.totalBytes, disk.blocks * disk.bsize);

  process.env.PRISMATICA_OBJECT_STORAGE_PROVIDER = 'minio';
  result = await collectStorageInfo(projects, process.env.PRISMATICA_DATA_FILE);
  assert.equal(result.total.bytes, 2344);
  assert.equal(result.total.localBytes, 819);
  assert.equal(result.total.objectBytes, 1525);
  assert.equal(result.total.files, 8);
  assert.equal(result.reviews[0].bytes, 1600);
  assert.equal(result.reviews[1].bytes, 550);
  assert.equal(result.unassigned.bytes, 194);
  assert.equal(queries.length, 2);
  assert.equal(queries[0].Prefix, 'reports/');
  assert.equal(queries[1].ContinuationToken, 'page-two');
  assert.equal(result.reviews.reduce((sum, review) => sum + review.bytes, result.unassigned.bytes), result.total.bytes);
  failListing = true;
  await assert.rejects(collectStorageInfo(projects, process.env.PRISMATICA_DATA_FILE), /Storage unavailable/);

  // Authorization is checked before any storage inventory. All state is temporary.
  process.env.PRISMATICA_OBJECT_STORAGE_PROVIDER = 'local';
  postgresState = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  const seeds = require(path.join(out, 'lib/prismaData.js'));
  const admin = { id: 'admin-root', name: 'Admin', email: 'storage-admin@example.test', isAdmin: true, passwordHash: 'test', passwordSalt: 'test' };
  fs.writeFileSync(process.env.PRISMATICA_DATA_FILE, JSON.stringify({
    version: 1, users: [admin, { ...admin, id: 'reviewer', isAdmin: false, email: 'reviewer@example.test' }],
    projects: projects.map(project => ({ ...seeds.reviewProjects[0], ...project, ownerId: admin.id, ownerIds: [admin.id], memberIds: [] })),
    studies: [], reports: [], imports: [], decisions: [], events: [], dedupCandidates: []
  }));
  await assert.rejects(store.getStorageInfoForAdmin('unknown'), error => error.status === 401);
  await assert.rejects(store.getStorageInfoForAdmin('reviewer'), error => error.status === 403);
  result = await store.getStorageInfoForAdmin(admin.id);
  assert.equal(result.total.bytes, 819);

  process.env.PRISMATICA_STORAGE_MODE = 'postgres';
  process.env.DATABASE_URL = `postgresql://storage-test@localhost/postgres?host=${encodeURIComponent(temp)}`;
  const runPostgresStateIo = postgresState.runPostgresStateIo;
  const account = {
    ...admin, passwordSalt: 'isolated-storage-salt',
    passwordHash: crypto.scryptSync('isolated-storage-password', 'isolated-storage-salt', 64).toString('hex'),
    emailAuth: {}
  };
  for (const [label, latest, error] of [
    ['password reset', { ...account, passwordHash: 'changed-hash' }, /incorrect/],
    ['session revocation', { ...account, emailAuth: { sessionVersion: 'rotated' } }, /incorrect/],
    ['account deletion', null, /incorrect/],
    ['verification required', { ...account, emailAuth: { verificationRequired: true } }, /Confirm your email/]
  ]) {
    let loginReads = 0;
    postgresState.runPostgresStateIo = async action => {
      assert.equal(action, 'read-login-account', 'login must only inspect the submitted account');
      return { ready: true, transactionalEmailEnabled: true, account: loginReads++ === 0 ? account : latest };
    };
    await assert.rejects(() => store.loginUser(admin.email, 'isolated-storage-password'), error,
      `${label} during password verification prevents login`);
    assert.equal(loginReads, 2, 'successful password verification must recheck the account before issuing a session');
  }
  postgresState.runPostgresStateIo = runPostgresStateIo;

  const secret = 'sensitive-database-output-marker';
  const releases = [];
  Pool.prototype.connect = async () => ({
    async query() { throw Object.assign(new Error(secret), { code: '42P01', detail: secret }); },
    release(discard) { releases.push(discard); }
  });
  await assert.rejects(() => store.getReportsForProjectForUser(admin.id, 'review-a'), error => {
    assert.equal(error.message, 'PostgreSQL state operation read-project-reports failed (database code 42P01).');
    assert.ok(!require('node:util').inspect(error).includes(secret), 'database diagnostics must not be logged with errors');
    return true;
  });
  assert.deepEqual(releases, [true], 'failed transactions discard the checked-out client');
  console.log('Storage checks passed for local and object inventory, authorization and redacted PostgreSQL failures.');
} finally {
  Pool.prototype.connect = originalConnect;
  await postgresState?.closePostgresStatePool();
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(temp, { recursive: true, force: true });
}
