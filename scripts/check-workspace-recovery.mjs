import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import React from "react";

// Use the same Babel harness as check-navigation to exercise the real request,
// boot and redirect effects, and the retry button without contacting a server.
const babel = createRequire(import.meta.url)("next/dist/compiled/babel/bundle");
const source = fs.readFileSync(new URL("../components/prisma-review-app.tsx", import.meta.url), "utf8");
const program = babel.parser().parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] }).program;
const top = program.body.map(node => node.declaration ?? node);
const body = top.find(node => node.id?.name === "PrismaReviewApp").body.body;
const text = node => source.slice(node.start, node.end);
const effects = body.filter(node => node.expression?.callee?.name === "useEffect");
const helpers = ["ApiRequestError", "apiRequest", "getErrorMessage", "normalizePathname", "isWorkspacePayload"];
function functionsFrom(module, name) {
  const contents = fs.readFileSync(new URL(module, import.meta.url), "utf8");
  return babel.parser().parse(contents, { sourceType: "module", plugins: ["typescript"] }).program.body
    .map(node => node.declaration ?? node)
    .filter(node => node.type === "FunctionDeclaration" && (!name || node.id.name === name))
    .map(node => contents.slice(node.start, node.end));
}
const code = babel.core().transformSync([
  fs.readFileSync(new URL("../lib/notificationPreferences.ts", import.meta.url), "utf8").replace(/^export /gm, ""),
  text(top.find(node => node.declarations?.some(item => item.id?.name === "defaultReviewSettings"))),
  ...functionsFrom("../lib/workflowSelectors.ts", "getDedupCandidateProjectId"),
  ...functionsFrom("../lib/projectWorkspace.ts"),
  ...top.filter(node => helpers.includes(node.id?.name)).map(text),
  ...body.filter(node => ["requestWorkspace", "startAuthenticatedSession", "handleLogin", "handleRegistration", "handleLogout"].includes(node.id?.name)).map(text),
  "function captureRender(sessionGeneration) {",
  ...body.filter(node => ["applyAppState", "savePaperComment", "acquireReviewCheckout"].includes(node.id?.name)).map(text),
  "return { applyAppState, savePaperComment, acquireReviewCheckout }; }",
  "function applyAppState(payload) { return captureRender(sessionGeneration).applyAppState(payload); }",
  "function render() {",
  text(effects.find(node => text(node).includes("loadServerSession()"))),
  text(effects.find(node => text(node).includes("applyPostAuthRedirect()"))),
  text(body.find(node => node.type === "IfStatement" && text(node).includes("authLoadingPanel"))),
  "return null; }"
].join("\n"), {
  filename: "workspace-recovery.tsx", configFile: false, babelrc: false,
  presets: [babel.presetReact(), babel.presetTypescript()]
}).code;

