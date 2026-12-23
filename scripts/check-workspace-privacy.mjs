import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prismatica-workspace-'));
const db = path.join(temp, 'db');
const originalResolve = Module._resolveFilename;
let pgCtl;
let started = false;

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
  Module._resolveFilename = function (request, parent, ...args) {
    if (request.startsWith('@/')) request = path.join(out, request.slice(2));
    return originalResolve.call(this, request, { ...parent, paths: [...(parent?.paths ?? []), path.join(root, 'node_modules')] }, ...args);
  };
  Object.assign(process.env, {
    PRISMATICA_STORAGE_MODE: 'file', PRISMATICA_DATA_FILE: path.join(temp, 'state.json'),
    PRISMATICA_OBJECT_STORAGE_PROVIDER: 'local', PRISMATICA_USERS_SYNC_POSTGRES: 'false'
  });
  const store = require(path.join(out, 'lib/serverStore.js'));
  const { reviewProjects, screeningStudies } = require(path.join(out, 'lib/prismaData.js'));
  const password = 'workspace-test-password';
  const passwordSalt = 'workspace-test-salt';
  const passwordHash = scryptSync(password, passwordSalt, 64).toString('hex');
  const users = ['admin-root', 'owner', 'deputy', 'reviewer', 'peer', 'unrelated', 'solo', 'admin-member'].map(id => ({
    id, isAdmin: id.startsWith('admin-'), name: `Name of ${id}`, initials: id.slice(0, 2).toUpperCase(),
    email: `${id}@example.test`, organization: `Private organization ${id}`, title: 'Reviewer',
    timezone: 'Europe/Rome', avatarColor: '#36485a', websiteTheme: 'dark', websitePalette: 'coffee',
    websiteWidth: 'limited', passwordSalt, passwordHash, emailAuth: { sessionVersion: `session-${id}` }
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

  function exercise(mode) {
    const login = store.loginUser(reviewer.email, password);
    checkWorkspace(login, reviewer, team, 'login');
    assert.deepEqual(ids(login.projects), [shared.id]);
    checkWorkspace(store.getAppStateForUser(reviewer.id), reviewer, team, 'workspace reload');
    checkWorkspace(store.getAppStateForUser(coOwner.id), coOwner, team, 'co-owner access');
    checkWorkspace(store.getAppStateForUser(peer.id), peer, [...team, unrelated], 'overlapping teams');
    checkWorkspace(store.getAppStateForUser(solo.id), solo, [solo], 'account without reviews');
    checkWorkspace(store.getAppStateForUser(admin.id), admin, users, 'administrator directory');

    // A guessed ID cannot turn an unrelated account into a teammate.
    assert.throws(() => store.createProjectForUser(owner.id, { title: 'Guessed ID', memberIds: [solo.id] }), { status: 400 });
    assert.throws(() => store.updateProjectMembersForUser(owner.id, shared.id,
      [...shared.memberIds, solo.id], shared.ownerIds, 'Add a reviewer'), { status: 400 });
    assert.throws(() => store.updateProjectMembersForUser(owner.id, shared.id,
      shared.memberIds, [...shared.ownerIds, solo.id], 'Add a co-owner'), { status: 400 });
    assert.throws(() => store.removeProjectMemberForUser(owner.id, shared.id, solo.id), { status: 404 });
    assert.deepEqual(store.getAppStateForUser(solo.id).projects, []);

    const created = store.createProjectForUser(owner.id, { title: 'Known team', memberIds: [reviewer.id] });
    const updated = store.updateProjectMembersForUser(owner.id, created.selectedProjectId,
      [reviewer.id, coOwner.id], [owner.id], 'Add an existing teammate');
    assert.deepEqual(updated.projects.find(project => project.id === created.selectedProjectId).memberIds.slice().sort(),
      ids([owner, reviewer, coOwner]));
    checkWorkspace(updated, owner, team, 'existing teammate selection');

    // Mutation responses use a full server-side snapshot, including unrelated accounts.
    const invited = store.inviteUserToProjectForUser(owner.id, shared.id, { name: solo.name, email: solo.email });
    assert.equal(invited.createdUserId, undefined);
    assert.equal(invited.temporaryPassword, undefined, 'inviting an existing account preserves its credentials');
    checkWorkspace(invited, owner, [...team, solo], 'team invitation');
    checkWorkspace(store.loginUser(solo.email, password), solo, [...team, solo], 'new membership');
    const removed = store.removeProjectMemberForUser(owner.id, shared.id, solo.id);
    checkWorkspace(removed, owner, team, 'team removal');
    checkWorkspace(store.getAppStateForUser(solo.id), solo, [solo], 'revoked membership');
    const newInvite = store.inviteUserToProjectForUser(owner.id, shared.id, {
      name: 'New Reviewer', email: 'private-alias@example.test'
    });
    const joined = newInvite.users.find(user => user.name === 'New Reviewer');
    assert.ok(joined);
    assert.equal(newInvite.createdUserId, joined.id, 'the sync route can identify a new account without the email field');
    assert.doesNotMatch(joined.id, /private-alias|example-test/, 'new account IDs must not encode email addresses');
    checkWorkspace(newInvite, owner, [...team, joined], 'new account invitation');

    // Historical votes in an unblinded review outlive team membership.
    const remaining = [...team.filter(person => person !== peer), joined];
    const afterRemoval = store.removeProjectMemberForUser(owner.id, shared.id, peer.id);
    for (const payload of [afterRemoval, store.getAppStateForUser(owner.id)]) {
      checkWorkspace(payload, owner, remaining, 'former reviewer');
      assert.deepEqual(payload.decisions.find(item => item.id === decision.id), decision,
        'removing a teammate must not remove their historical vote');
    }

    const { captcha } = store.getPublicAuthConfig();
    const [left, right] = captcha.question.match(/\d+/g).map(Number);
    const signup = store.registerUser({
      name: 'New Account', email: 'new-signup@example.test', organization: 'New Lab', password,
      captchaToken: captcha.token, captchaAnswer: String(left + right)
    });
    checkWorkspace(signup, signup.currentUser, [signup.currentUser], 'first workspace after registration');
    assert.doesNotMatch(signup.currentUser.id, /new-signup|example-test/);
    const provisioned = store.adminCreateUserForUser(admin.id, {
      name: 'Created Account', email: 'admin-created@example.test', organization: 'New Lab'
    });
    assert.doesNotMatch(provisioned.createdUserId, /admin-created|example-test/);
    console.log(`${mode} workspace privacy checks passed for login, reload, overlapping reviews, invitations and removals.`);
  }

  fs.writeFileSync(process.env.PRISMATICA_DATA_FILE, JSON.stringify(fixture));
  exercise('File');

  const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  pgCtl = path.join(bin, 'pg_ctl');
  execFileSync(path.join(bin, 'initdb'), ['-D', db, '-A', 'trust', '-U', 'workspace-test', '--no-locale']);
  execFileSync(pgCtl, ['-D', db, '-l', path.join(temp, 'postgres.log'), '-o', `-k ${temp} -c listen_addresses=''`, '-w', 'start']);
  started = true;
  process.env.DATABASE_URL = `postgresql://workspace-test@localhost/postgres?host=${encodeURIComponent(temp)}`;
  process.env.PRISMATICA_STORAGE_MODE = 'postgres';
  execFileSync(process.execPath, ['scripts/initialize-postgres.mjs'], { cwd: root });
  const bridge = (action, data) => JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts/postgres-state-io.mjs'), action], {
    cwd: root, encoding: 'utf8', input: JSON.stringify(data)
  }));
  bridge('write', fixture);
  for (const [actor, expected] of [[reviewer, team], [solo, [solo]], [admin, users]]) {
    const { state } = bridge('read-workspace-state', { userId: actor.id, excludedUserIds: [] });
    assert.deepEqual(ids(state.users), ids(expected), 'PostgreSQL must scope accounts before serializing workspace data');
    for (const person of state.users) {
      if (actor.isAdmin || person.id === actor.id) continue;
      for (const field of ['email', 'organization', 'timezone', 'websiteTheme', 'websitePalette', 'websiteWidth']) {
        assert.ok(!(field in person), `PostgreSQL serialized a collaborator's ${field}`);
      }
    }
  }
  exercise('PostgreSQL');
} finally {
  Module._resolveFilename = originalResolve;
  if (started) execFileSync(pgCtl, ['-D', db, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(temp, { recursive: true, force: true });
}
