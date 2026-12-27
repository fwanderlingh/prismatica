import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execute = promisify(execFile);
const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-schema-'));
const db = path.join(temp, 'db');
const local = { HOME: temp, PATH: process.env.PATH };
const pgCtl = (...args) => execFileSync(path.join(bin, 'pg_ctl'), ['-D', db, ...args], { env: local });
let started = false;

async function checkDatabase(database) {
  const connectionString = `postgresql://schema-test@localhost/${database}?host=${encodeURIComponent(temp)}`;
  const env = { ...local, DATABASE_URL: connectionString, PRISMATICA_STORAGE_MODE: 'postgres' };
  const initialize = () => execute(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root, env });
  // The standalone command exercises the same queries as the application.
  const cli = async (action, data) => {
    const command = execute(process.execPath, ['scripts/postgres-state-io.mjs', action], { cwd: root, env });
    command.child.stdin.end(JSON.stringify(data));
    const { stdout } = await command;
    return JSON.parse(stdout || 'null');
  };
  const client = new Client({ connectionString });
  await client.connect();
  try {
    if (database === 'postgres') {
      await client.query('CREATE DATABASE legacy');
      // Requests against an unprovisioned database must not silently create tables.
      await assert.rejects(cli('read-auth-config'));
      await assert.rejects(cli('read-session-account', { userId: 'absent', excludedUserIds: [] }));
      const tables = await client.query("SELECT to_regclass('app_users') AS users, to_regclass('auth_settings') AS settings");
      assert.deepEqual(tables.rows[0], { users: null, settings: null });
      // Fail after creating the operational tables and verify that neither
      // their data nor the migration records survive an incomplete upgrade.
      await client.query(`
        CREATE FUNCTION interrupt_migration() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'Simulated migration failure'; END
        $$;
        CREATE EVENT TRIGGER interrupt_upgrade ON ddl_command_start
          WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION interrupt_migration();
      `);
      await assert.rejects(initialize(), /PostgreSQL schema initialization failed/);
      const rolledBack = await client.query(`
        SELECT to_regclass('prismatica_schema_migrations') AS migrations,
               to_regclass('website_visit_counter') AS counter, to_regclass('auth_settings') AS settings
      `);
      assert.deepEqual(rolledBack.rows[0], { migrations: null, counter: null, settings: null });
      await client.query('DROP EVENT TRIGGER interrupt_upgrade; DROP FUNCTION interrupt_migration()');
    } else {
      // Simulate an existing installation before profile and review migrations.
      await client.query(`
        CREATE TABLE auth_settings (
          id smallint PRIMARY KEY, registration_enabled boolean NOT NULL, updated_at timestamptz DEFAULT now()
        );
        INSERT INTO auth_settings (id, registration_enabled) VALUES (1, false);
        CREATE TABLE app_users (
          id text PRIMARY KEY, name text, email text UNIQUE, is_admin boolean, initials text,
          organization text, title text, timezone text, avatar_color text, website_theme text,
          password_hash text, password_salt text, created_at timestamptz, updated_at timestamptz
        );
        INSERT INTO app_users (id, name, email, is_admin) VALUES ('old', 'Original', 'old@example.test', true);
        CREATE TABLE review_studies (
          id text PRIMARY KEY, project_id text, import_batch_id text, position integer, payload jsonb
        );
        INSERT INTO review_studies VALUES ('old-study', 'old-review', NULL, 0, '{"title":"Original title"}');
      `);
    }

    // Two application processes may start together during a deployment.
    await Promise.all([initialize(), initialize()]);
    const migrations = () => client.query('SELECT name, applied_at FROM prismatica_schema_migrations ORDER BY name');
    const applied = await migrations();
    assert.ok(applied.rowCount > 0);
    assert.ok(applied.rows.some(row => row.name === 'project_access.sql'));
    assert.ok(applied.rows.some(row => row.name === 'review_notification_duration.sql'));
    const indexes = await client.query(`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
        AND (indexname LIKE '%_project_position_idx' OR indexname = 'workflow_events_entity_idx')
    `);
    assert.equal(indexes.rowCount, 9, 'the project access indexes are installed on fresh and upgraded databases');
    const missing = await client.query(`SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NULL`, [[
      'app_users', 'auth_settings', 'review_studies', 'pdf_deletion_queue',
      'website_maintenance', 'website_user_presence', 'website_visit_counter'
    ]]);
    assert.deepEqual(missing.rows, [], 'initialization must provision the application and operational tables');
    await client.query(`
      ALTER DATABASE ${database} SET lock_timeout = '2s';
      CREATE FUNCTION forbid_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'Unexpected schema change: %', tg_tag; END
      $$;
      CREATE EVENT TRIGGER reject_ddl ON ddl_command_start EXECUTE FUNCTION forbid_ddl();
    `);
    // This rejects even CREATE TABLE IF NOT EXISTS or ADD COLUMN IF NOT EXISTS
    // on an up-to-date database, which can still require exclusive locks.
    await initialize();
    assert.deepEqual((await migrations()).rows, applied.rows, 'restarting must not reapply any migrations');
    if (database === 'legacy') {
      const state = await cli('read');
      assert.equal(state.authSettings.registrationEnabled, false);
      assert.equal(state.authSettings.transactionalEmailEnabled, false);
      assert.equal(state.users[0].name, 'Original');
      assert.equal(state.users[0].websitePalette, 'teal');
      assert.equal(state.reviewSettings.notificationDurationSeconds, 5);
      assert.ok(!('notificationDurationSeconds' in state.users[0]));
      assert.deepEqual(state.users[0].emailAuth, {});
      assert.equal(state.studies[0].title, 'Original title');
      return;
    }

    const user = {
      id: 'admin', name: 'Owner', initials: 'O', isAdmin: true, email: 'owner@example.test',
      organization: 'Test', title: 'Reviewer', timezone: 'UTC', avatarColor: '#000',
      passwordHash: 'test-hash', passwordSalt: 'test-salt'
    };
    const project = {
      id: 'review', title: 'Review', ownerId: user.id, ownerIds: [user.id], memberIds: [user.id],
      organization: 'Test', protocolId: '', maybePolicy: 'advance_to_full_text', lastEvent: '',
      description: '', status: 'active', stage: 'title_abstract', createdAt: '', updatedAt: '', dueDate: ''
    };
    const study = {
      id: 'study', projectId: project.id, title: 'Study', abstract: 'Abstract', journal: 'Journal',
      year: 2026, doi: '', source: 'Test', stage: 'title_abstract'
    };
    assert.equal((await cli('write', { users: [user], projects: [project], studies: [study] })).updated, true);

    // Keep an unrelated reader active during the exact paths that once blocked
    // on review_studies. The CLI opens a separate connection for each call.
    await client.query('BEGIN; LOCK TABLE review_studies IN ACCESS SHARE MODE');
    const viewer = { userId: user.id, excludedUserIds: [] };
    assert.equal((await cli('read-auth-config')).registrationEnabled, true);
    assert.equal((await cli('read-login-account', { email: user.email, excludedUserIds: [] })).account.id, user.id);
    assert.equal((await cli('read-session-account', viewer)).account.isAdmin, true);
    assert.equal((await cli('read-workspace-state', viewer)).state.studies[0].title, study.title);
    assert.equal((await cli('read-import-state', { projectId: project.id })).state.projects[0].id, project.id);
    const { state, revision } = await cli('read-screening-state', { projectId: project.id, ...viewer });
    assert.equal(state.studies[0].id, study.id);
    const checkout = { projectId: project.id, userId: user.id, studyId: study.id, stage: study.stage };
    const decision = { id: 'vote', ...checkout, decisionValue: 'include', isCurrent: true };
    assert.equal((await cli('write-screening-patch', {
      userId: user.id, projectId: project.id, revision, screeningCheckouts: [checkout],
      changes: { decisions: { upserts: [decision], deleteIds: [] } }
    })).updated, true);
    const saved = await cli('read');
    assert.deepEqual(saved.screeningCheckouts, [checkout]);
    assert.deepEqual(saved.decisions, [decision]);
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

try {
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'schema-test', '--no-locale'], { env: local });
  pgCtl('-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start');
  started = true;
  await checkDatabase('postgres');
  await checkDatabase('legacy');
  console.log('Schema checks passed for fresh and legacy databases, rollback, concurrent starts and requests without DDL.');
} finally {
  if (started) pgCtl('-m', 'immediate', '-w', 'stop');
  fs.rmSync(temp, { recursive: true, force: true });
}
