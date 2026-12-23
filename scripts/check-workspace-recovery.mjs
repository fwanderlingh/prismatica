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
  "function render() {",
  ...body.filter(node => ["retryWorkspace", "applyAppState"].includes(node.id?.name)).map(text),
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
  const slots = [], requests = [], redirects = [], applied = [], authChanges = [];
  const scope = {
    React, Headers, Error, LoadProgress: () => null, BRAND_LOGO_ALT: "", BRAND_NAME: "", BRAND_TAGLINE: "",
    currentUser: { isAdmin: false }, isAuthenticated: false, isAuthResolved: false, workspaceProgress: {},
    workspaceAttempt: 0, workspaceLoadFailed: false, pendingRouteLabel: "", pathname,
    routeSearch: "tab=open", requestedProjectId: pathname === "/sign-in" ? null : "review",
    window: { location: { pathname, replace: target => redirects.push(target) } },
    router: { replace: target => redirects.push(target) },
    async fetch(url) { requests.push(url); return responses.shift()(); },
    async loadAuthConfig() { requests.push("/api/auth/config"); },
    ...Object.fromEntries(["setReviewSettings", "setReviewSettingsForm", "setUsers", "setProjects", "setImports",
      "setStudies", "setReports", "setExtractionTemplates", "setExtractionResponses", "setExtractionConsensus",
      "setDecisions", "setServerWorkflowConflicts", "setEvents", "setDedupCandidates", "setCurrentUserId",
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
  return { scope, requests, redirects, applied, authChanges, render, unmount: () => slots.forEach(slot => slot.cleanup?.()) };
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
console.log("Workspace recovery checks passed for transport errors, invalid payloads, retry, expired sessions, maintenance and unmount.");
