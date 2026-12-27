import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-mutations-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
const originalSend = S3Client.prototype.send;
let pgCtl;
let sql;
let postgres;
let started = false;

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
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'mutation-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://mutation-test@localhost/postgres?host=${encodeURIComponent(temp)}`,
    PRISMATICA_STORAGE_MODE: 'postgres', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_USERS_SYNC_POSTGRES: 'false', PRISMATICA_OBJECT_STORAGE_PROVIDER: 'minio',
    PRISMATICA_S3_ENDPOINT: 'http://unused.invalid', PRISMATICA_S3_BUCKET: 'test',
    PRISMATICA_S3_ACCESS_KEY: 'test', PRISMATICA_S3_SECRET_KEY: 'test'
  });
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  sql = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
  await sql.connect();
  await sql.query("ALTER DATABASE postgres SET lock_timeout = '1500ms'");

  postgres = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  const { reviewProjects, screeningStudies } = require(path.join(out, 'lib/prismaData.js'));
  const { runPostgresStateIo: run } = postgres;

  const admin = 'admin-root';
  const owner = 'owner';
  const reviewer = 'reviewer';
  const users = [admin, owner, reviewer, 'unrelated'].map(id => ({
    id, isAdmin: id === admin, name: id, email: `${id}@example.test`, initials: 'AB', organization: 'Lab',
    title: 'Reviewer', timezone: 'UTC', avatarColor: '#123456', websiteTheme: 'light',
    passwordHash: 'secret-hash', passwordSalt: 'secret-salt', emailAuth: { sessionVersion: `session-${id}` }
  }));
  const projects = ['alpha', 'bravo'].map(id => {
    const ownerId = id === 'alpha' ? owner : 'unrelated';
    return {
      ...reviewProjects[0], id, title: `Project ${id}`, ownerId, ownerIds: [ownerId],
      memberIds: id === 'alpha' ? [owner, reviewer] : [ownerId],
      stage: 'screening', status: 'active', recordsTotal: 1, recordsScreened: 1,
      abstractRequiredVotes: 2, fullTextRequiredVotes: 2, extractionRequiredVotes: 2,
      blindMode: false, requireSequentialPhases: false
    };
  });
  const studies = projects.map(({ id }) => ({
    ...screeningStudies[0], id: `${id}-study`, projectId: id, title: `Paper ${id}`, importItemId: 1,
    stage: id === 'alpha' ? 'extraction' : 'full_text'
  }));
  const reports = projects.map(({ id }) => ({
    id: `${id}-report`, projectId: id, studyId: `${id}-study`, title: `Paper ${id}`, citation: 'Test citation',
    retrievalStatus: 'retrieved', isPdfValidated: false, validationNotes: [], notes: 0
  }));
  const decisions = [owner, reviewer].flatMap(userId => ['title_abstract', 'full_text'].map(stage => ({
    id: `${userId}-${stage}`, projectId: 'alpha', studyId: 'alpha-study', stage, userId, userName: userId,
    reportId: stage === 'full_text' ? 'alpha-report' : undefined,
    decisionValue: 'include', isCurrent: true, createdAt: new Date().toISOString()
  })));
  const screeningCheckouts = [{
    projectId: 'bravo', studyId: 'bravo-study', reportId: 'bravo-report', stage: 'full_text',
    userId: 'unrelated', checkoutId: 'other-checkout', checkedOutAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  }];
  const events = projects.map(({ id }) => ({
    id: `${id}-event`, entity: id, action: 'Created project', actor: 'Owner', time: new Date().toISOString()
  }));
  assert.equal((await run('write', { users, projects, studies, reports, decisions, screeningCheckouts, events })).updated, true);

  const one = async (query, params) => (await sql.query(query, params)).rows[0];
  const tables = ['app_users', 'auth_settings', 'review_settings', 'review_projects', 'review_studies',
    'review_reports', 'review_decisions', 'review_screening_checkouts', 'workflow_events', 'import_batches',
    'review_extraction_templates', 'review_extraction_responses', 'review_extraction_consensus', 'review_dedup_candidates'];
  // Reject table replacement even where a fixture table happens to be empty.
  await sql.query(`
    CREATE FUNCTION forbid_replacement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Unexpected TRUNCATE of %', TG_TABLE_NAME; END $$;
    ${tables.map(table => `CREATE TRIGGER forbid_replacement BEFORE TRUNCATE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION forbid_replacement();`).join('\n')}
  `);
  const versionsSql = tables.map(table =>
    `SELECT '${table}/' || ${table === 'review_screening_checkouts' ? 'project_id' : 'id'} AS key,
      xmin::text AS version FROM ${table}`).join(' UNION ALL ');
  const versions = async () => new Map((await sql.query(versionsSql)).rows.map(row => [row.key, row.version]));
  // New audit records and newly allocated IDs are expected. Every existing row,
  // even one rewritten with identical values, must be explicitly accounted for.
  async function checkExistingRows(label, permitted, perform) {
    const before = await versions();
    const result = await perform();
    const after = await versions();
    for (const [key, version] of before) {
      if (!permitted.includes(key)) assert.equal(after.get(key), version, `${label} unexpectedly changed ${key}`);
    }
    return result;
  }

  await checkExistingRows('registration setting', ['auth_settings/1'], () =>
    store.updateAuthSettingsForUser(admin, { registrationEnabled: false }));
  assert.equal((await one('SELECT registration_enabled FROM auth_settings')).registration_enabled, false);
  await checkExistingRows('site notification duration', ['review_settings/1'], () =>
    store.updateReviewSettingsForUser(admin, { notificationDurationSeconds: 0 }));
  await checkExistingRows('upload setting', ['review_settings/1'], () =>
    store.updateReviewSettingsForUser(admin, { pdfUploadMaxSizeMb: 23 }));
  assert.equal((await one('SELECT pdf_upload_max_size_mb FROM review_settings')).pdf_upload_max_size_mb, 23);
  assert.equal((await one('SELECT notification_duration_seconds FROM review_settings')).notification_duration_seconds, 0);
  await assert.rejects(store.updateAuthSettingsForUser(owner, { registrationEnabled: true }), { status: 403 });

  // The settings snapshot must not clobber another administrator's edit or
  // authorize the change after session revocation.
  const command = { userId: admin, kind: 'review-settings' };
  const settingsSnapshot = () => run('read-management-state', command);
  const saveSettings = ({ expected, sessionVersion, state }) => run('write-management', {
    ...command, expected, sessionVersion, events: [],
    reviewSettings: { ...state.reviewSettings, pdfUploadMaxSizeMb: 24 }
  });
  const staleSettings = await settingsSnapshot();
  await sql.query('UPDATE review_settings SET pdf_upload_max_size_mb = 25 WHERE id = 1');
  assert.equal((await saveSettings(staleSettings)).status, 409);
  const revoked = await settingsSnapshot();
  await sql.query(`UPDATE app_users SET email_auth = '{"sessionVersion":"rotated"}' WHERE id = $1`, [admin]);
  assert.equal((await saveSettings(revoked)).status, 401);
  assert.equal((await one('SELECT pdf_upload_max_size_mb FROM review_settings')).pdf_upload_max_size_mb, 25);

  const account = await checkExistingRows('account creation', [], () =>
    store.adminCreateUserForUser(admin, { name: 'Temporary', email: 'temp@example.test', organization: 'Lab' }));
  const tempId = account.createdUserId;
  assert.ok(tempId);
  const credentials = () => one('SELECT password_hash, email_auth FROM app_users WHERE id = $1', [tempId]);
  const old = await credentials();
  await checkExistingRows('password reset', [`app_users/${tempId}`], () =>
    store.adminResetPasswordForUser(admin, tempId));
  const reset = await credentials();
  assert.notEqual(reset.password_hash, old.password_hash);
  assert.notEqual(reset.email_auth.sessionVersion, old.email_auth.sessionVersion);
  // The actor authenticated before the password was rotated.
  await assert.rejects(store.createProjectForUser({ id: tempId, version: old.email_auth.sessionVersion ?? '' },
    { title: 'Revoked session' }), { status: 401 });
  // A workspace query that times out must not leave the operator with a
  // committed reset and no way to retrieve its newly generated password.
  await sql.query('BEGIN');
  try {
    await sql.query('LOCK TABLE review_studies IN ACCESS EXCLUSIVE MODE');
    await assert.rejects(store.adminResetPasswordForUser(admin, tempId), { status: 409 });
  } finally {
    await sql.query('ROLLBACK');
  }
  assert.deepEqual(await credentials(), reset);
  const created = await checkExistingRows('review creation', [], () => store.createProjectForUser(tempId, { title: 'Solo' }));
  const solo = created.selectedProjectId;
  assert.ok(solo);
  assert.equal((await one('SELECT owner_id FROM review_projects WHERE id = $1', [solo])).owner_id, tempId);

  // A concurrent writer on another review must neither block nor lose work.
  await sql.query('BEGIN');
  try {
    await sql.query("UPDATE review_projects SET title = 'Concurrent edit' WHERE id = 'bravo'");
    await sql.query("UPDATE app_users SET organization = 'Other lab' WHERE id = 'unrelated'");
    const updated = await checkExistingRows('review settings', ['review_projects/alpha'], () =>
      store.updateProjectForUser(owner, 'alpha', { title: 'Revised title' }));
    assert.equal(updated.projectScopeId, 'alpha');
    assert.deepEqual(updated.projects.map(project => project.id), ['alpha']);
    await sql.query('COMMIT');
  } catch (error) {
    await sql.query('ROLLBACK');
    throw error;
  }
  assert.equal((await one("SELECT title FROM review_projects WHERE id = 'bravo'")).title, 'Concurrent edit');
  assert.equal((await one("SELECT title FROM review_projects WHERE id = 'alpha'")).title, 'Revised title');

  // A deferred error after the account, membership and audit writes must undo all three.
  const invitation = { name: 'Invited', email: 'invited@example.test' };
  const invite = () => store.inviteUserToProjectForUser(owner, 'alpha', invitation);
  await sql.query(`
    CREATE FUNCTION fail_invite() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Simulated failure at commit'; END $$;
    CREATE CONSTRAINT TRIGGER fail_invite AFTER INSERT ON app_users
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_invite();
  `);
  const beforeInvite = await versions();
  await assert.rejects(invite());
  assert.deepEqual(await versions(), beforeInvite);
  await sql.query('DROP TRIGGER fail_invite ON app_users');
  const invited = (await checkExistingRows('invitation', ['review_projects/alpha'], invite)).createdUserId;
  const members = async () => (await one("SELECT member_ids FROM review_projects WHERE id = 'alpha'")).member_ids;
  assert.ok(invited && (await members()).includes(invited));
  await checkExistingRows('member removal', ['review_projects/alpha'], () =>
    store.removeProjectMemberForUser(owner, 'alpha', invited));
  assert.ok(!(await members()).includes(invited));
  await checkExistingRows('existing account invitation', ['review_projects/alpha'], () =>
    store.inviteUserToProjectForUser(owner, 'alpha', { name: 'Temporary', email: 'temp@example.test' }));
  await checkExistingRows('team update', ['review_projects/alpha'], () =>
    store.updateProjectMembersForUser(owner, 'alpha', [owner, reviewer, tempId], [owner, tempId], 'Added co-owner'));
  assert.ok((await one("SELECT owner_ids FROM review_projects WHERE id = 'alpha'")).owner_ids.includes(tempId));
  const soloEvents = (await sql.query('SELECT id FROM workflow_events WHERE entity = $1', [solo])).rows;
  await checkExistingRows('account deletion', [`app_users/${tempId}`, 'review_projects/alpha', `review_projects/${solo}`,
    ...soloEvents.map(event => `workflow_events/${event.id}`)], () => store.adminDeleteUserForUser(admin, tempId));
  assert.equal(await credentials(), undefined);
  assert.equal(await one('SELECT id FROM review_projects WHERE id = $1', [solo]), undefined);
  assert.ok(!(await members()).includes(tempId));

  const alpha = ['review_projects/alpha'];
  const schema = [{ id: 'value', title: 'Result', type: 'multiline_text', options: [] }];
  await checkExistingRows('extraction template', alpha, () =>
    store.saveExtractionTemplateForUser(owner, 'alpha', { title: 'Data', fields: schema }));
  const template = await one("SELECT id FROM review_extraction_templates WHERE project_id = 'alpha'");
  const extraction = { studyId: 'alpha-study', reportId: 'alpha-report', templateId: template.id };
  const submit = (id, value) => store.saveExtractionResponseForUser(id, 'alpha', { ...extraction, values: { value } });
  await checkExistingRows('first response', alpha, () => submit(owner, 'yes'));
  await checkExistingRows('second response', alpha, () => submit(reviewer, 'no'));
  const response = await one('SELECT id FROM review_extraction_responses WHERE user_id = $1', [reviewer]);
  const consensus = () => one("SELECT id, payload FROM review_extraction_consensus WHERE project_id = 'alpha'");
  const provisional = await consensus();
  await checkExistingRows('consensus', [...alpha, `review_extraction_consensus/${provisional?.id}`], () =>
    store.saveExtractionConsensusForUser(owner, 'alpha', { ...extraction, resolvedValues: { value: 'yes' } }));
  const final = await consensus();
  assert.equal(final.payload.resolvedValues.value, 'yes');
  const csv = await checkExistingRows('CSV export', [], () => store.getConsensusExtractionCsvForUser(owner, 'alpha'));
  assert.equal(csv.exportedRows, 1);
  assert.match(csv.csv, /yes/);
  await checkExistingRows('reopen response', [...alpha, `review_extraction_responses/${response.id}`,
    `review_extraction_consensus/${final.id}`], () => store.reopenExtractionResponseForUser(reviewer, 'alpha', 'alpha-report'));
  assert.equal((await one('SELECT payload FROM review_extraction_responses WHERE id = $1', [response.id])).payload.isSubmitted, false);

  // Use the object write as a deterministic pause between reading and saving
  // report metadata. The other connection commits before the upload resumes.
  let onUpload;
  S3Client.prototype.send = async command => {
    if (command instanceof PutObjectCommand) await onUpload?.();
    else assert.ok(command instanceof DeleteObjectCommand, command.constructor.name);
    return {};
  };
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const upload = () => store.uploadReportPdfForUser(owner, 'alpha', 'alpha-report', {
    fileName: 'test.pdf', mimeType: 'application/pdf', size: pdf.length, contentBase64: pdf.toString('base64')
  });
  const unrelatedStudy = () => one("SELECT title, xmin::text AS version FROM review_studies WHERE id = 'bravo-study'");
  let committed;
  onUpload = async () => {
    await sql.query("UPDATE review_studies SET title = 'Concurrent study' WHERE id = 'bravo-study'");
    committed = await unrelatedStudy();
  };
  const uploaded = await checkExistingRows('PDF upload', [...alpha, 'review_reports/alpha-report', 'review_studies/bravo-study'], upload);
  assert.equal(uploaded.projectScopeId, 'alpha');
  assert.equal(committed.title, 'Concurrent study');
  assert.deepEqual(await unrelatedStudy(), committed);
  const attachment = () => one("SELECT file_name, storage_path FROM review_reports WHERE id = 'alpha-report'");
  assert.equal((await attachment()).file_name, 'test.pdf');
  await sql.query("UPDATE review_reports SET is_pdf_validated = FALSE WHERE id = 'alpha-report'");
  await checkExistingRows('PDF validation', ['review_reports/alpha-report'], () =>
    store.validateReportPdfForUser(owner, 'alpha', 'alpha-report'));
  assert.ok((await one("SELECT is_pdf_validated FROM review_reports WHERE id = 'alpha-report'")).is_pdf_validated);
  onUpload = async () => {
    await sql.query("UPDATE review_reports SET file_name = 'new.pdf', storage_path = 'new.pdf' WHERE id = 'alpha-report'");
  };
  const beforeConflict = await versions();
  await assert.rejects(upload(), { status: 409 });
  assert.deepEqual(await attachment(), { file_name: 'new.pdf', storage_path: 'new.pdf' });
  beforeConflict.set('review_reports/alpha-report', (await versions()).get('review_reports/alpha-report'));
  assert.deepEqual(await versions(), beforeConflict, 'the stale upload left no audit event or other partial writes');

  const importProject = (await checkExistingRows('second review creation', [], () =>
    store.createProjectForUser(owner, { title: 'Import review' }))).selectedProjectId;
  const importKey = `review_projects/${importProject}`;
  const content = [
    '@article{a, title={Thermal tolerance}, author={North, A}, year={2020}}',
    '@article{b, title={Ocean acidification}, author={East, B}, year={2021}}'
  ].join('\n');
  await checkExistingRows('new import', [importKey], () =>
    store.createImportBatchForUser(owner, importProject, { format: 'bib', filename: 'test.bib', content }));
  const batch = await one('SELECT id FROM import_batches WHERE project_id = $1', [importProject]);
  const imported = (await sql.query('SELECT id FROM review_studies WHERE project_id = $1 ORDER BY position', [importProject])).rows;
  assert.equal(imported.length, 2);
  const importRows = [importKey, `import_batches/${batch.id}`];
  await checkExistingRows('edit batch', importRows, () => store.updateImportBatchForUser(owner, importProject, batch.id, {
    sourceName: 'Science', filename: 'changed.bib'
  }));
  assert.equal((await one('SELECT payload FROM import_batches WHERE id = $1', [batch.id])).payload.filename, 'changed.bib');
  await checkExistingRows('review batch', [...importRows, ...imported.map(item => `review_studies/${item.id}`)], () =>
    store.markImportBatchReviewedForUser(owner, importProject, batch.id));
  const reserve = study => store.updateScreeningCheckoutForUser(owner, {
    projectId: importProject, studyId: study.id, stage: 'title_abstract', action: 'acquire', checkoutId: study.id
  });
  const active = () => one('SELECT payload FROM review_screening_checkouts WHERE project_id = $1', [importProject]);
  const checkoutKey = `review_screening_checkouts/${importProject}`;
  await reserve(imported[0]);
  assert.equal((await active()).payload[0].studyId, imported[0].id);
  await checkExistingRows('remove imported citation', [...importRows, checkoutKey, `review_studies/${imported[0].id}`], () =>
    store.deleteImportStudyForUser(owner, importProject, batch.id, imported[0].id));
  assert.equal(await one('SELECT id FROM review_studies WHERE id = $1', [imported[0].id]), undefined);
  assert.equal(await active(), undefined);
  await reserve(imported[1]);
  assert.equal((await active()).payload[0].studyId, imported[1].id);
  await checkExistingRows('remove batch', [...importRows, checkoutKey, `review_studies/${imported[1].id}`], () =>
    store.deleteImportBatchForUser(owner, importProject, batch.id));
  assert.equal(await one('SELECT id FROM import_batches WHERE id = $1', [batch.id]), undefined);
  assert.equal(await one('SELECT id FROM review_studies WHERE project_id = $1', [importProject]), undefined);
  assert.equal(await active(), undefined);
  const history = (await sql.query('SELECT id FROM workflow_events WHERE entity = $1', [importProject])).rows;
  await checkExistingRows('delete review', [importKey, ...history.map(item => `workflow_events/${item.id}`)], () =>
    store.deleteProjectForUser(owner, importProject));
  assert.equal(await one('SELECT id FROM review_projects WHERE id = $1', [importProject]), undefined);
  const bravoRows = ['review_projects/bravo', 'review_studies/bravo-study', 'review_reports/bravo-report',
    'review_screening_checkouts/bravo', 'workflow_events/bravo-event'];
  await checkExistingRows('delete populated review', bravoRows, () => store.deleteProjectForUser('unrelated', 'bravo'));
  const remaining = await versions();
  for (const key of bravoRows) assert.ok(!remaining.has(key), `review deletion left ${key}`);

  // Two simultaneous first reads of an old count-only import must return the
  // same persisted IDs. The TRUNCATE guard remains active throughout.
  const legacyId = (await store.createProjectForUser(owner, { title: 'Count-only import' })).selectedProjectId;
  await sql.query('INSERT INTO import_batches (id, project_id, position, payload) VALUES ($1, $2, 0, $3)', [
    'legacy-batch', legacyId, {
      id: 'legacy-batch', projectId: legacyId, sourceName: 'Legacy', format: 'bib', filename: 'legacy.bib',
      status: 'committed', records: 2, parserWarnings: 0, uploadedBy: 'Owner', uploadedByUserId: owner
    }
  ]);
  const legacyStudies = async () => (await store.getAppStateForUser(owner)).studies
    .filter(study => study.projectId === legacyId).map(study => study.id).sort();
  const [first, second] = await checkExistingRows('legacy import', [`review_projects/${legacyId}`, 'import_batches/legacy-batch'],
    () => Promise.all([legacyStudies(), legacyStudies()]));
  assert.equal(first.length, 2);
  assert.deepEqual(second, first);
  assert.deepEqual(await checkExistingRows('legacy reload', [], legacyStudies), first);
  console.log('Targeted mutation checks passed for settings, users, reviews, invitations, extraction, PDFs, imports, concurrency and rollback.');
} finally {
  S3Client.prototype.send = originalSend;
  await postgres?.closePostgresStatePool();
  await sql?.end();
  Module._resolveFilename = originalResolve;
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
