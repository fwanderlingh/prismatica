import assert from 'node:assert/strict';
import { copyPostgresQueries } from './postgres-test-helpers.mjs';
import { execFileSync } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-workspace-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
let pgCtl;
let started = false;

async function checkPostgresPool(store, postgresState, fixture, reviewer, password) {
  const { runPostgresStateIo, closePostgresStatePool } = postgresState;
  const observer = new Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
  try {
    // Limit the wait even if a future regression blocks Node's event loop.
    await observer.query("ALTER DATABASE postgres SET lock_timeout = '6s'");
    Object.assign(process.env, {
      PRISMATICA_DATA_FILE: path.join(temp, 'missing.json'),
      PRISMATICA_ADMIN_EMAIL: 'first@example.test', PRISMATICA_ADMIN_PASSWORD: 'first-admin-password'
    });
    const firstLogin = () => store.loginUser('first@example.test', 'first-admin-password');
    await observer.query('BEGIN; LOCK TABLE review_projects, review_studies, review_settings IN ACCESS EXCLUSIVE MODE');
    try {
      const admins = await Promise.all([firstLogin(), firstLogin()]);
      assert.deepEqual(admins.map(payload => payload.currentUser.id), ['admin-root', 'admin-root']);
    } finally {
      await observer.query('ROLLBACK');
    }
    assert.equal((await runPostgresStateIo('read')).users.length, 1);
    assert.equal((await runPostgresStateIo('write', { ...fixture, __initializeIfEmpty: true })).updated, false,
      'a late bootstrap cannot replace an initialized workspace');
    await closePostgresStatePool();

    await runPostgresStateIo('write', fixture);
    const sessions = async () => (await observer.query(`
      SELECT pid, state FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      ORDER BY pid
    `)).rows;
    const initial = await sessions();
    assert.equal(initial.length, 1);
    for (let i = 0; i < 12; i++) {
      assert.equal((await store.getUserSessionState(reviewer.id)).version, reviewer.emailAuth.sessionVersion);
    }
    assert.deepEqual(await sessions(), initial, 'sequential requests reuse the same database connection');

    await observer.query('BEGIN; LOCK TABLE review_studies IN ACCESS EXCLUSIVE MODE');
    const waiting = async () => (await observer.query(`
      SELECT 1 FROM pg_locks WHERE relation = 'review_studies'::regclass AND NOT granted
    `)).rowCount > 0;
    const workspace = store.getAppStateForUser(reviewer.id);
    // Observe rejections even when the query fails before the lock check.
    workspace.catch(() => {});
    try {
      const deadline = Date.now() + 3000;
      while (!await waiting() && Date.now() < deadline) await delay(10);
      assert.ok(await waiting(), 'the workspace request reached the locked table');
      const login = await store.loginUser(reviewer.email, password);
      assert.equal(login.currentUser.id, reviewer.id);
      assert.equal(login.sessionVersion, reviewer.emailAuth.sessionVersion);
      assert.equal((await store.getUserSessionState(reviewer.id)).version, reviewer.emailAuth.sessionVersion);
      assert.ok(await waiting(), 'login and session validation finished while the workspace read was still blocked');
    } finally {
      await observer.query('ROLLBACK');
    }
    assert.equal((await workspace).currentUser.id, reviewer.id);
    assert.ok((await sessions()).every(row => row.state === 'idle'), 'no transactions remain open');

    // Fail after DELETE and the first INSERT, then verify the committed users survived.
    await assert.rejects(runPostgresStateIo('write', { ...fixture, users: [reviewer, reviewer] }), /database code 23505/);
    assert.equal((await runPostgresStateIo('read')).users.length, fixture.users.length);
    assert.equal(postgresState.getPostgresStatePool().waitingCount, 0);
    // A migrated administrator with incomplete details cannot block another
    // valid administrator or the login of a regular reviewer.
    const [admin] = (await observer.query("SELECT email, created_at FROM app_users WHERE id = 'admin-root'")).rows;
    await observer.query("UPDATE app_users SET email = '', created_at = '2000-01-01' WHERE id = 'admin-root'");
    try {
      assert.equal((await store.getUserSessionState(reviewer.id)).version, reviewer.emailAuth.sessionVersion);
      assert.equal((await store.loginUser(reviewer.email, password)).currentUser.id, reviewer.id);
    } finally {
      await observer.query("UPDATE app_users SET email = $1, created_at = $2 WHERE id = 'admin-root'", [admin.email, admin.created_at]);
    }
    console.log('PostgreSQL pool checks passed for concurrent bootstrap, reuse, session reads during lock waits and rollback.');
  } finally {
    await observer.end();
  }
}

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
  Object.assign(process.env, {
    PRISMATICA_STORAGE_MODE: 'file', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'local', PRISMATICA_USERS_SYNC_POSTGRES: 'false'
  });
  postgresState = require(path.join(out, 'lib/postgresState.js'));
  const store = require(path.join(out, 'lib/serverStore.js'));
  const { reviewProjects, screeningStudies } = require(path.join(out, 'lib/prismaData.js'));
  const password = 'workspace-test-password';
  const passwordSalt = 'workspace-test-salt';
  const passwordHash = scryptSync(password, passwordSalt, 64).toString('hex');
  const users = ['admin-root', 'owner', 'deputy', 'reviewer', 'peer', 'unrelated', 'solo', 'admin-member'].map(id => ({
    id, isAdmin: id.startsWith('admin-'), name: `Name of ${id}`, initials: id.slice(0, 2).toUpperCase(),
    email: `${id}@example.test`, organization: `Private organization ${id}`, title: 'Reviewer',
    timezone: 'Europe/Rome', avatarColor: '#36485a', websiteTheme: 'dark', websitePalette: 'coffee',
    websiteWidth: 'limited',
    passwordSalt, passwordHash, emailAuth: { sessionVersion: `session-${id}` }
  }));
  const [admin, owner, coOwner, reviewer, peer, unrelated, solo, adminMember] = users;
  const shared = {
    ...reviewProjects[0], id: 'shared', blindMode: false, ownerId: owner.id, ownerIds: [owner.id, coOwner.id],
    memberIds: [reviewer.id, peer.id, adminMember.id]
  };
  // Sharing one teammate does not confer access to their other review or its members.
  const other = { ...shared, id: 'other', ownerId: peer.id, ownerIds: [peer.id], memberIds: [unrelated.id] };
  const study = { ...screeningStudies[0], id: 'paper', projectId: shared.id };
  const decision = {
    id: 'peer-vote', projectId: shared.id, studyId: study.id, stage: 'title_abstract',
    userId: peer.id, userName: peer.name, decisionValue: 'include', isCurrent: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  const fixture = { version: 1, users, projects: [shared, other], studies: [study], decisions: [decision] };
  const team = [owner, coOwner, reviewer, peer, adminMember];
  const ids = records => records.map(record => record.id).sort();

  function checkWorkspace(payload, actor, visible, label) {
    assert.deepEqual(ids(payload.users), ids(visible), `${label} should include only the authorized users`);
    assert.equal(payload.currentUser.email, actor.email);
    assert.equal(payload.currentUser.websitePalette, actor.websitePalette);
    assert.ok(!('notificationDurationSeconds' in payload.currentUser));
    assert.ok(payload.users.every(person => !('notificationDurationSeconds' in person)));
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes(passwordHash) && !serialized.includes(passwordSalt));
    assert.doesNotMatch(serialized, /"emailAuth"|"sessionVersion"/);
    for (const profile of visible) {
      const item = payload.users.find(user => user.id === profile.id);
      assert.equal(item.name, profile.name);
      if (actor.isAdmin || profile === actor) {
        assert.equal(item.email, profile.email);
        assert.equal(item.organization, profile.organization);
      } else {
        assert.deepEqual(Object.keys(item).sort(), ['avatarColor', 'id', 'initials', 'name', 'title'],
          `${label} should give every teammate the same limited profile`);
      }
    }
    if (!actor.isAdmin) {
      for (const person of users.filter(user => user !== actor)) {
        assert.ok(!serialized.includes(person.email) && !serialized.includes(person.organization),
          `${label} disclosed private profile data outside the directory`);
      }
    }
  }

  async function exercise(mode) {
    const before = mode === 'File' && JSON.parse(fs.readFileSync(process.env.PRISMATICA_DATA_FILE, 'utf8'));
    const login = await store.loginUser(reviewer.email, password);
    const { emailAuth, passwordHash: hash, passwordSalt: salt, ...profile } = reviewer;
    assert.deepEqual(login, { currentUser: profile, sessionVersion: emailAuth.sessionVersion });
    if (before) {
      const after = JSON.parse(fs.readFileSync(process.env.PRISMATICA_DATA_FILE, 'utf8'));
      for (const key of ['projects', 'studies', 'decisions']) {
        assert.deepEqual(after[key], before[key], `signing in must leave stored ${key} unchanged`);
      }
    }
    const initial = await store.getAppStateForUser(login.currentUser.id);
    checkWorkspace(initial, reviewer, team, 'first workspace after login');
    assert.deepEqual(ids(initial.projects), [shared.id]);
    checkWorkspace(await store.getAppStateForUser(reviewer.id), reviewer, team, 'workspace reload');
    checkWorkspace(await store.getAppStateForUser(coOwner.id), coOwner, team, 'co-owner access');
    checkWorkspace(await store.getAppStateForUser(peer.id), peer, [...team, unrelated], 'overlapping teams');
    checkWorkspace(await store.getAppStateForUser(solo.id), solo, [solo], 'account without reviews');
    checkWorkspace(await store.getAppStateForUser(admin.id), admin, users, 'administrator directory');

    assert.equal(initial.reviewSettings.notificationDurationSeconds, 5);
    for (const actor of [reviewer, owner]) {
      await assert.rejects(store.updateReviewSettingsForUser(actor.id, { notificationDurationSeconds: 0 }), { status: 403 });
    }
    for (const invalid of [-1, 1, 45, null, false, "0", "5", []]) {
      await assert.rejects(store.updateReviewSettingsForUser(admin.id, { notificationDurationSeconds: invalid }), { status: 400 });
    }
    for (const seconds of [3, 5, 8, 12, 0]) {
      const saved = await store.updateReviewSettingsForUser(admin.id, { notificationDurationSeconds: seconds });
      assert.equal(saved.reviewSettings.notificationDurationSeconds, seconds);
      assert.equal(saved.message, 'Global review settings saved.');
      assert.equal((await store.getAppStateForUser(reviewer.id)).reviewSettings.notificationDurationSeconds, seconds);
    }
    await store.updateReviewSettingsForUser(admin.id, { pdfUploadMaxSizeMb: 23 });
    for (const actor of [admin, reviewer, solo]) {
      const snapshot = await store.getAppStateForUser(actor.id);
      assert.equal(snapshot.reviewSettings.notificationDurationSeconds, 0, 'unrelated updates preserve the site duration');
      assert.equal(snapshot.reviewSettings.pdfUploadMaxSizeMb, 23);
    }

    // A guessed ID cannot turn an unrelated account into a teammate.
    await assert.rejects(() => store.createProjectForUser(owner.id, { title: 'Guessed ID', memberIds: [solo.id] }), { status: 400 });
    await assert.rejects(() => store.updateProjectMembersForUser(owner.id, shared.id,
      [...shared.memberIds, solo.id], shared.ownerIds, 'Add a reviewer'), { status: 400 });
    await assert.rejects(() => store.updateProjectMembersForUser(owner.id, shared.id,
      shared.memberIds, [...shared.ownerIds, solo.id], 'Add a co-owner'), { status: 400 });
    await assert.rejects(() => store.removeProjectMemberForUser(owner.id, shared.id, solo.id), { status: 404 });
    assert.deepEqual((await store.getAppStateForUser(solo.id)).projects, []);

    const created = await store.createProjectForUser(owner.id, { title: 'Known team', memberIds: [reviewer.id] });
    const updated = await store.updateProjectMembersForUser(owner.id, created.selectedProjectId,
      [reviewer.id, coOwner.id], [owner.id], 'Add an existing teammate');
    assert.deepEqual(updated.projects.find(project => project.id === created.selectedProjectId).memberIds.slice().sort(),
      ids([owner, reviewer, coOwner]));
    checkWorkspace(updated, owner, team, 'existing teammate selection');

    // Mutation responses use a full server-side snapshot, including unrelated accounts.
    const invited = await store.inviteUserToProjectForUser(owner.id, shared.id, { name: solo.name, email: solo.email });
    assert.equal(invited.createdUserId, undefined);
    assert.equal(invited.temporaryPassword, undefined, 'inviting an existing account preserves its credentials');
    checkWorkspace(invited, owner, [...team, solo], 'team invitation');
    const invitedLogin = await store.loginUser(solo.email, password);
    checkWorkspace(await store.getAppStateForUser(invitedLogin.currentUser.id), solo, [...team, solo], 'new membership');
    const removed = await store.removeProjectMemberForUser(owner.id, shared.id, solo.id);
    checkWorkspace(removed, owner, team, 'team removal');
    checkWorkspace(await store.getAppStateForUser(solo.id), solo, [solo], 'revoked membership');
    const newInvite = await store.inviteUserToProjectForUser(owner.id, shared.id, {
      name: 'New Reviewer', email: 'private-alias@example.test'
    });
    const joined = newInvite.users.find(user => user.name === 'New Reviewer');
    assert.ok(joined);
    assert.equal(newInvite.createdUserId, joined.id, 'the sync route can identify a new account without the email field');
    assert.doesNotMatch(joined.id, /private-alias|example-test/, 'new account IDs must not encode email addresses');
    checkWorkspace(newInvite, owner, [...team, joined], 'new account invitation');

    // Historical votes in an unblinded review outlive team membership.
    const remaining = [...team.filter(person => person !== peer), joined];
    const afterRemoval = await store.removeProjectMemberForUser(owner.id, shared.id, peer.id);
    for (const payload of [afterRemoval, await store.getAppStateForUser(owner.id)]) {
      checkWorkspace(payload, owner, remaining, 'former reviewer');
      assert.deepEqual(payload.decisions.find(item => item.id === decision.id), decision,
        'removing a teammate must not remove their historical vote');
    }

    const { captcha } = await store.getPublicAuthConfig();
    const [left, right] = captcha.question.match(/\d+/g).map(Number);
    const signup = await store.registerUser({
      name: 'New Account', email: 'new-signup@example.test', organization: 'New Lab', password,
      captchaToken: captcha.token, captchaAnswer: String(left + right)
    });
    assert.deepEqual(Object.keys(signup).sort(), ['currentUser', 'sessionVersion', 'verificationRequired']);
    assert.equal(signup.verificationRequired, false);
    checkWorkspace(await store.getAppStateForUser(signup.currentUser.id), signup.currentUser, [signup.currentUser],
      'first workspace after registration');
    assert.doesNotMatch(signup.currentUser.id, /new-signup|example-test/);
    const provisioned = await store.adminCreateUserForUser(admin.id, {
      name: 'Created Account', email: 'admin-created@example.test', organization: 'New Lab'
    });
    assert.doesNotMatch(provisioned.createdUserId, /admin-created|example-test/);
    console.log(`${mode} workspace privacy checks passed for login, reload, overlapping reviews, invitations and removals.`);
  }

  fs.writeFileSync(process.env.PRISMATICA_DATA_FILE, JSON.stringify(fixture));
  await exercise('File');

  const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  pgCtl = path.join(bin, 'pg_ctl');
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'workspace-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  process.env.DATABASE_URL = `postgresql://workspace-test@localhost/postgres?host=${encodeURIComponent(temp)}`;
  process.env.PRISMATICA_STORAGE_MODE = 'postgres';
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  const { runPostgresStateIo } = postgresState;
  await checkPostgresPool(store, postgresState, fixture, reviewer, password);
  for (const [actor, expected] of [[reviewer, team], [solo, [solo]], [admin, users]]) {
    const { state } = await runPostgresStateIo('read-workspace-state', { userId: actor.id, excludedUserIds: [] });
    assert.deepEqual(ids(state.users), ids(expected), 'PostgreSQL must scope accounts before serializing workspace data');
    for (const person of state.users) {
      if (actor.isAdmin || person.id === actor.id) continue;
      for (const field of ['email', 'organization', 'timezone', 'websiteTheme', 'websitePalette', 'websiteWidth', 'notificationDurationSeconds']) {
        assert.ok(!(field in person), `PostgreSQL serialized a collaborator's ${field}`);
      }
    }
  }
  await exercise('PostgreSQL');

  // Exercise an actual pooled read above the old subprocess output limit.
  const bytes = 21 * 1024 * 1024;
  await runPostgresStateIo('write', { ...fixture, projects: [{ ...shared, description: 'x'.repeat(bytes) }, other] });
  const login = await store.loginUser(reviewer.email, password);
  assert.deepEqual(Object.keys(login).sort(), ['currentUser', 'sessionVersion']);
  const workspace = await store.getAppStateForUser(login.currentUser.id);
  assert.equal(workspace.projects.find(project => project.id === shared.id).description.length, bytes);
} finally {
  await postgresState?.closePostgresStatePool();
  Module._resolveFilename = originalResolve;
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