const user = { id: "reviewer", email: "reviewer@example.test", isAdmin: false };
const workspace = {
  currentUser: user, users: [user], authSettings: {}, reviewSettings: {},
  projects: [{ id: "review" }], imports: [], studies: [], reports: [], extractionTemplates: [],
  extractionResponses: [], extractionConsensus: [], decisions: [], workflowConflicts: [], events: [], dedupCandidates: []
};
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness(responses, pathname = "/projects/review/screen/title-abstract") {
  let slot = 0;
  const slots = [], requests = [], redirects = [], applied = [], authChanges = [], submissions = [];
  const scope = {
    React, Headers, Error, LoadProgress: () => null, BRAND_LOGO_ALT: "", BRAND_NAME: "", BRAND_TAGLINE: "",
    currentUser: { isAdmin: false }, isAuthenticated: false, isAuthResolved: false, workspaceProgress: {},
    workspaceAttempt: 0, workspaceLoadFailed: false, pendingRouteLabel: "", pathname,
    loginEmail: user.email, loginPassword: "test-password", pendingAuthAction: null,
    authSettings: { registrationEnabled: true }, captchaChallenge: { token: "captcha" },
    registerForm: { name: "Reviewer", email: user.email, organization: "Org", password: "test-password", captchaAnswer: "2" },
    routeSearch: "tab=open", requestedProjectId: pathname === "/sign-in" ? null : "review",
    window: { location: { pathname, replace: target => redirects.push(target) } },
    router: { replace: target => redirects.push(target) },
    async fetch(url, init) {
      requests.push(url);
      if (init?.method === "POST") submissions.push({ url, body: JSON.parse(init.body) });
      return responses.shift()();
    },
    async loadAuthConfig() { requests.push("/api/auth/config"); },
    applyPostAuthRedirect() { redirects.push("post-auth"); },
    blurActiveFormControl() {},
    switchAuthMode(mode) { scope.authMode = mode; },
    clearLoginPassword() { scope.loginPassword = ""; },
    resetRegisterForm() { scope.registerForm = { password: "" }; },
    clearRegisterCaptcha() { scope.registerForm.captchaAnswer = ""; },
    resetNewProjectForm() {},
    setTemporaryPasswordNotices() {},
    setAuthNotice(notice) { scope.authNotice = notice; },
    setLoginError(error) { scope.loginError = error; },
    setPendingAuthAction(action) { scope.pendingAuthAction = action; },
    initialWorkspace: { users: [], currentUserId: "guest" },
    sessionGeneration: 0, activeReviewRef: { current: { sessionGeneration: 0 } },
    commentVersions: { current: new Map() },
    confirmDiscardExtractionAnswers: () => true,
    setSessionGeneration(update) {
      scope.sessionGeneration = update(scope.sessionGeneration);
      scope.activeReviewRef.current.sessionGeneration = scope.sessionGeneration;
    },
    setWorkspace(update) {
      scope.workspace = typeof update === "function" ? update(scope.workspace) : update;
      scope.users = scope.workspace.users;
      scope.currentUserId = scope.workspace.currentUserId;
    },
    setReviewSettings(settings) { scope.reviewSettings = settings; },
    setReviewSettingsForm(settings) { scope.reviewSettingsForm = settings; },
    setSelectedProjectId(update) { scope.selectedProjectId = update(scope.selectedProjectId); },
    setAuthSettings(settings) { applied.push(settings); },
    syncNewProjectUserContext(profile) {
      scope.currentUser = profile;
      Object.assign(scope.activeReviewRef.current, { userId: profile.id, isAdmin: profile.isAdmin });
    },
    setLoginEmail(email) { scope.loginEmail = email; },
    setIsAuthenticated(value) { authChanges.push(value); scope.isAuthenticated = value; },
    setIsAuthResolved(value) { scope.isAuthResolved = value; },
    setWorkspaceProgress(value) { scope.workspaceProgress = value; },
    setWorkspaceLoadFailed(value) { scope.workspaceLoadFailed = value; },
    setWorkspaceAttempt(update) { scope.workspaceAttempt = typeof update === "function" ? update(scope.workspaceAttempt) : update; },
    useEffect(effect, deps) {
      const index = slot++, last = slots[index];
      if (last && deps.every((value, i) => Object.is(value, last.deps[i]))) return;
      last?.cleanup?.();
      slots[index] = { deps, cleanup: effect() };
    }
  };
  vm.runInNewContext(code, scope);
  const render = () => { slot = 0; return scope.render(); };
  render();
  return { scope, requests, redirects, applied, authChanges, submissions, render, unmount: () => slots.forEach(slot => slot.cleanup?.()) };
}

function findButton(node) {
  if (!React.isValidElement(node)) return null;
  if (node.type === "button") return node;
  return React.Children.toArray(node.props.children).map(findButton).find(Boolean);
}

for (const failure of [
  () => { throw new TypeError("Connection interrupted"); },
  () => Response.json({ error: "Sign in to continue." }, { status: 403 }),
  () => Response.json({ error: "Database unavailable" }, { status: 500 }),
  () => new Response("Bad gateway", { status: 502 }),
  () => new Response('{"currentUser":'),
  () => Response.json({ ...workspace, users: [] }),
  () => Response.json({ ...workspace, studies: null })
]) {
  const test = harness([failure, () => Response.json(workspace)]);
  await settle();
  const retry = findButton(test.render());
  assert.deepEqual(test.requests, ["/api/app-state"]);
  assert.deepEqual(test.authChanges, [], "temporary failures must not mark the user signed out");
  assert.deepEqual(test.applied, [], "a partial workspace must not replace client state");
  assert.deepEqual(test.redirects, [], "preserve the original review URL");
  assert.equal(test.scope.isAuthResolved, false);
  assert.ok(retry, "a failed workspace load must offer a retry");
  assert.match(React.Children.toArray(retry.props.children).join(""), /retry/i);
  retry.props.onClick();
  assert.ok(!findButton(test.render()), "hide the retry button while waiting");
  await settle();
  assert.equal(test.render(), null, "successful retry dismisses the loading panel");
  assert.equal(test.scope.reviewSettings.notificationDurationSeconds, 5, "older responses get the site default");
  assert.deepEqual(test.requests, ["/api/app-state", "/api/app-state"]);
  assert.deepEqual(test.authChanges, [true]);
  assert.deepEqual(test.applied, [workspace.authSettings]);
  assert.deepEqual(test.scope.currentUser, workspace.currentUser);
  assert.equal(test.scope.loginEmail, user.email);
  assert.deepEqual(test.redirects, []);
}

