import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prismatica-feedback-"));
const originalResolve = Module._resolveFilename;
let passed = 0;

async function check(name, run) {
  try {
    await run();
    passed++;
  } catch (error) {
    throw new Error(name, { cause: error });
  }
}

try {
  const config = path.join(temp, "tsconfig.json");
  fs.writeFileSync(config, JSON.stringify({
    compilerOptions: {
      target: "ES2020", module: "Node16", moduleResolution: "Node16", jsx: "react-jsx", esModuleInterop: true,
      noEmitOnError: true, strict: true, skipLibCheck: true, types: ["node", "react"],
      typeRoots: [path.join(root, "node_modules/@types")], rootDir: root, outDir: temp,
      paths: { "@/*": [path.join(root, "*")] }
    },
    files: [path.join(root, "components/notifications.tsx")]
  }));
  execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", config], { stdio: "inherit" });
  Module._resolveFilename = function(name, parent, ...args) {
    if (name.startsWith("@/")) name = path.join(temp, name.slice(2));
    return originalResolve.call(this, name, { ...parent, paths: [...(parent?.paths ?? []), path.join(root, "node_modules")] }, ...args);
  };
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { createNotificationQueue, FeedbackNotice, NotificationStack } = require(path.join(temp, "components/notifications.js"));
  const render = feedback => renderToStaticMarkup(React.createElement(FeedbackNotice, { feedback }));

  await check("empty feedback does not create a notification", () => assert.equal(render(null), ""));
  for (const [status, tone, role, icon] of [
    ["pending", "muted", "status", /class="inlineSpinner"/],
    ["success", "ok", "status", /lucide-check\b/],
    ["warning", "warning", "status", /lucide-(?:alert-triangle|triangle-alert)\b/],
    ["error", "blocked", "alert", /lucide-(?:alert-triangle|triangle-alert)\b/]
  ]) {
    await check(`${status} has explicit styling, icon, and announcement semantics`, () => {
      const message = status === "error" ? "Updated records could not be reviewed." : "Feedback text";
      const markup = render({ status, message });
      assert.match(markup, new RegExp(`class="validationItem ${tone}"`));
      assert.match(markup, new RegExp(`role="${role}"`));
      assert.match(markup, /aria-atomic="true"/);
      assert.match(markup, icon);
      assert.ok(markup.includes(message));
      assert.match(markup, /aria-hidden="true"/, "the visual state indicator is decorative");
      if (status !== "success") assert.doesNotMatch(markup, /lucide-check\b|validationItem ok/);
    });
  }

  // Execute production handlers instead of reproducing their state transitions.
  const parser = require("next/dist/compiled/babel/parser");
  const babel = require("next/dist/compiled/babel/core");
  const source = fs.readFileSync(path.join(root, "components/prisma-review-app.tsx"), "utf8");
  const parse = code => parser.parse(code, { sourceType: "module", plugins: ["typescript", "jsx"] });
  const declarations = new Map(), appProps = new Map();
  function visit(node, action) {
    if (!node || typeof node !== "object") return;
    action(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, action));
      else if (value && typeof value === "object") visit(value, action);
    }
  }
  visit(parse(source), node => {
    if (node.type === "FunctionDeclaration" && node.id?.name) declarations.set(node.id.name, source.slice(node.start, node.end));
    if (node.type === "JSXOpeningElement") appProps.set(node.name?.name, node.attributes);
  });
  function handler(name, scope) {
    assert.ok(declarations.has(name), `${name} exists in the application`);
    const code = babel.transformSync(`${declarations.get(name)}\nreturn ${name};`, {
      filename: "handler.ts", babelrc: false, configFile: false,
      parserOpts: { allowReturnOutsideFunction: true },
      presets: [require("next/dist/compiled/babel/preset-typescript")]
    }).code;
    return new Function(...Object.keys(scope), code)(...Object.values(scope));
  }
  const selectedProject = { id: "review-one", title: "Example review", ownerIds: ["owner"], memberIds: ["owner", "existing-user"] };
  await check("notifications stay outside the active review panel and wait for password dialogs", () => {
    assert.ok(appProps.has("NotificationStack"));
    for (const [component, prop] of [
      ["SettingsSection", "teamFeedback"], ["ImportEditorSection", "importDetailFeedback"],
      ["ProfileSection", "accountMessage"], ["DashboardSection", "dashboardMessage"]
    ]) {
      assert.ok(appProps.has(component));
      assert.ok(!appProps.get(component).some(item => item.name?.name === prop));
    }
    const items = ["pending", "warning", "error", "success"].map((status, id) => ({ status, id, message: "Notice " + id }));
    const stack = (suspended, list = items) => {
      const queue = createNotificationQueue();
      list.forEach(item => queue.notify(item));
      return renderToStaticMarkup(React.createElement(NotificationStack, { queue, durationSeconds: 5, suspended }));
    };
    assert.equal(stack(true), "");
    assert.equal(stack(false, []), "");
    const markup = stack(false);
    assert.equal(markup.match(/aria-label="Dismiss notification"/g)?.length, 3);
    assert.match(markup, /Notice 1.*Notice 2.*Notice 3/);
    assert.doesNotMatch(markup, /Notice 0/);
    assert.match(markup, /role="alert"/);
  });

  await check("queue updates replace pending cards, deduplicate results and isolate logins", () => {
    const queue = createNotificationQueue(), nextLogin = createNotificationQueue();
    let changes = 0;
    const stop = queue.subscribe(() => { changes++; });
    queue.notify({ status: "success", message: "  " });
    assert.equal(changes, 0);
    queue.notify({ status: "pending", message: "Saving..." }, "team");
    const pending = queue.getSnapshot()[0];
    const saved = { status: "success", message: "Saved." };
    queue.notify(saved, "team");
    assert.equal(queue.getSnapshot().length, 1);
    assert.equal(queue.getSnapshot()[0].status, "success");
    queue.dismiss(pending.id);
    assert.equal(queue.getSnapshot().length, 1, "an old timer cannot remove the replacement");
    const failure = { status: "error", message: "Upload failed." };
    queue.notify(failure);
    queue.notify(failure);
    assert.equal(queue.getSnapshot().length, 2);
    const count = changes;
    stop();
    queue.dismiss(queue.getSnapshot()[0].id);
    assert.equal(queue.getSnapshot().length, 1);
    assert.equal(changes, count);
    assert.deepEqual(nextLogin.getSnapshot(), []);
  });

  await check("pending feedback is replaced within its own project and batch", () => {
    const calls = [];
    const scope = { selectedProject, selectedImportId: "batch-one", notify: (...args) => calls.push(args) };
    const team = handler("setTeamFeedback", scope);
    const imports = handler("setImportDetailFeedback", scope);
    const otherTeam = handler("setTeamFeedback", { ...scope, selectedProject: { id: "review-two" } });
    const pending = { status: "pending", message: "Saving..." };
    const saved = { status: "success", message: "Saved" };
    team(pending);
    team(saved);
    imports(pending);
    imports(saved);
    imports(saved, "batch-two");
    otherTeam(saved);
    assert.deepEqual(calls.map(([item]) => item), [pending, saved, pending, saved, saved, saved]);
    const keys = calls.map(([, key]) => key);
    assert.equal(keys[0], keys[1]);
    assert.equal(keys[2], keys[3]);
    assert.equal(new Set(keys).size, 4);
  });

  for (const [action, message] of [
    ["toggleProjectOwner", "Test User is now an owner."],
    ["removeUserFromProject", "Test User removed from Example review."]
  ]) {
    await check(action + " replaces pending feedback with a visible result", async () => {
      const cards = [];
      const scope = {
        selectedProject, users: [{ id: "existing-user", name: "Test User" }], currentUser: { id: "owner" },
        window: { confirm: () => true }, setTeamRolePendingUserId() {}, setTeamRemovePendingUserId() {},
        apiRequest: async () => ({}), applyAppState() {}, getErrorMessage: error => error.message,
        notify: (feedback, group) => cards.push({ feedback, group })
      };
      scope.setTeamFeedback = handler("setTeamFeedback", scope);
      scope.updateProjectMembers = handler("updateProjectMembers", scope);
      await handler(action, scope)("existing-user");
      assert.deepEqual(cards.map(card => card.feedback.status), ["pending", "success"]);
      assert.equal(cards[0].group, cards[1].group);
      assert.equal(cards[1].feedback.message, message);
    });
  }
  const event = { preventDefault() {} };
  function deferred() {
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
  }
  function inviteHarness(inviteForm = { name: "New Reviewer", email: "new@example.org", title: "Reviewer" }) {
    const request = deferred(), feedback = [], pending = [], calls = [], applied = [], forms = [], notices = [];
    const invite = handler("inviteUserToProject", {
      selectedProject, inviteForm, users: [{ id: "existing-user", name: "Existing Reviewer", email: "existing@example.org" }],
      setTeamFeedback: value => feedback.push(value), setIsInvitingProjectUser: value => pending.push(value),
      apiRequest: (...args) => { calls.push(args); return request.promise; },
      applyAppState: value => applied.push(value), setInviteForm: value => forms.push(value),
      showTemporaryPassword: (...args) => notices.push(args),
      getErrorMessage: error => error.message
    });
    return { invite, request, feedback, pending, calls, applied, forms, notices };
  }
  for (const inviteForm of [
    { name: " ", email: "new@example.org", title: "Reviewer" },
    { name: "Existing Reviewer", email: " EXISTING@example.org ", title: "Reviewer" }
  ]) {
    await check("invitation validation warns without sending a request", async () => {
      const test = inviteHarness(inviteForm);
      await test.invite(event);
      assert.equal(test.feedback.at(-1)?.status, "warning");
      assert.equal(test.calls.length, 0);
      assert.deepEqual(test.pending, []);
    });
  }
  for (const fails of [false, true]) {
    await check(`invitation transitions from pending to ${fails ? "error" : "success"}`, async () => {
      const test = inviteHarness(), running = test.invite(event);
      assert.equal(test.feedback.at(-1)?.status, "pending");
      assert.deepEqual(test.pending, [true]);
      assert.equal(test.calls[0]?.[0], "/api/projects/review-one/invite");
      const message = fails ? "Updated invitation could not be reviewed." : "Invitation sent.";
      if (fails) test.request.reject(new Error(message));
      else test.request.resolve({ message });
      await running;
      assert.equal(test.feedback.at(-1)?.status, fails ? "error" : "success");
      assert.equal(test.feedback.at(-1)?.message, message);
      assert.deepEqual(test.pending, [true, false]);
      assert.equal(test.applied.length, fails ? 0 : 1);
      assert.equal(test.forms.length, fails ? 0 : 1, "a failed invitation keeps the form values");
    });
  }
  await check("new invitation credentials go to the modal rather than inline feedback", async () => {
    const test = inviteHarness(), running = test.invite(event);
    const payload = { temporaryPassword: "unique-temp-secret", message: "Invited. Temporary password: unique-temp-secret" };
    test.request.resolve(payload);
    await running;
    assert.equal(test.feedback.at(-1)?.status, "success");
    assert.ok(!test.feedback.at(-1).message.includes(payload.temporaryPassword));
    assert.deepEqual(test.notices, [[payload, { name: "New Reviewer", email: "new@example.org" }]]);
  });
  for (const fails of [false, true]) {
    await check(`import review stays pending until ${fails ? "failure" : "success"}`, async () => {
      const request = deferred(), feedback = [], pending = [], calls = [];
      const review = handler("reviewImportWarnings", {
        selectedProject, importDetailForm: { sourceName: "Example", filename: "citations.ris" },
        setIsReviewingImportWarnings: value => pending.push(value), setImportDetailFeedback: value => feedback.push(value),
        apiRequest: (...args) => { calls.push(args); return request.promise; },
        applyAppState() {}, getErrorMessage: error => error.message
      });
      const running = review("batch-one");
      assert.deepEqual(feedback.at(-1), { status: "pending", message: "Saving review..." });
      assert.match(render(feedback.at(-1)), /validationItem muted/);
      assert.deepEqual(pending, [true]);
      assert.equal(calls[0]?.[0], "/api/projects/review-one/imports/batch-one/review");
      const message = "Updated citation could not be reviewed.";
      if (fails) request.reject(new Error(message));
      else request.resolve({});
      await running;
      assert.deepEqual(feedback.at(-1), fails
        ? { status: "error", message }
        : { status: "success", message: "Parser warnings reviewed." });
      assert.deepEqual(pending, [true, false]);
      assert.match(render(feedback.at(-1)), fails ? /validationItem blocked/ : /validationItem ok/);
    });
  }

  console.log(`Feedback states: ${passed} regression groups passed.`);
} finally {
  Module._resolveFilename = originalResolve;
  fs.rmSync(temp, { recursive: true, force: true });
}
