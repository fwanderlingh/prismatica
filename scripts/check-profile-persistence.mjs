import assert from 'node:assert/strict';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';
import { execFileSync } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-profile-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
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
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'profile-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://profile-test@localhost/postgres?host=${encodeURIComponent(temp)}`,
    PRISMATICA_STORAGE_MODE: 'postgres', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'local'
  });
  client = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
  await client.connect();
  // Upgrade a legacy users-only installation before any account request.
  await client.query(fs.readFileSync(path.join(root, 'db/users_preferences.sql'), 'utf8'));
  await client.query('ALTER TABLE app_users DROP COLUMN website_palette');
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  await client.query('SELECT website_palette FROM app_users LIMIT 0');

  const seeds = require(path.join(out, 'lib/prismaData.js'));
  const password = 'original-test-password';
  const passwordSalt = 'profile-test-salt';
  const reviewer = {
    id: 'reviewer', name: 'Test Reviewer', email: 'reviewer@example.test', isAdmin: false,
    initials: 'TR', organization: 'Test', title: 'Reviewer', timezone: 'UTC', avatarColor: '#000',
    websiteTheme: 'system', websitePalette: 'teal', websiteWidth: 'limited',
    passwordSalt, passwordHash: scryptSync(password, passwordSalt, 64).toString('hex'),
    emailAuth: {
      sessionVersion: 'original', verifiedAt: '2025-01-01T00:00:00.000Z',
      'password-reset': { tokenHash: 'reset' }, verification: { tokenHash: 'verify' }
    }
  };
  const admin = { ...reviewer, id: 'admin-root', email: 'admin@example.test', isAdmin: true };
  const project = { ...seeds.reviewProjects[0], id: 'review', ownerId: admin.id, ownerIds: [admin.id], memberIds: [reviewer.id] };
  const fixture = {
    users: [admin, reviewer], projects: [project, { ...project, id: 'private', memberIds: [] }],
    studies: [{ ...seeds.screeningStudies[0], id: 'study', projectId: project.id }]
  };
  postgresState = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  await client.query("ALTER DATABASE postgres SET lock_timeout = '2s'");
  assert.equal((await postgresState.runPostgresStateIo('write', fixture)).updated, true);
  const originalSession = { version: 'original', isAdmin: false };
  assert.deepEqual(await store.getUserSessionState(reviewer.id), originalSession);
  const readUser = async (id = reviewer.id) => (await client.query(
    'SELECT xmin::text AS revision, * FROM app_users WHERE id = $1', [id]
  )).rows[0];
  assert.equal((await readUser()).website_palette, 'teal');
  assert.ok(!('notification_duration_seconds' in await readUser()), 'new installations have no per-user duration column');
  const staleSnapshot = await postgresState.runPostgresStateIo('read');
  await client.query("ALTER TABLE app_users ADD CONSTRAINT test_title CHECK (title <> 'Rejected')");

  // Hold unrelated tables unavailable throughout the edits. Any whole-state read,
  // rewrite or TRUNCATE will hit the short lock timeout, even on an empty table.
  await client.query(`
    BEGIN;
    LOCK TABLE auth_settings IN SHARE MODE;
    DO $$
    DECLARE rel text;
    BEGIN
      FOR rel IN SELECT tablename FROM pg_tables
        WHERE schemaname = 'public' AND tablename NOT IN ('app_users', 'auth_settings') LOOP
        EXECUTE format('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', rel);
      END LOOP;
    END $$;
  `);
  const peer = await readUser(admin.id);
  const update = (patch) => store.updateCurrentUserForUser(reviewer.id, patch);
  assert.deepEqual(await store.getUserSessionState(reviewer.id), originalSession);
  const theme = await update({ websiteTheme: 'dark' });
  assert.deepEqual(Object.keys(theme), ['currentUser']);
  assert.equal(theme.currentUser.websiteTheme, 'dark');
  const afterTheme = await readUser();
  assert.deepEqual(await update({}), theme);
  assert.deepEqual(await readUser(), afterTheme, 'an empty patch must not create another row version');
  const [palette, width] = await Promise.all([
    update({ websitePalette: 'coffee' }), update({ websiteWidth: 'full' })
  ]);
  assert.equal(palette.currentUser.websitePalette, 'coffee');
  assert.equal(width.currentUser.websiteWidth, 'full');
  assert.ok(!('notificationDurationSeconds' in (await update({ notificationDurationSeconds: 0 })).currentUser));
  assert.deepEqual(await readUser(admin.id), peer);
  const { currentUser } = await update({ name: ' Ada Lovelace ', organization: ' Lab ', title: ' Lead ' });
  assert.equal(currentUser.initials, 'AL');
  for (const key of ['emailAuth', 'passwordHash', 'passwordSalt']) assert.equal(key in currentUser, false);
  const profile = await readUser();
  assert.deepEqual([profile.name, profile.organization, profile.title, profile.initials], ['Ada Lovelace', 'Lab', 'Lead', 'AL']);
  assert.deepEqual([profile.website_theme, profile.website_palette, profile.website_width], ['dark', 'coffee', 'full']);
  assert.ok(!('notificationDurationSeconds' in currentUser));
  assert.deepEqual(profile.email_auth, reviewer.emailAuth);
  assert.equal(profile.password_hash, reviewer.passwordHash);
  assert.equal(profile.password_salt, passwordSalt);

  const newPassword = 'replacement-test-password';
  await assert.rejects(store.updateCurrentUserForUser('missing', { websiteTheme: 'dark' }), { status: 401 });
  await assert.rejects(update({ name: ' ' }), { status: 400 });
  await assert.rejects(update({ currentPassword: password, newPassword: 'short' }), { status: 400 });
  await assert.rejects(update({ title: 'Changed', currentPassword: 'wrong', newPassword }), { status: 403 });
  await assert.rejects(update({ title: 'Rejected' }), {
    message: 'PostgreSQL profile operation failed (23514).'
  }, 'a constraint failure must not log the account row or credentials');
  assert.deepEqual(await readUser(), profile, 'rejected edits must leave the entire row unchanged');

  // Only one change can use the original credentials, even when two requests race.
  const attempts = await Promise.allSettled([
    update({ currentPassword: password, newPassword }), update({ currentPassword: password, newPassword })
  ]);
  assert.deepEqual(attempts.filter(result => result.status === 'fulfilled').map(result => result.value), [{ currentUser }]);
  assert.ok([401, 403].includes(attempts.find(result => result.status === 'rejected').reason.status));
  const changed = await readUser();
  assert.notEqual(changed.password_salt, passwordSalt);
  assert.deepEqual(await readUser(admin.id), peer, 'other users must retain their original row versions');
  const session = await store.getUserSessionState(reviewer.id);
  assert.ok(session.version && session.version !== reviewer.emailAuth.sessionVersion);
  assert.deepEqual(changed.email_auth, { sessionVersion: session.version, verifiedAt: reviewer.emailAuth.verifiedAt });
  await client.query('COMMIT');

  // Older workflow actions still replace the whole state. Their stale snapshots
  // must never roll back a direct account update.
  const staleWrite = await postgresState.runPostgresStateIo('write', {
    ...staleSnapshot, __expectedRevision: staleSnapshot.__storageRevision
  });
  assert.equal(staleWrite.updated, false);
  assert.deepEqual(await readUser(), changed);
  await assert.rejects(() => store.loginUser(reviewer.email, password), { status: 401 });
  assert.deepEqual((await store.loginUser(reviewer.email, newPassword)).currentUser, currentUser);
  assert.equal((await store.getAppStateForUser(reviewer.id)).reviewSettings.notificationDurationSeconds, 5);
  console.log('PostgreSQL profile checks passed for preferences, profile edits, password rotation and isolated writes.');
} finally {
  await postgresState?.closePostgresStatePool();
  Module._resolveFilename = originalResolve;
  if (client) await client.end();
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