const expired = harness([() => Response.json({ error: "Session expired" }, { status: 401 })]);
await settle();
expired.render();
assert.deepEqual(expired.requests, ["/api/app-state", "/api/auth/config"]);
assert.deepEqual(expired.authChanges, [false]);
assert.deepEqual(expired.redirects, ["/sign-in?redirect=" + encodeURIComponent(expired.scope.pathname + "?tab=open")]);

const signedOut = () => Response.json({ error: "Sign in" }, { status: 401 });
const event = { preventDefault() {} };
for (const [action, endpoint] of [["handleLogin", "/api/auth/login"], ["handleRegistration", "/api/auth/register"]]) {
  const test = harness([
    signedOut, () => Response.json({ currentUser: user }),
    () => Response.json({ error: "Database unavailable" }, { status: 500 }), () => Response.json(workspace)
  ], "/sign-in");
  await settle();
  assert.equal(test.render(), null, "signed-out visitors can use the authentication form");
  test.scope.users = [{ id: "previous-account" }];
  await test.scope[action](event);
  assert.equal(test.scope.loginError, "");
  assert.equal(test.scope.loginPassword, "");
  assert.equal(test.scope.registerForm.password, "");
  assert.equal(test.scope.isAuthenticated, true);
  assert.equal(test.scope.isAuthResolved, false, "wait for the workspace before navigating");
  assert.deepEqual(Array.from(test.scope.users), [user], "the previous account is no longer active");
  assert.equal(test.scope.currentUserId, user.id);
  assert.deepEqual(test.applied, [], "the session response contains no workspace");
  assert.ok(test.render(), "present the loading panel after signing in");
  assert.deepEqual(test.requests, ["/api/app-state", "/api/auth/config", endpoint, "/api/app-state"]);
  await settle();
  const retry = findButton(test.render());
  assert.ok(retry, "a workspace failure after successful authentication must offer a retry");
  assert.equal(test.scope.isAuthenticated, true);
  assert.equal(test.scope.loginError, "");
  assert.deepEqual(test.redirects, [], "do not redirect until the workspace is ready");
  retry.props.onClick();
  test.render();
  await settle();
  test.render();
  assert.deepEqual(test.redirects, ["post-auth"]);
  assert.deepEqual(test.applied, [workspace.authSettings]);
  assert.deepEqual(test.requests, ["/api/app-state", "/api/auth/config", endpoint, "/api/app-state", "/api/app-state"]);
  assert.equal(test.submissions.length, 1, "retry must never submit passwords or registration a second time");
}

const verification = harness([signedOut, () => Response.json({ verificationRequired: true, message: "Verify your address." })], "/sign-in");
await settle();
verification.render();
await verification.scope.handleRegistration(event);
verification.render();
assert.equal(verification.scope.authNotice, "Verify your address.");
assert.equal(verification.scope.registerForm.password, "");
assert.equal(verification.scope.isAuthenticated, false);
assert.deepEqual(verification.requests, ["/api/app-state", "/api/auth/config", "/api/auth/register"]);

const denied = harness([signedOut, () => Response.json({ error: "Incorrect credentials" }, { status: 401 })], "/sign-in");
await settle();
denied.render();
await denied.scope.handleLogin(event);
denied.render();
assert.equal(denied.scope.loginError, "Incorrect credentials");
assert.equal(denied.scope.isAuthenticated, false);
assert.deepEqual(denied.requests, ["/api/app-state", "/api/auth/config", "/api/auth/login"]);

