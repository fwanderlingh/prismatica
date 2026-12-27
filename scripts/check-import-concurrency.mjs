import { copyPostgresQueries } from "./postgres-test-helpers.mjs";
import { writeImportBatchMutation } from "../lib/postgresQueries.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-import-concurrency-'));
const originalResolve = Module._resolveFilename;
const originalEnv = { ...process.env };
let remotePdf;
let originalFetchPublicPdf;
let databaseBin;
let databaseStarted = false;
let postgresState;
let sql;

try {
  const out = path.join(temp, 'out');
  const config = path.join(temp, 'tsconfig.json');
  fs.writeFileSync(config, JSON.stringify({
    compilerOptions: {
      target: 'ES2020', module: 'Node16', moduleResolution: 'Node16',
      esModuleInterop: true, skipLibCheck: true, types: ['node'],
      typeRoots: [path.join(root, 'node_modules/@types')], ignoreDeprecations: '6.0',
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
  // All state, account credentials, PDFs, and database responses are isolated.
  process.env.PRISMATICA_DATA_FILE = path.join(temp, 'state.json');
  process.env.PRISMATICA_STORAGE_MODE = 'file';
  process.env.PRISMATICA_OBJECT_STORAGE_PROVIDER = 'local';
  process.env.PRISMATICA_ADMIN_EMAIL = 'import-admin@example.test';
  process.env.PRISMATICA_ADMIN_PASSWORD = 'isolated-import-admin-password';
  postgresState = require(path.join(out, 'lib/postgresState.js'));
  const { runPostgresStateIo } = postgresState;
  const store = require(path.join(out, 'lib/serverStore.js'));
  const { getConfirmedDuplicateStudyIds } = require(path.join(out, 'lib/workflowSelectors.js'));
  remotePdf = require(path.join(out, 'lib/remotePdf.js'));
  originalFetchPublicPdf = remotePdf.fetchPublicPdf;
  const seeds = require(path.join(out, 'lib/prismaData.js'));
  const password = 'isolated-old-reviewer-password';
  const passwordSalt = 'isolated-reviewer-salt';
  const admin = {
    id: 'admin-root', name: 'Import Admin', email: 'import-admin@example.test', isAdmin: true,
    passwordHash: crypto.scryptSync(password, passwordSalt, 64).toString('hex'), passwordSalt,
    initials: 'IA', organization: 'Test', title: 'Reviewer', timezone: 'UTC', avatarColor: '#000'
  };
  const reviewer = { ...admin, id: 'import-reviewer', name: 'Import Reviewer', email: 'import-reviewer@example.test', isAdmin: false, emailAuth: { sessionVersion: 'old-session' } };
  const project = {
    ...seeds.reviewProjects[0], id: 'import-project', title: 'Original review', ownerId: admin.id,
    ownerIds: [admin.id], memberIds: [reviewer.id], recordsTotal: 0, stage: 'setup', blindMode: false
  };
  const citation = (key, title = 'Distinct concurrency citation', extra = '') => `@article{${key}, title={${title}}, author={Researcher, Example}, year={2024}, ${extra}}`;
  const input = (filename, content = citation(filename)) => ({ format: 'bib', filename, content });
  const fixture = () => ({
    version: 1, users: structuredClone([admin, reviewer]), projects: structuredClone([project]),
    authSettings: { registrationEnabled: true, transactionalEmailEnabled: false }, reviewSettings: {},
    studies: [], reports: [], imports: [], decisions: [], extractionTemplates: [], extractionResponses: [],
    extractionConsensus: [], screeningCheckouts: [], dedupCandidates: [], events: []
  });
  const read = () => JSON.parse(fs.readFileSync(process.env.PRISMATICA_DATA_FILE, 'utf8'));
  const write = state => fs.writeFileSync(process.env.PRISMATICA_DATA_FILE, JSON.stringify(state));
  const reset = () => write(fixture());

  // Pause at the last awaited callback: the final save must read after it.
  reset();
  let latestUser;
  let resetPassword;
  const stages = [];
  const saved = await store.createImportBatchForUser(reviewer.id, project.id, input('password-race.bib'), async step => {
    stages.push(step.label);
    await Promise.resolve();
    if (step.label === 'Saving import') {
      resetPassword = (await store.adminResetPasswordForUser(admin.id, reviewer.id)).temporaryPassword;
      const concurrent = read();
      latestUser = structuredClone(concurrent.users.find(user => user.id === reviewer.id));
      concurrent.authSettings.registrationEnabled = false;
      concurrent.reviewSettings.auditHistoryLimit = 37;
      concurrent.projects[0].title = 'Concurrent review edit';
      concurrent.projects[0].description = 'Preserve this project edit';
      concurrent.projects.push({ ...structuredClone(project), id: 'concurrent-project', title: 'New concurrent review' });
      concurrent.studies.push({ ...seeds.screeningStudies[0], id: 'other-study', projectId: 'concurrent-project', stage: 'title_abstract' });
      concurrent.decisions.push({ id: 'concurrent-decision', projectId: 'concurrent-project', studyId: 'other-study', userId: admin.id, userName: admin.name, stage: 'title_abstract', decisionValue: 'include', isCurrent: true, createdAt: new Date().toISOString() });
      concurrent.events.unshift({ id: 'concurrent-event', entity: 'concurrent-project', actor: admin.name, action: 'Concurrent project edit', time: new Date().toISOString() });
      write(concurrent);
    }
    if (step.label === 'Preparing updated review') {
      assert.ok(read().imports.some(batch => batch.filename === 'password-race.bib'), 'saved progress follows persistence');
    }
  });
  let persisted = read();
  assert.deepEqual(persisted.users.find(user => user.id === reviewer.id), latestUser, 'an import must preserve the concurrent password reset and session revocation');
  assert.notEqual(latestUser.emailAuth.sessionVersion, 'old-session');
  await assert.rejects(store.loginUser(reviewer.email, password), /incorrect/i, 'the old password remains invalid');
  assert.equal((await store.loginUser(reviewer.email, resetPassword)).currentUser.id, reviewer.id);
  assert.equal(persisted.authSettings.registrationEnabled, false);
  assert.equal(persisted.reviewSettings.auditHistoryLimit, 37);
  assert.equal(persisted.projects.find(item => item.id === project.id).title, 'Concurrent review edit');
  assert.equal(persisted.projects.find(item => item.id === project.id).description, 'Preserve this project edit');
  assert.ok(persisted.projects.some(item => item.id === 'concurrent-project'));
  assert.ok(persisted.studies.some(item => item.id === 'other-study'));
  assert.ok(persisted.decisions.some(item => item.id === 'concurrent-decision'));
  assert.ok(persisted.events.some(item => item.id === 'concurrent-event'));
  assert.ok(saved.imports.some(batch => batch.filename === 'password-race.bib'));
  assert.deepEqual(stages, ['Loading review data', 'Parsing citations', 'Preparing citations', 'Checking duplicate candidates', 'Saving import', 'Preparing updated review']);

  // A second import completes while the first is suspended. Both its records and
  // any duplicate resolution made in the meantime must survive the first save.
  reset();
  await store.createImportBatchForUser(reviewer.id, project.id, input('existing.bib', citation('existing', 'Duplicate record', 'doi={10.1000/shared}')));
  let releaseFirst;
  let reachedSave;
  const paused = new Promise(resolve => { reachedSave = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const first = store.createImportBatchForUser(reviewer.id, project.id, input('first.bib', citation('first', 'Duplicate record', 'doi={10.1000/shared}')), async step => {
    if (step.label === 'Saving import') { reachedSave(); await gate; }
  });
  await paused;
  try {
    await store.createImportBatchForUser(reviewer.id, project.id, input('second.bib', citation('second', 'Duplicate record', 'doi={10.1000/shared}')));
    const candidate = read().dedupCandidates[0];
    assert.ok(candidate, 'the completed concurrent import creates a duplicate candidate');
    await store.updateDedupCandidateForUser(admin.id, candidate.id, 'rejected');
    releaseFirst();
    await first;
    persisted = read();
    assert.deepEqual(persisted.imports.map(batch => batch.filename).sort(), ['existing.bib', 'first.bib', 'second.bib']);
    assert.equal(persisted.studies.length, 3);
    assert.equal(new Set(persisted.studies.map(study => study.importItemId)).size, 3, 'overlapping imports allocate unique project item IDs');
    assert.deepEqual(persisted.studies.map(study => study.importItemId).sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(persisted.dedupCandidates.length, 3, 'deduplication includes pairs across the two imports');
    assert.equal(persisted.dedupCandidates.find(item => item.id === candidate.id).status, 'rejected', 'the concurrent duplicate resolution is preserved');
  } finally {
    releaseFirst();
    await first.catch(() => undefined);
  }

  // These titles match by similarity only. Once the review exceeds 1,200
  // records, the short author/year key no longer selects this pair for scoring.
  async function checkDedupResolutionAfterGrowth(status) {
    const first = await store.createImportBatchForUser(reviewer.id, project.id, input('pair.bib', [
      '@article{a, title={Patient safety analysis}, author={Li}, year={2020}}',
      '@article{b, title={Analysis patient safety}, author={Li}, year={2020}}'
    ].join('\n')));
    assert.equal(first.dedupCandidates.length, 1);
    const pair = first.dedupCandidates[0];
    const excludedId = status === 'rejected' ? undefined : pair.recordA.id;
    await store.updateDedupCandidateForUser(admin.id, pair.id, status, excludedId);

    const unrelated = Array.from({ length: 1199 }, (_, i) => citation(`other${i}`, `Unrelated topic${i}`));
    await store.createImportBatchForUser(reviewer.id, project.id, input('unrelated.bib', unrelated.join('\n')));
    const reloaded = await store.getAppStateForUser(reviewer.id);
    assert.equal(reloaded.studies.length, 1201);
    const retained = reloaded.dedupCandidates.find(candidate => candidate.id === pair.id);
    assert.ok(retained, `the ${status} pair survives a large import and reload`);
    assert.equal(retained.status, status);
    assert.equal(retained.resolvedByUserId, admin.id);
    assert.equal(retained.excludedStudyId, excludedId);
    assert.deepEqual(getConfirmedDuplicateStudyIds(reloaded.dedupCandidates), new Set(excludedId ? [excludedId] : []));
    if (excludedId) {
      const target = { projectId: project.id, studyId: excludedId };
      const checkout = await store.updateScreeningCheckoutForUser(reviewer.id, { ...target, action: 'acquire', checkoutId: 'excluded' });
      assert.match(checkout.message, /excluded as a duplicate/);
      await assert.rejects(store.addScreeningDecisionForUser(reviewer.id, { ...target, decisionValue: 'include' }), /excluded as a duplicate/);
    }
  }

  for (const status of ['confirmed', 'auto_confirmed', 'rejected']) {
    reset();
    await checkDedupResolutionAfterGrowth(status);
  }

  async function checkEditedDedupResolution() {
    const first = await store.createImportBatchForUser(reviewer.id, project.id, input('editable.bib', [
      citation('a', 'Hospital safety outcomes'), citation('b', 'Hospital safety outcomes')
    ].join('\n')));
    const [pair] = first.dedupCandidates;
    const { recordA, recordB } = pair;
    const reloadPair = async () => (await store.getAppStateForUser(reviewer.id)).dedupCandidates.find(candidate => candidate.id === pair.id);
    await store.updateDedupCandidateForUser(admin.id, pair.id, 'confirmed', recordA.id);
    const title = 'Revised citation about bridge engineering';
    await store.updateImportStudyForUser(reviewer.id, project.id, recordA.importBatchId, recordA.id, {
      title, authors: ['Jones'], year: 1990
    });
    const edited = await reloadPair();
    assert.equal(edited.status, 'confirmed');
    assert.equal(edited.excludedStudyId, recordA.id);
    assert.equal(edited.recordA.title, title, 'retained pairs reflect the edited citation');
    assert.ok(edited.score < 0.82, 'the edited pair would no longer be discovered');

    await store.updateDedupCandidateForUser(admin.id, pair.id, 'pending');
    await store.createImportBatchForUser(reviewer.id, project.id, input('recalculate.bib'));
    const reopened = await reloadPair();
    assert.equal(reopened.status, 'pending', 'an explicit undo stays available for review after recalculation');
    assert.equal(reopened.excludedStudyId, undefined);
    assert.equal(reopened.resolvedByUserId, undefined);
    await store.updateDedupCandidateForUser(reviewer.id, pair.id, 'confirmed', recordA.id);
    assert.equal((await reloadPair()).resolvedByUserId, reviewer.id);
    await store.deleteImportStudyForUser(reviewer.id, project.id, recordB.importBatchId, recordB.id);
    assert.equal(await reloadPair(), undefined, 'deleting one citation removes its resolved pair');
    const remaining = await store.getAppStateForUser(reviewer.id);
    assert.ok(remaining.studies.some(study => study.id === recordA.id));
    assert.ok(!getConfirmedDuplicateStudyIds(remaining.dedupCandidates).has(recordA.id));
  }
  reset();
  await checkEditedDedupResolution();

  for (const mutation of ['project deleted', 'membership removed', 'user deleted']) {
    reset();
    await assert.rejects(store.createImportBatchForUser(reviewer.id, project.id, input('revoked.bib'), async step => {
      if (step.label !== 'Saving import') return;
      const concurrent = read();
      if (mutation === 'project deleted') concurrent.projects = [];
      if (mutation === 'membership removed') concurrent.projects[0].memberIds = [];
      if (mutation === 'user deleted') concurrent.users = concurrent.users.filter(user => user.id !== reviewer.id);
      write(concurrent);
    }), error => [401, 403, 404].includes(error.status), `${mutation} before saving must reject the import`);
    persisted = read();
    assert.equal(persisted.imports.length, 0, `${mutation} must not persist the import`);
    assert.equal(persisted.studies.length, 0);
    if (mutation === 'project deleted') assert.equal(persisted.projects.length, 0, 'do not resurrect a deleted project');
    if (mutation === 'user deleted') assert.ok(!persisted.users.some(user => user.id === reviewer.id), 'do not resurrect a deleted account');
  }

  // Linked PDFs are prepared on an isolated draft and included in the final merge.
  reset();
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  remotePdf.fetchPublicPdf = async () => ({ buffer: pdf, contentDisposition: '' });
  const pdfPayload = await store.createImportBatchForUser(reviewer.id, project.id,
    input('linked.bib', citation('linked', 'Linked PDF citation', 'pdf={https://example.test/linked.pdf}')), async step => {
      if (step.label === 'Saving import') await store.adminResetPasswordForUser(admin.id, reviewer.id);
    });
  persisted = read();
  const batch = persisted.imports.find(item => item.filename === 'linked.bib');
  const report = persisted.reports.find(item => item.studyId === persisted.studies[0].id);
  assert.equal(batch.pdfsRetrieved, 1);
  assert.equal(batch.pdfRetrievalFailures, 0);
  assert.equal(report.retrievalStatus, 'retrieved');
  assert.equal(report.isPdfValidated, true);
  assert.deepEqual(fs.readFileSync(report.storagePath), pdf);
  assert.match(pdfPayload.message, /1 of 1 linked PDFs retrieved/);
  remotePdf.fetchPublicPdf = originalFetchPublicPdf;

  // PostgreSQL uses the incremental mutation, retries a conflicting project
  // snapshot, and never passes account credentials to a full-state replacement.
  let dbState = fixture();
  let revision = 1;
  let mutationAttempts = 0;
  let savedMutation;
  const operations = [];
  postgresState.runPostgresStateIo = async (action, mutation) => {
    operations.push(action);
    if (action === 'read-screening-state' || action === 'read-import-state') {
      assert.equal(mutation.userId, reviewer.id);
      assert.equal(mutation.projectId, project.id);
      if (action === 'read-import-state') assert.equal(mutation.sessionVersion, 'old-session');
      return { state: structuredClone(dbState), revision: String(revision), sessionVersion: 'old-session' };
    }
    if (action === 'write-import-batch') {
      assert.ok(!('users' in mutation));
      assert.ok(!('authSettings' in mutation));
      assert.ok(!('reviewSettings' in mutation));
      assert.equal(mutation.sessionVersion, 'old-session');
      mutationAttempts += 1;
      if (mutationAttempts === 1) {
        dbState.projects[0].title = 'Concurrent PostgreSQL edit';
        dbState.studies.unshift({
          ...seeds.screeningStudies[0], id: 'concurrent-pg-study', projectId: project.id,
          importItemId: 1, stage: 'title_abstract', title: 'Distinct concurrent PostgreSQL study'
        });
        dbState.projects[0].recordsTotal = 1;
        revision += 1;
        return { updated: false };
      }
      assert.equal(mutation.revision, String(revision), 'retry must use the fresh project snapshot');
      savedMutation = mutation;
      // The import writer must never issue an account update.
      dbState.projects = dbState.projects.map(item => item.id === project.id ? mutation.project : item);
      dbState.imports.unshift(mutation.batch);
      dbState.studies.unshift(...mutation.studies);
      dbState.reports.unshift(...mutation.reports);
      dbState.dedupCandidates = mutation.dedupCandidates;
      dbState.events.unshift(mutation.event);
      // Simulate a password reset just after the import committed.
      dbState.users[1].passwordHash = 'new-postgres-password-hash';
      dbState.users[1].emailAuth.sessionVersion = 'new-postgres-session';
      return { updated: true };
    }
    throw new Error(`Unexpected database operation: ${action}`);
  };
  process.env.PRISMATICA_STORAGE_MODE = 'postgres';
  const pgPayload = await store.createImportBatchForUser(reviewer.id, project.id, input('pg-race.bib'));
  assert.equal(mutationAttempts, 2, 'a concurrent project change retries the incremental import');
  assert.ok(savedMutation);
  assert.equal(savedMutation.project.title, 'Concurrent PostgreSQL edit');
  assert.equal(savedMutation.studies.length, 1, 'the mutation includes only this import’s studies');
  assert.equal(savedMutation.studies[0].importItemId, 2);
  assert.equal(operations[0], 'read-screening-state');
  assert.equal(pgPayload.projectScopeId, project.id);
  assert.ok(!operations.includes('write'), 'an import must never issue a full PostgreSQL state write');
  assert.equal(dbState.users[1].passwordHash, 'new-postgres-password-hash');
  assert.equal(dbState.users[1].emailAuth.sessionVersion, 'new-postgres-session');
  assert.equal(dbState.studies.length, 2);
  assert.ok(pgPayload.imports.some(item => item.filename === 'pg-race.bib'));
  postgresState.runPostgresStateIo = runPostgresStateIo;

  // Execute the import transaction with a client double, including its SQL
  // transaction and access checks, rather than testing a copied implementation.
  async function exerciseBridge({ actor = reviewer, currentProject = project, currentRevision = savedMutation.revision, locked = false } = {}) {
    const queries = [];
    const result = await writeImportBatchMutation({ query: async (sql, params) => {
      queries.push({ sql, params });
      if (locked && sql.includes('FOR UPDATE NOWAIT')) throw Object.assign(new Error('Lock conflict'), { code: '55P03' });
      if (sql.includes('FROM app_users') && sql.includes('FOR SHARE')) return {
        rows: actor ? [{ id: actor.id, is_admin: actor.isAdmin, session_version: actor.emailAuth?.sessionVersion }] : []
      };
      if (sql.includes('FROM review_projects') && sql.includes('ORDER BY position ASC')) return {
        rows: currentProject ? [{ id: currentProject.id, payload: currentProject }] : []
      };
      if (sql.startsWith('SELECT md5(')) return { rows: [{ revision: currentRevision }] };
      if (/AS position FROM/.test(sql)) return { rows: [{ position: 0 }] };
      if (sql.startsWith('SELECT audit_history_limit')) return { rows: [{ audit_history_limit: 100 }] };
      if (sql.includes('AS complete')) return { rows: [{ complete: true }] };
      return { rows: [], rowCount: 1 };
    } }, savedMutation);
    return { result, queries };
  }
  let bridge = await exerciseBridge();
  assert.equal(bridge.result.updated, true);
  assert.equal(bridge.queries[0].sql, 'BEGIN');
  assert.equal(bridge.queries.at(-1).sql, 'COMMIT');
  const mutatingQueries = bridge.queries.filter(({ sql }) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(sql));
  assert.ok(mutatingQueries.some(({ sql }) => /INSERT INTO import_batches/.test(sql)));
  assert.ok(mutatingQueries.some(({ sql }) => /INSERT INTO review_studies/.test(sql)));
  assert.ok(mutatingQueries.every(({ sql }) => !/\b(app_users|auth_settings|review_settings)\b/i.test(sql)), 'incremental import SQL must not write account or application settings tables');
  assert.ok(bridge.queries.every(({ sql }) => !/\bTRUNCATE\b/.test(sql)));
  assert.ok(bridge.queries.every(({ sql }) => !/\bIN SHARE (ROW EXCLUSIVE )?MODE/.test(sql)));
  assert.ok(bridge.queries.some(({ sql, params }) => sql.includes('FOR UPDATE NOWAIT') && params[0][0] === project.id));
  for (const scenario of [
    { currentRevision: 'changed-project-revision' },
    { actor: null, status: 401 },
    { actor: { ...reviewer, emailAuth: { sessionVersion: 'revoked' } }, status: 401 },
    { currentProject: null, status: 403 },
    { currentProject: { ...project, memberIds: [] }, status: 403 },
    { locked: true }
  ]) {
    bridge = await exerciseBridge(scenario);
    assert.equal(bridge.result.updated, false);
    assert.equal(bridge.result.status, scenario.status);
    assert.equal(bridge.queries.at(-1).sql, 'ROLLBACK');
    assert.ok(bridge.queries.every(({ sql }) => !/^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(sql)), 'a rejected import cannot mutate review data');
  }

  // --postgres also exercises a disposable PostgreSQL cluster. It listens only
  // on its temporary Unix socket, never a TCP port or an existing database.
  if (process.argv.includes('--postgres')) {
    databaseBin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
    execFileSync(path.join(databaseBin, 'initdb'), ['-D', path.join(temp, 'db'), '-A', 'trust', '-U', 'import-test', '--no-locale'], { stdio: 'pipe' });
    execFileSync(path.join(databaseBin, 'pg_ctl'), ['-D', path.join(temp, 'db'), '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start'], { stdio: 'pipe' });
    databaseStarted = true;
    process.env.DATABASE_URL = `postgresql://import-test@localhost/postgres?host=${encodeURIComponent(temp)}`;
    execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
    sql = new Client({ connectionString: process.env.DATABASE_URL });
    await sql.connect();
    await sql.query("ALTER DATABASE postgres SET lock_timeout = '2s'");
    const scopedFixture = fixture();
    scopedFixture.projects[0].blindMode = true;
    scopedFixture.projects.push(
      { ...structuredClone(project), id: 'hidden-project', title: 'Private review', memberIds: [] },
      { ...structuredClone(project), id: 'demo-review', title: 'Legacy review' }
    );
    scopedFixture.studies.push(
      { ...seeds.screeningStudies[0], id: 'visible-study', projectId: project.id },
      { ...seeds.screeningStudies[1], id: 'hidden-study', projectId: 'hidden-project' }
    );
    scopedFixture.reports.push(
      { ...seeds.reportQueue[0], id: 'visible-report', projectId: project.id, studyId: 'visible-study' },
      { ...seeds.reportQueue[1], id: 'hidden-report', projectId: 'hidden-project', studyId: 'hidden-study' }
    );
    scopedFixture.dedupCandidates.push(
      { ...seeds.dedupCandidates[0], id: 'visible-candidate', projectId: project.id },
      { ...seeds.dedupCandidates[0], id: 'hidden-candidate', projectId: 'hidden-project' }
    );
    scopedFixture.decisions.push(
      { id: 'peer-decision', projectId: project.id, studyId: 'visible-study', userId: admin.id, userName: admin.name, stage: 'title_abstract', decisionValue: 'include', isCurrent: true, createdAt: '2026-01-02T00:00:00Z' },
      { id: 'own-decision', projectId: project.id, studyId: 'visible-study', userId: reviewer.id, userName: reviewer.name, stage: 'title_abstract', decisionValue: 'include', isCurrent: true, createdAt: '2026-01-03T00:00:00Z' }
    );
    scopedFixture.events.push(
      { id: 'visible-event', entity: 'visible-study', actor: admin.name, action: 'Visible event', time: '2026-01-02T00:00:00Z' },
      { id: 'hidden-event', entity: 'hidden-candidate', actor: admin.name, action: 'Private event', time: '2026-01-01T00:00:00Z' },
      { id: 'legacy-event', entity: 'unknown-entity', actor: admin.name, action: 'Legacy event', time: '2025-12-31T00:00:00Z' }
    );
    assert.equal((await runPostgresStateIo('write', scopedFixture)).updated, true);
    for (const actor of [admin, reviewer]) {
      postgresState.runPostgresStateIo = async (action, payload) => action === 'read-workspace-state'
        ? { ready: false, state: null }
        : runPostgresStateIo(action, payload);
      const expected = await store.getAppStateForUser(actor.id);
      postgresState.runPostgresStateIo = runPostgresStateIo;
      assert.deepEqual(await store.getAppStateForUser(actor.id), expected, 'scoped workspace matches the existing authorized payload');
    }
    const scoped = await runPostgresStateIo('read-workspace-state', { userId: reviewer.id, excludedUserIds: [] });
    assert.deepEqual(scoped.state.projects.map(item => item.id), [project.id, 'demo-review']);
    assert.deepEqual(scoped.state.studies.map(item => item.id), ['visible-study']);
    assert.deepEqual(scoped.state.reports.map(item => item.id), ['visible-report']);
    assert.deepEqual(scoped.state.dedupCandidates.map(item => item.id), ['visible-candidate']);
    assert.deepEqual(scoped.state.events.map(item => item.id), ['visible-event', 'legacy-event']);
    assert.ok(scoped.state.users.every(user => user.passwordHash === 'redacted' && user.passwordSalt === 'redacted'));
    assert.ok(scoped.state.users.every(user => Object.keys(user.emailAuth).length === 0));
    assert.deepEqual((await store.getAppStateForUser(reviewer.id)).decisions.map(item => item.id), ['own-decision'], 'blind review still hides peer decisions');
    assert.equal((await runPostgresStateIo('read-workspace-state', { userId: 'missing', excludedUserIds: [] })).state, null);
    const importSnapshot = await runPostgresStateIo('read-import-state', { userId: reviewer.id, projectId: project.id });
    assert.deepEqual(importSnapshot.state.projects.map(item => item.id), [project.id]);
    assert.deepEqual(importSnapshot.state.studies.map(item => item.id), ['visible-study']);
    assert.equal((await runPostgresStateIo('read-import-state', { userId: reviewer.id, projectId: 'hidden-project' })).status, 403);
    // Keep an unrelated project, its audit history and an unchanged confirmed
    // duplicate locked. A new import must not attempt to rewrite any of them.
    const isolated = fixture();
    isolated.projects.push(scopedFixture.projects[1]);
    isolated.dedupCandidates.push(scopedFixture.dedupCandidates[1]);
    isolated.events.push(scopedFixture.events[1]);
    assert.equal((await runPostgresStateIo('write', isolated)).updated, true);
    const paired = await store.createImportBatchForUser(reviewer.id, project.id, input('pair.bib',
      [citation('one', 'Shared metadata'), citation('two', 'Shared metadata')].join('\n')));
    const [pair] = paired.dedupCandidates;
    await store.updateDedupCandidateForUser(admin.id, pair.id, 'confirmed', pair.recordA.id);
    const readPair = async () => (await sql.query(
      'SELECT xmin::text AS version, payload FROM review_dedup_candidates WHERE id = $1', [pair.id]
    )).rows[0];
    const confirmed = await readPair();
    await sql.query(`INSERT INTO review_dedup_candidates (id, position, payload) VALUES ('obsolete', 30, $1)`,
      [{ ...pair, id: 'obsolete', recordB: { ...pair.recordB, id: 'removed-study' }, status: 'pending' }]);
    await sql.query(`
      UPDATE review_settings SET audit_history_limit = 1;
      INSERT INTO workflow_events (id, position, entity, payload)
        SELECT 'hidden-extra', 30, entity, payload || '{"id":"hidden-extra"}' FROM workflow_events WHERE id = 'hidden-event';
    `);
    await sql.query(`
      BEGIN;
      UPDATE review_projects SET title = 'In progress' WHERE id = 'hidden-project';
      UPDATE workflow_events SET position = 31 WHERE id = 'hidden-extra';
    `);
    try {
      await sql.query('SELECT id FROM review_dedup_candidates WHERE id = $1 FOR UPDATE', [pair.id]);
      await store.createImportBatchForUser(reviewer.id, project.id, input('independent.bib', citation('new', 'Independent research')));
    } finally {
      await sql.query('ROLLBACK');
    }
    assert.deepEqual(await readPair(), confirmed, 'unchanged confirmed pairs keep their row versions');
    assert.equal((await sql.query("SELECT id FROM review_dedup_candidates WHERE id = 'obsolete'")).rowCount, 0);
    assert.equal((await sql.query("SELECT id FROM review_dedup_candidates WHERE id = 'hidden-candidate'")).rowCount, 1);
    assert.equal((await sql.query("SELECT id FROM workflow_events WHERE entity = 'hidden-candidate'")).rowCount, 2);
    assert.equal((await sql.query("SELECT id FROM workflow_events WHERE entity = $1", [project.id])).rowCount, 1);
    await sql.query(`UPDATE review_dedup_candidates SET payload = payload || '{"score":0}' WHERE id = $1`, [pair.id]);
    // More than one chunk of incoming candidates, including a changed decision's metadata.
    const repeated = Array.from({ length: 18 }, (_, i) => citation('many' + i, 'Repeated title'));
    await store.createImportBatchForUser(reviewer.id, project.id, input('recompute.bib', repeated.join('\n')));
    const refreshed = await readPair();
    assert.equal(refreshed.payload.score, pair.score, 'changed candidate metadata is updated');
    assert.equal(refreshed.payload.status, 'confirmed');
    assert.equal(refreshed.payload.excludedStudyId, pair.recordA.id);
    const pairCount = async () => (await sql.query(
      "SELECT count(*)::int AS n FROM review_dedup_candidates WHERE payload->>'projectId' = $1", [project.id]
    )).rows[0].n;
    assert.equal(await pairCount(), 1 + repeated.length * (repeated.length - 1) / 2);
    // Both errors occur after the new import and its studies have been inserted.
    // Refuse the whole transaction if an upsert would overwrite another review
    // or demote a confirmed pair to pending.
    const fresh = await runPostgresStateIo('read-import-state', { projectId: project.id, userId: reviewer.id });
    for (const id of ['hidden-candidate', pair.id]) {
      await assert.rejects(writeImportBatchMutation(sql, {
        ...savedMutation, revision: fresh.revision, sessionVersion: fresh.sessionVersion,
        dedupCandidates: [{ ...pair, id, status: 'pending' }]
      }), /cannot move duplicate pairs or replace review decisions/);
      assert.equal((await sql.query('SELECT id FROM import_batches WHERE id = $1', [savedMutation.batch.id])).rowCount, 0);
      assert.equal(await pairCount(), fresh.state.dedupCandidates.length);
      assert.deepEqual(await readPair(), refreshed);
    }

    assert.equal((await runPostgresStateIo('write', fixture())).updated, true);
    let realAttempts = 0;
    let resetInPostgres;
    await assert.rejects(store.createImportBatchForUser(reviewer.id, project.id, input('revoked-postgres.bib'), async step => {
      if (step.label === 'Saving import') resetInPostgres = (await store.adminResetPasswordForUser(admin.id, reviewer.id)).temporaryPassword;
    }), { status: 401 });
    assert.equal((await runPostgresStateIo('read')).imports.length, 0, 'a stale session cannot finish a pending import');
    postgresState.runPostgresStateIo = async (action, payload) => {
      if (action === 'write-import-batch' && realAttempts++ === 0) {
        const concurrent = await runPostgresStateIo('read');
        concurrent.projects[0].title = 'Real PostgreSQL concurrent edit';
        concurrent.projects[0].recordsTotal = 1;
        concurrent.studies.push({ ...seeds.screeningStudies[0], id: 'real-concurrent-study', projectId: project.id, importItemId: 1, stage: 'title_abstract' });
        assert.equal((await runPostgresStateIo('write', concurrent)).updated, true);
      }
      return runPostgresStateIo(action, payload);
    };
    await store.createImportBatchForUser(reviewer.id, project.id, input('real-postgres.bib'));
    postgresState.runPostgresStateIo = runPostgresStateIo;
    assert.equal(realAttempts, 2, 'real PostgreSQL rejects the stale revision and accepts a fresh retry');
    const realState = await runPostgresStateIo('read');
    assert.equal(realState.projects[0].title, 'Real PostgreSQL concurrent edit');
    assert.equal(realState.studies.length, 2);
    assert.equal(new Set(realState.studies.map(study => study.importItemId)).size, 2);
    assert.ok(realState.imports.some(item => item.filename === 'real-postgres.bib'));
    assert.notEqual(realState.users.find(user => user.id === reviewer.id).emailAuth.sessionVersion, 'old-session');
    await assert.rejects(store.loginUser(reviewer.email, password), /incorrect/i);
    assert.equal((await store.loginUser(reviewer.email, resetInPostgres)).currentUser.id, reviewer.id);
    await store.createImportBatchForUser(reviewer.id, project.id, input('newest-postgres.bib', `${citation('newest-a', 'Newest first citation')}\n${citation('newest-b', 'Newest second citation')}`));
    const beforeEdit = await runPostgresStateIo('read');
    const newestStudy = beforeEdit.studies[0];
    const batchOrder = beforeEdit.imports.map(item => item.id);
    const studyOrder = beforeEdit.studies.map(item => item.id);
    await store.updateImportStudyForUser(reviewer.id, project.id, newestStudy.importBatchId, newestStudy.id, { title: 'Edited newest citation', year: 2024 });
    const afterEdit = await runPostgresStateIo('read');
    assert.deepEqual(afterEdit.imports.map(item => item.id), batchOrder, 'editing a prepended batch must preserve persisted batch order');
    assert.deepEqual(afterEdit.studies.map(item => item.id), studyOrder, 'editing a prepended study must preserve persisted citation order');
    assert.equal(afterEdit.studies[0].title, 'Edited newest citation');
    assert.equal((await runPostgresStateIo('write', fixture())).updated, true);
    await checkDedupResolutionAfterGrowth('confirmed');
    assert.equal((await runPostgresStateIo('write', fixture())).updated, true);
    await checkEditedDedupResolution();
    console.log('Disposable PostgreSQL checks passed: real revision conflict, retry, concurrent project changes, password reset, session revocation, stable import/edit ordering, and duplicate exclusion after a large import.');
  }
  console.log('Import concurrency checks passed: password/session preservation, unrelated changes, overlapping imports, item IDs, dedup resolution, revoked access, PDFs, and incremental PostgreSQL persistence.');
} finally {
  if (sql) await sql.end();
  await postgresState?.closePostgresStatePool();
  Module._resolveFilename = originalResolve;
  if (remotePdf) remotePdf.fetchPublicPdf = originalFetchPublicPdf;
  if (databaseStarted) execFileSync(path.join(databaseBin, 'pg_ctl'), ['-D', path.join(temp, 'db'), '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe' });
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(temp, { recursive: true, force: true });
}
