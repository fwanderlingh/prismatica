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
const code = babel.core().transformSync([
  ...top.filter(node => helpers.includes(node.id?.name)).map(text),
  ...body.filter(node => ["requestWorkspace", "startAuthenticatedSession", "applyAppState", "handleLogin", "handleRegistration"].includes(node.id?.name)).map(text),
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
    setUsers(users) { scope.users = users; },
    setCurrentUserId(id) { scope.currentUserId = id; },
    ...Object.fromEntries(["setReviewSettings", "setReviewSettingsForm", "setProjects", "setImports",
      "setStudies", "setReports", "setExtractionTemplates", "setExtractionResponses", "setExtractionConsensus",
      "setDecisions", "setServerWorkflowConflicts", "setEvents", "setDedupCandidates",
      "setSelectedProjectId"].map(name => [name, () => {}])),
    setAuthSettings(settings) { applied.push(settings); },
    syncNewProjectUserContext(profile) { scope.currentUser = profile; },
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
console.log("Workspace checks passed for sign-in, registration, verification, retry, expired sessions, maintenance and unmount.");
