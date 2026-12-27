import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-access-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
const ids = items => items.map(item => item.id).sort();
let pgCtl;
let sql;
let postgres;
let started = false;

async function whileLocked(statement, check) {
  await sql.query('BEGIN');
  try {
    await sql.query(statement);
    await check();
  } finally {
    await sql.query('ROLLBACK');
  }
}

try {
  // Compile the actual server store into an isolated directory and run a
  // private PostgreSQL server reachable only through its temporary socket.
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
  const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  pgCtl = path.join(bin, 'pg_ctl');
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'access-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://access-test@localhost/postgres?host=${encodeURIComponent(temp)}`,
    PRISMATICA_STORAGE_MODE: 'postgres', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'local', PRISMATICA_USERS_SYNC_POSTGRES: 'false'
  });
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  sql = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
  await sql.connect();
  await sql.query("ALTER DATABASE postgres SET lock_timeout = '1500ms'");

  postgres = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  const { reviewProjects, screeningStudies } = require(path.join(out, 'lib/prismaData.js'));
  const { runPostgresStateIo: run } = postgres;
  const member = 'reviewer';
  const users = ['admin-root', 'owner', 'co-owner', member, 'other-owner', 'outsider', 'former'].map(id => ({
    id, isAdmin: id === 'admin-root', name: `Name of ${id}`, initials: 'AB', organization: 'Lab', title: 'Reviewer',
    timezone: 'UTC', avatarColor: '#123456', email: `${id}@example.test`, websiteTheme: 'light',
    passwordHash: 'secret-hash', passwordSalt: 'secret-salt', emailAuth: { sessionVersion: `session-${id}` }
  }));
  const projects = ['alpha', 'bravo', 'charlie'].map((id, i) => {
    const ownerId = ['owner', 'other-owner', 'outsider'][i];
    return {
      ...reviewProjects[0], id, title: `Project ${id}`, ownerId,
      ownerIds: i === 0 ? [ownerId, 'co-owner'] : [ownerId], memberIds: i < 2 ? [member] : [],
      stage: 'screening', status: 'active', recordsTotal: 2, recordsScreened: 0, conflicts: 0,
      studiesIncluded: 0, abstractRequiredVotes: 2, blindMode: true, requireSequentialPhases: false
    };
  });
  const studies = projects.flatMap(({ id }) => ['title_abstract', 'full_text'].map((stage, index) => ({
    ...screeningStudies[0], id: `${id}-${stage}`, projectId: id, title: `${id} paper ${index}`, importItemId: index + 1, stage
  })));
  const reports = projects.map(({ id }) => {
    const fileName = `${id}.pdf`;
    const storagePath = path.join(temp, fileName);
    fs.writeFileSync(storagePath, `%PDF-1.4\n${id}\n%%EOF`);
    return {
      id: `${id}-report`, projectId: id, studyId: `${id}-full_text`, title: id, citation: `Report ${id}`,
      fileName, storagePath, mimeType: 'application/pdf', retrievalStatus: 'retrieved',
      isPdfValidated: false, validationNotes: [], notes: 0
    };
  });
  const events = projects.map(({ id }) => ({
    id: `${id}-event`, entity: id, action: `Created project ${id}`, actor: 'Owner', time: '2000-01-01T00:00:00Z'
  }));
  const target = { projectId: 'alpha', studyId: 'alpha-title_abstract' };
  const decision = {
    ...target, id: 'former-vote', stage: 'title_abstract', userId: 'former', userName: 'Former reviewer',
    decisionValue: 'include', isCurrent: true, createdAt: '2026-01-02T00:00:00Z'
  };
  assert.equal((await run('write', { users, projects, studies, reports, events, decisions: [decision] })).updated, true);

  const read = (userId = member) => run('read-screening-state', { projectId: 'alpha', userId, excludedUserIds: [] });
  const save = snapshot => run('write-screening-patch', {
    projectId: 'alpha', userId: member, sessionVersion: snapshot.sessionVersion, revision: snapshot.revision,
    changes: {}, events: [], screeningCheckouts: snapshot.state.screeningCheckouts
  });
  const checkout = (projectId, userId = member) => store.updateScreeningCheckoutForUser(userId, {
    projectId, studyId: `${projectId}-title_abstract`, action: 'acquire', checkoutId: `${projectId}-checkout`
  });
  const vote = (userId = member) => store.addScreeningDecisionForUser(userId, { ...target, decisionValue: 'include' });
  function checkScope(payload) {
    assert.deepEqual(ids(payload.projects), ['alpha']);
    assert.deepEqual(ids(payload.studies), ['alpha-full_text', 'alpha-title_abstract']);
    assert.deepEqual(ids(payload.users), ['co-owner', 'owner', member]);
    assert.ok(payload.reports.every(report => report.projectId === 'alpha'));
    assert.doesNotMatch(JSON.stringify(payload), /bravo|charlie|secret-hash|secret-salt|outsider@example|other-owner@example/);
  }

  // Upgraded installations can still have membership stored only in payload.
  await sql.query(`
    ALTER TABLE review_projects ALTER COLUMN owner_id DROP NOT NULL,
      ALTER COLUMN owner_ids DROP NOT NULL, ALTER COLUMN member_ids DROP NOT NULL;
    UPDATE review_projects SET owner_id = NULL, owner_ids = NULL, member_ids = NULL WHERE id = 'alpha';
  `);
  assert.deepEqual(ids((await store.getAppStateForUser(member)).projects), ['alpha', 'bravo']);
  assert.deepEqual(ids((await store.getAppStateForUser('co-owner')).projects), ['alpha']);
  const legacy = await read();
  checkScope(legacy.state);
  await sql.query("UPDATE app_users SET organization = 'New lab' WHERE id = 'co-owner'");
  assert.notEqual((await read()).revision, legacy.revision);
  await sql.query(`UPDATE review_projects SET owner_id = payload->>'ownerId',
    owner_ids = payload->'ownerIds', member_ids = payload->'memberIds' WHERE id = 'alpha'`);
  for (const studyId of ['missing-study', 'bravo-full_text']) {
    await sql.query("UPDATE review_reports SET study_id = $1 WHERE id = 'alpha-report'", [studyId]);
    assert.deepEqual(await store.getReportsForProjectForUser(member, 'alpha'), []);
    await assert.rejects(store.getReportPdfForUser(member, 'alpha', 'alpha-report'), { status: 404 });
  }
  await sql.query("UPDATE review_reports SET study_id = 'alpha-full_text' WHERE id = 'alpha-report'");
  await whileLocked('LOCK TABLE review_settings, review_decisions, workflow_events IN ACCESS EXCLUSIVE MODE', async () => {
    for (const id of ['admin-root', 'owner', 'co-owner', member]) {
      assert.equal(await store.canAccessProjectRoute('alpha', id), true, id);
      assert.deepEqual(ids(await store.getReportsForProjectForUser(id, 'alpha')), ['alpha-report']);
      const pdf = await store.getReportPdfForUser(id, 'alpha', 'alpha-report');
      assert.equal(pdf.buffer.toString(), '%PDF-1.4\nalpha\n%%EOF');
    }
    await assert.rejects(store.getReportPdfForUser(member, 'alpha', 'bravo-report'), { status: 404 });
  });
  await whileLocked('LOCK TABLE review_studies, review_reports, workflow_events IN ACCESS EXCLUSIVE MODE', async () => {
    assert.equal(await store.canAccessProjectRoute('alpha', member), true);
    for (const id of [null, 'missing', 'former', 'outsider']) {
      assert.equal(await store.canAccessProjectRoute('alpha', id), false, id);
    }
    assert.equal(await store.canAccessProjectRoute('missing-project', 'admin-root'), false);
    await assert.rejects(store.getReportPdfForUser(member, 'charlie', 'charlie-report'), { status: 403 });
    await assert.rejects(store.getReportsForProjectForUser('outsider', 'alpha'), { status: 403 });
    // Permission denial must happen before any study or event is read.
    for (const [userId, status] of [['former', 403], ['outsider', 403], ['missing', 401]]) {
      const denied = await read(userId);
      assert.equal(denied.status, status);
      assert.equal(denied.state, null);
      assert.ok(!denied.revision && !denied.sessionVersion);
    }
    await assert.rejects(checkout('alpha', 'outsider'), { status: 403 });
    await assert.rejects(vote('outsider'), { status: 403 });
    await assert.rejects(vote('missing'), { status: 401 });
    const stale = { id: member, version: 'stale-before-project-read' };
    assert.equal(await store.canAccessProjectRoute('alpha', stale), false);
    await assert.rejects(store.getReportPdfForUser(stale, 'alpha', 'alpha-report'), { status: 401 });
    await assert.rejects(checkout('alpha', stale), { status: 401 });
    await assert.rejects(vote(stale), { status: 401 });
  });
  const session = { id: member, version: 'session-reviewer' };
  const wrongStudy = { projectId: 'alpha', studyId: 'bravo-title_abstract' };
  await assert.rejects(store.updateScreeningCheckoutForUser(session, { ...wrongStudy, action: 'acquire' }), { status: 404 });
  await assert.rejects(store.addScreeningDecisionForUser(session, { ...wrongStudy, decisionValue: 'include' }), { status: 404 });
  await assert.rejects(store.updateReportForUser(session, 'alpha', 'bravo-report', { decisionValue: 'include' }), { status: 404 });
  const snapshot = await read();
  checkScope(snapshot.state);
  assert.deepEqual(ids(snapshot.state.events), ['alpha-event']);
  assert.equal(snapshot.sessionVersion, 'session-reviewer');
  assert.deepEqual(snapshot.formerContributorIds, ['former']);
  assert.deepEqual(ids(snapshot.state.decisions), ['former-vote']);
  const admin = await read('admin-root');
  assert.deepEqual(ids(admin.state.projects), ['alpha']);
  assert.deepEqual(ids(admin.state.users), ['admin-root', 'co-owner', 'owner', member]);
  assert.doesNotMatch(JSON.stringify(admin.state), /bravo|charlie|secret-hash|secret-salt/);

  // Changes to another account, project and citation cannot invalidate a vote.
  await sql.query(`
    UPDATE app_users SET organization = 'Another lab' WHERE id = 'outsider';
    UPDATE review_projects SET title = 'Updated elsewhere' WHERE id = 'bravo';
    UPDATE review_studies SET title = 'Updated elsewhere' WHERE project_id = 'charlie';
  `);
  assert.equal((await read()).revision, snapshot.revision);
  assert.equal((await save(snapshot)).updated, true);

  // The target project's revision cannot detect an ID already owned by a
  // different review. The upsert itself must refuse it and roll back the batch.
  const collision = await read();
  const original = collision.state.studies.find(item => item.id === target.studyId);
  const changed = { ...original, title: 'This change must be rolled back' };
  await assert.rejects(run('write-screening-patch', {
    projectId: 'alpha', userId: member, sessionVersion: collision.sessionVersion, revision: collision.revision,
    changes: { studies: { upserts: [changed, { ...changed, id: 'bravo-title_abstract' }], deleteIds: [] } },
    events: [], screeningCheckouts: []
  }), /PostgreSQL state operation write-screening-patch failed/);
  const unaffected = await sql.query('SELECT id, project_id, title FROM review_studies WHERE id = ANY($1::text[]) ORDER BY id',
    [[target.studyId, 'bravo-title_abstract']]);
  assert.deepEqual(unaffected.rows, [
    { id: target.studyId, project_id: 'alpha', title: original.title },
    { id: 'bravo-title_abstract', project_id: 'bravo', title: 'bravo paper 0' }
  ]);
  assert.equal((await read()).revision, collision.revision);

  const stale = await read();
  await sql.query("UPDATE review_studies SET title = 'Changed locally' WHERE id = 'alpha-title_abstract'");
  assert.equal((await save(stale)).updated, false, 'a stale edit within the project must still be rejected');

  await checkout('bravo');
  const otherCheckouts = async () => (await sql.query("SELECT payload FROM review_screening_checkouts WHERE project_id = 'bravo'")).rows[0].payload;
  const reserved = await otherCheckouts();
  assert.equal(reserved[0].checkoutId, 'bravo-checkout');
  // Only alpha's history should be pruned when an alpha vote is appended,
  // even if another project has more events than the current retention limit.
  await sql.query(`
    UPDATE review_settings SET audit_history_limit = 1;
    INSERT INTO workflow_events (id, entity, position, payload)
      SELECT 'bravo-extra', entity, 10, payload || '{"id":"bravo-extra"}' FROM workflow_events WHERE id = 'bravo-event';
  `);
  await whileLocked(`
    UPDATE review_projects SET title = 'In progress' WHERE id = 'bravo';
    UPDATE workflow_events SET position = 12 WHERE id = 'bravo-event';
  `, async () => {
    const acquired = await checkout('alpha', session);
    assert.equal(acquired.projectScopeId, 'alpha');
    checkScope(acquired);
    const saved = await vote(session);
    assert.equal(saved.projectScopeId, 'alpha');
    checkScope(saved);
    assert.deepEqual(saved.decisions.map(item => item.userId), [member], 'blind voting hides the other reviewer');
    assert.equal(saved.events.length, 1);
    assert.equal(saved.events[0].entity, target.studyId);
    assert.equal(saved.studies.find(item => item.id === target.studyId).stage, 'full_text',
      'the former reviewer’s vote still counts toward the threshold');
  });
  const history = (await sql.query('SELECT id, entity FROM workflow_events')).rows;
  assert.deepEqual(ids(history.filter(row => row.entity === 'bravo')), ['bravo-event', 'bravo-extra']);
  assert.ok(!history.some(row => row.id === 'alpha-event'));
  assert.equal(history.filter(row => row.entity === target.studyId).length, 1);
  assert.deepEqual(await otherCheckouts(), reserved);
  assert.deepEqual(ids((await store.getAppStateForUser(member)).projects), ['alpha', 'bravo']);

  const beforeRemoval = await read();
  await sql.query("UPDATE review_projects SET member_ids = '[]' WHERE id = 'alpha'");
  assert.equal((await save(beforeRemoval)).status, 403, 'recheck membership during commit');
  assert.equal(await store.canAccessProjectRoute('alpha', member), false);
  await assert.rejects(store.getReportPdfForUser(member, 'alpha', 'alpha-report'), { status: 403 });
  await sql.query(`UPDATE review_projects SET member_ids = '["reviewer"]' WHERE id = 'alpha'`);
  const beforeReset = await read();
  await sql.query(`UPDATE app_users SET email_auth = '{"sessionVersion":"rotated"}' WHERE id = 'reviewer'`);
  assert.equal((await save(beforeReset)).status, 401, 'a reset between read and commit revokes the old session');
  await sql.query(`
    UPDATE auth_settings SET transactional_email_enabled = TRUE;
    UPDATE app_users SET email_auth = '{"verificationRequired":true}' WHERE id = 'reviewer';
  `);
  assert.equal(await store.canAccessProjectRoute('alpha', member), false);
  await assert.rejects(store.getReportPdfForUser(member, 'alpha', 'alpha-report'), { status: 401 });
  assert.equal((await read()).status, 401);
  assert.equal((await sql.query('SELECT count(*) FROM review_decisions')).rows[0].count, '2');
  console.log('Project access checks passed for permissions, reports, PDFs, scoped reads and writes, blind voting, concurrent edits and revocation.');
} finally {
  await postgres?.closePostgresStatePool();
  await sql?.end();
  Module._resolveFilename = originalResolve;
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