const maintenance = () => Response.json({ maintenance: true, error: "Maintenance" }, { status: 503 });
const blocked = harness([maintenance]);
const adminLogin = harness([maintenance], "/sign-in");
const outage = harness([() => new Response("Down", { status: 503 })], "/sign-in");
await settle();
blocked.render();
adminLogin.render();
assert.deepEqual(blocked.redirects, ["/maintenance"]);
assert.deepEqual(adminLogin.redirects, []);
assert.deepEqual(adminLogin.requests, ["/api/app-state", "/api/auth/config"], "admins can still sign in during maintenance");
assert.equal(adminLogin.scope.isAuthResolved, true);
assert.ok(findButton(outage.render()), "ordinary 503 responses stay retryable on sign-in");

const abandoned = harness([() => Response.json(workspace)]);
abandoned.unmount();
await settle();
assert.deepEqual(abandoned.applied, []);
assert.deepEqual(abandoned.authChanges, []);
assert.equal(abandoned.scope.isAuthResolved, false);

// A response for one review can arrive after navigating to another review.
const projectA = { id: "review", ownerId: "owner", ownerIds: ["owner"], memberIds: [user.id, "former"] };
const projectB = { id: "other", ownerId: "peer", ownerIds: ["peer"], memberIds: [user.id, "owner"] };
const local = { ...user, websiteTheme: "dark" };
const entity = (id, projectId = projectA.id) => ({ id, projectId });
const audit = (id, entity, day) => ({ id, entity, time: `2026-03-0${day}T08:00:00Z` });
const collections = ["imports", "studies", "reports", "extractionTemplates", "extractionResponses",
  "extractionConsensus", "decisions", "workflowConflicts"];
const both = {
  ...workspace, currentUser: local, projects: [projectA, projectB],
  users: [local, { id: "owner" }, { id: "peer" }, { id: "former" }],
  ...Object.fromEntries(collections.map(key => [key, [entity(key), entity(key + "-other", projectB.id)]])),
  dedupCandidates: [{ id: "pair", recordA: entity("studies") }, entity("other-pair", projectB.id)],
  events: [audit("old-report", "reports", 5), audit("foreign", "other-pair", 3), audit("old-pair", "pair", 1)]
};
const nextA = {
  ...workspace, projectScopeId: projectA.id, selectedProjectId: projectA.id,
  users: [user, { id: "owner" }, { id: "added" }],
  projects: [{ ...projectA, memberIds: [user.id, "added"], blindMode: true }],
  studies: [entity("new"), entity("studies")], decisions: [{ ...entity("my-vote"), userId: user.id }],
  events: [audit("new-event", "new", 4), audit("kept", "studies", 2)]
};
const nextB = {
  ...workspace, projectScopeId: projectB.id, projects: [projectB],
  users: [user, { id: "owner" }, { id: "peer" }],
  studies: [entity("edited-other", projectB.id)], events: [audit("new-other-event", "edited-other", 5)]
};
const { scope, applied } = harness([
  () => Response.json({ ...both, reviewSettings: { notificationDurationSeconds: 0 } })
], "/projects/other/screen/title-abstract");
await settle();
assert.equal(scope.reviewSettings.notificationDurationSeconds, 0, "manual dismissal applies to reviewers");
assert.equal(scope.reviewSettingsForm.notificationDurationSeconds, 0);
const before = scope.workspace;
scope.selectedProjectId = projectB.id;
scope.activeView = "screening";
scope.selectedProject = projectA;
Object.assign(scope.activeReviewRef.current, { projectId: projectB.id, userId: user.id, view: scope.activeView });
assert.equal(scope.applyAppState(nextA), false, "late results do not advance a different review's queue");
const ids = items => Array.from(items, item => item.id);
assert.deepEqual(ids(scope.workspace.projects), ["review", "other"]);
assert.equal(scope.workspace.projects[1], before.projects[1]);
assert.equal(scope.selectedProjectId, projectB.id, "scoped data cannot switch the current project");
assert.deepEqual(ids(scope.workspace.studies), ["new", "studies", "studies-other"]);
assert.deepEqual(ids(scope.workspace.decisions), ["my-vote", "decisions-other"], "blind mode removes locally cached peer votes");
assert.deepEqual(ids(scope.workspace.dedupCandidates), ["other-pair"]);
assert.deepEqual(ids(scope.workspace.events), ["new-event", "foreign", "kept"], "events for deleted entities are removed");
assert.deepEqual(ids(scope.users), [user.id, "owner", "peer", "added"], "retain other members and remove former teammates");
assert.equal(scope.users[0].websiteTheme, "dark", "an older checkout cannot undo local profile edits");
for (const key of collections) {
  assert.equal(scope.workspace[key].at(-1), before[key][1], `retain unrelated ${key}`);
  if (!["studies", "decisions"].includes(key)) assert.equal(scope.workspace[key].length, 1, `remove deleted ${key}`);
}
assert.equal(applied.length, 1, "project snapshots do not reset global settings");
assert.deepEqual(ids(before.studies), ["studies", "studies-other"], "the previous snapshot remains immutable");
assert.throws(() => scope.applyAppState(nextB), /different review/);
assert.throws(() => scope.applyAppState({ ...nextA, decisions: [entity("wrong", projectB.id)] }), /different review/);
assert.throws(() => scope.applyAppState({ ...nextA, events: both.events }), /unexpected audit/);
scope.selectedProject = projectB;
assert.equal(scope.applyAppState(nextB), true);
assert.deepEqual(ids(scope.workspace.studies), ["new", "studies", "edited-other"], "later responses compose with earlier changes");
assert.deepEqual(ids(scope.workspace.events), ["new-other-event", "new-event", "kept"]);
const latest = scope.workspace;
const oldRender = scope.captureRender(scope.sessionGeneration);
let finishCheckout;
scope.apiRequest = () => new Promise(resolve => { finishCheckout = resolve; });
const pendingCheckout = oldRender.acquireReviewCheckout({ projectId: projectA.id });
scope.apiRequest = async () => ({ ...nextA, studies: [{ ...entity("new"), comments: [{ text: "saved" }] }],
  events: [audit("comment", "new", 6)] });
await oldRender.savePaperComment(projectA.id, "new", "saved");
finishCheckout(nextA);
assert.equal(await pendingCheckout, null, "an older checkout cannot undo a new comment");
scope.apiRequest = async () => nextA;
assert.equal(await oldRender.acquireReviewCheckout({ projectId: projectA.id }), nextA, "the next checkout can refresh the review");
assert.equal(scope.workspace.studies[0].comments[0].text, "saved");
assert.equal(scope.workspace.decisions, latest.decisions, "comment saves leave current decisions intact");
assert.deepEqual(ids(scope.workspace.events), ["comment", "new-other-event"]);
const saved = scope.workspace;
scope.applyAppState({ ...nextB, currentUser: { ...user, id: "previous" }, users: [{ ...user, id: "previous" }] });
assert.equal(scope.workspace, saved, "ignore a delayed response for a previous account");
const admin = { ...local, isAdmin: true };
const adminResponse = { ...nextB, currentUser: admin, users: [admin, { id: "peer", email: "private@example.test" }] };
assert.equal(scope.applyAppState(adminResponse), false, "an older role cannot advance the active queue");
assert.equal(scope.mergeProjectWorkspace(saved, adminResponse, projectB.id), saved, "role changes also invalidate queued state updates");
assert.equal(scope.workspace, saved, "an old administrator response cannot restore private profiles after demotion");
scope.applyAppState({ ...both, users: [admin, { id: "unrelated" }], currentUser: admin });
scope.applyAppState(adminResponse);
assert.deepEqual(ids(scope.users), [admin.id, "unrelated", "peer"], "admin snapshots retain unrelated directory entries");
assert.equal(scope.users.at(-1).email, "private@example.test");
let finishComment;
scope.apiRequest = () => new Promise(resolve => { finishComment = resolve; });
const oldComment = oldRender.savePaperComment(projectA.id, "studies", "old comment");
scope.apiRequest = async () => ({ ok: true });
await scope.handleLogout();
scope.startAuthenticatedSession({ currentUser: local });
scope.applyAppState(both);
const signedInAgain = scope.workspace;
assert.equal(oldRender.applyAppState(nextB), false, "logout invalidates pending requests even for the same account");
finishComment({ ...nextA, studies: [{ ...entity("studies"), comments: [{ text: "old comment" }] }] });
await oldComment;
assert.equal(scope.workspace, signedInAgain, "stale responses cannot modify the new session");
assert.equal(scope.applyAppState(nextB), true, "fresh responses still work after sign-in");
assert.notEqual(scope.workspace, signedInAgain);
scope.applyAppState({ ...workspace, projects: [projectA] });
const afterDeletion = scope.workspace;
scope.applyAppState(nextB);
assert.equal(scope.workspace, afterDeletion, "ignore a delayed response for a deleted review");
console.log("Workspace checks passed for sign-in, registration, verification, retry, expired sessions, maintenance, unmount and project-scoped updates.");
