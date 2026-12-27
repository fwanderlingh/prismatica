import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module, { createRequire } from "node:module";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "prismatica-navigation-"));
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
try {
  const sections = ["app-shell", "app-sidebar", "review-queue", "screening-section", "reviewed-items-section", "dedup-section", "full-text-section", "extraction-section", "project-dashboard-section", "conflicts-section"];
  const config = path.join(temp, "tsconfig.json");
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: {
    target: "ES2020", module: "Node16", moduleResolution: "Node16", jsx: "react-jsx", esModuleInterop: true,
    noEmitOnError: true, skipLibCheck: true, types: ["node", "react"], typeRoots: [path.join(root, "node_modules/@types")],
    rootDir: root, outDir: temp, paths: { "@/*": [path.join(root, "*")] }
  }, files: sections.map(name => path.join(root, `components/review-sections/${name}.tsx`)) }));
  execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", config], { stdio: "inherit" });
  Module._resolveFilename = function(name, parent, ...args) {
    if (name.startsWith("@/")) name = path.join(temp, name.slice(2));
    return originalResolve.call(this, name, { ...parent, paths: [...(parent?.paths ?? []), path.join(root, "node_modules")] }, ...args);
  };
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const loadSection = name => require(path.join(temp, `components/review-sections/${name}.js`));
  const { renderAbstractText } = require(path.join(temp, "components/review-sections/abstract-text.js"));
  const renderedAbstractMath = renderToStaticMarkup(React.createElement("p", null,
    renderAbstractText("We measure $\\boldsymbol L_2$ and $\\boldsymbol L_\\infty$.")));
  assert.ok(renderedAbstractMath.includes('class="katex"'));
  assert.ok(renderedAbstractMath.includes('mathvariant="bold-italic">L</mi><mn>2</mn>'));
  assert.ok(renderedAbstractMath.includes('mathvariant="normal">∞</mi>'));
  const malformedAbstractMath = renderToStaticMarkup(React.createElement("p", null,
    renderAbstractText("Keep $\\unknowncommand{x}$ literal.")));
  assert.ok(malformedAbstractMath.includes("Keep $\\unknowncommand{x}$ literal."));
  const renderedAbstractTags = renderToStaticMarkup(React.createElement("p", null,
    renderAbstractText("ROV<sub>LATIS</sub> and x<sup>2</sup> <i>in vivo</i> <script>x</script>")));
  assert.ok(renderedAbstractTags.includes("ROV<sub>LATIS</sub>"));
  assert.ok(renderedAbstractTags.includes("x<sup>2</sup>"));
  assert.ok(renderedAbstractTags.includes("<i>in vivo</i>"));
  assert.ok(renderedAbstractTags.includes("&lt;script&gt;x&lt;/script&gt;"));
  const { NavigationProvider, PageLink } = require(path.join(temp, "components/navigation-link.js"));
  const { getMenuItemIndex } = require(path.join(temp, "lib/keyboardNavigation.js"));
  const { buildPathForState } = require(path.join(temp, "lib/navigation.js"));
  const data = require(path.join(temp, "lib/prismaData.js"));
  const project = data.reviewProjects[0], study = data.screeningStudies[0], report = data.reportQueue[0];
  const { getSequentialPhaseAccess, getSequentialProjectStage } = require(path.join(temp, "lib/workflowSelectors.js"));
  const accessInput = {
    project: { ...project, recordsTotal: 2 },
    studies: [
      { ...study, id: "included", titleAbstractStatus: "advance_full_text" },
      { ...study, id: "pending", titleAbstractStatus: "awaiting_votes" }
    ],
    reports: [{ ...report, fullTextStatus: "advance_extraction", retrievalStatus: "retrieved" }],
    decisions: [], dedupCandidates: [], recordsIdentified: 2, studiesIncluded: 1
  };
  // A single advanced record must not unlock later phases, even if the stored stage advances.
  for (const stage of ["screening", "full_text", "extraction", "complete"]) {
    const access = getSequentialPhaseAccess({ ...accessInput, project: { ...accessInput.project, stage } });
    assert.equal(access.screening, true);
    assert.equal(access.fullText, false, `${stage}: incomplete screening locks full text`);
    assert.equal(access.extraction, false, `${stage}: incomplete screening locks extraction`);
    assert.equal(access.consensus, false);
  }
  // Aggregate completion works with hidden votes and mixed included/excluded studies.
  const finishedScreening = { ...accessInput, studies: accessInput.studies.map(item => ({ ...item, titleAbstractStatus: "excluded_abstract" })) };
  assert.equal(getSequentialPhaseAccess(finishedScreening).fullText, true);
  assert.equal(getSequentialPhaseAccess(finishedScreening).extraction, true);
  for (const status of ["awaiting_votes", "conflict", "needs_third_vote", "manual_review"]) {
    assert.equal(getSequentialPhaseAccess({ ...finishedScreening, studies: [{ ...study, titleAbstractStatus: status }] }).fullText, false);
    const access = getSequentialPhaseAccess({ ...finishedScreening, reports: [{ ...report, fullTextStatus: status, retrievalStatus: "retrieved" }] });
    assert.equal(access.fullText, true, "full-text conflicts remain accessible for resolution");
    assert.equal(access.extraction, false, `${status}: full-text work must finish before extraction`);
    assert.equal(access.consensus, false);
  }
  for (const fullTextStatus of ["advance_extraction", "excluded_full_text"]) {
    assert.equal(getSequentialPhaseAccess({ ...finishedScreening, reports: [{ ...report, fullTextStatus }] }).extraction, true);
  }
  assert.equal(getSequentialPhaseAccess({ ...finishedScreening, reports: [{ ...report, fullTextStatus: "awaiting_votes", retrievalStatus: "not_retrieved" }] }).extraction, true, "unretrievable reports do not block extraction of other included studies");
  assert.equal(getSequentialPhaseAccess({ ...finishedScreening, reports: [] }).fullText, false);
  assert.equal(getSequentialPhaseAccess({ ...finishedScreening, studies: [] }).fullText, false);
  assert.equal(getSequentialPhaseAccess({ ...finishedScreening, studiesIncluded: 0 }).extraction, false);
  assert.equal(getSequentialPhaseAccess({ ...finishedScreening, dedupCandidates: [{ status: "pending" }] }).fullText, false);
  // Legacy data without aggregate statuses still evaluates current votes and required vote counts.
  const legacyInput = { ...finishedScreening, project: { ...project, abstractRequiredVotes: 2, fullTextRequiredVotes: 1 },
    studies: [{ ...study, id: "legacy", titleAbstractStatus: undefined, titleAbstractRequiredVotes: undefined }],
    reports: [{ ...report, id: "legacy-report", fullTextStatus: undefined, fullTextRequiredVotes: undefined, retrievalStatus: "retrieved" }],
    decisions: [
      { projectId: project.id, studyId: "legacy", stage: "title_abstract", decisionValue: "include", isCurrent: true },
      { projectId: project.id, studyId: "legacy", stage: "title_abstract", decisionValue: "include", isCurrent: false },
      { projectId: project.id, reportId: "legacy-report", stage: "full_text", decisionValue: "include", isCurrent: true }
    ] };
  assert.equal(getSequentialPhaseAccess(legacyInput).fullText, false);
  legacyInput.decisions[1].isCurrent = true;
  assert.equal(getSequentialPhaseAccess(legacyInput).extraction, true);
  for (const stage of ["full_text", "extraction", "complete"]) {
    const staleInput = { ...accessInput, project: { ...accessInput.project, stage, requireSequentialPhases: true } };
    assert.equal(getSequentialProjectStage(staleInput), "screening", "stale stages direct users to unfinished screening");
    assert.equal(getSequentialProjectStage({ ...staleInput, project: { ...staleInput.project, requireSequentialPhases: false } }), stage, "parallel reviews retain their furthest phase");
  }
  const stageInput = { ...finishedScreening, project: { ...project, stage: "extraction", requireSequentialPhases: true } };
  assert.equal(getSequentialProjectStage(stageInput), "extraction");
  assert.equal(getSequentialProjectStage({ ...stageInput, reports: [{ ...report, fullTextStatus: "conflict", retrievalStatus: "retrieved" }] }), "full_text");
  assert.equal(getSequentialProjectStage({ ...stageInput, useAggregateStatuses: false }), "screening", "stored summaries cannot override actual missing votes on the server");
  const user = { id: project.ownerId, name: "Alex Reviewer", initials: "AR", avatarColor: "#456" };
  const noop = () => {};
  const html = (Component, props) => renderToStaticMarkup(React.createElement(NavigationProvider, { projectId: project.id, homeView: props.currentUser?.isAdmin ? "adminReviews" : "dashboard" }, React.createElement(Component, props)));

  const originalTimezone = process.env.TZ;
  try {
    process.env.TZ = "Europe/Rome";
    const { formatAuthorList, formatReviewDateTime } = require(path.join(temp, "lib/reviewDisplay.js"));
    assert.equal(formatAuthorList(["Surname1, Name1", "Surname2, Name2"]), "Name1 Surname1, Name2 Surname2");
    assert.equal(formatAuthorList(["Name1 Surname1", "Surname2, Name2"]), "Name1 Surname1, Name2 Surname2");
    assert.equal(formatAuthorList(["Surname, Name, Jr.", "", "  "]), "Surname, Name, Jr.");
    const dateFixtures = [
      ["5/6/2026, 1:02:03 PM", "06/05/2026 13:02:03"],
      ["5/26/2026, 12:04:09 AM", "26/05/2026 00:04:09"],
      ["20/10/2026, 12:00:00", "20/10/2026 12:00:00"],
      ["2026-05-26T21:07:09.000Z", "26/05/2026 23:07:09"],
      ["2026-05-25T22:00:05.000Z", "26/05/2026 00:00:05"],
      ["2026-05-26 10:22", "26/05/2026 10:22:00"],
      ["Unavailable", "Unavailable"]
    ];
    for (const [input, expected] of dateFixtures) assert.equal(formatReviewDateTime(input), expected);
    const reviewedHtml = html(loadSection("reviewed-items-section").ReviewedItemsSection, {
      icon: require("lucide-react").Check, eyebrow: "Screening", title: "Reviewed Citations", description: "Completed screening",
      queueLabel: "Screening queue", queueView: "screening", emptyTitle: "No reviews", emptyDescription: "Review a citation",
      items: [...dateFixtures.map(([completedAt], index) => ({ id: String(index), title: `Citation ${index}`, subtitle: "Study", statusLabel: "Included", statusTone: "success", completedAt })),
        { id: "undated", title: "Undated citation", subtitle: "Study", statusLabel: "Included", statusTone: "success" }],
      message: "", pendingItemId: "", actionLabel: "Return to queue", onOpenQueue: noop, onReturnToQueue: noop
    });
    assert.deepEqual(Array.from(reviewedHtml.matchAll(/<td>([^<]*)<\/td>/g), match => match[1]), [...dateFixtures.map(([, expected]) => expected), "Recorded"], "reviewed citations display European dates and 24-hour times");
    process.env.TZ = "UTC";
    assert.equal(formatReviewDateTime("2026-05-26T21:07:09.000Z"), "26/05/2026 21:07:09", "ISO timestamps use the viewer's timezone");
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ; else process.env.TZ = originalTimezone;
  }

  assert.equal(buildPathForState("pdfUpload", "review / one"), "/projects/review%20%2F%20one/full-text/pdf-upload");
  assert.equal(buildPathForState("screeningConflicts", "review / one"), "/projects/review%20%2F%20one/screening/conflicts");
  assert.equal(buildPathForState("fullTextConflicts", "review / one"), "/projects/review%20%2F%20one/full-text/conflicts");
  const sidebarProps = { brandName: "Prismatica", brandTagline: "Reviews", brandLogoAlt: "Home", isSidebarCollapsed: true,
    isMobileNavOpen: false, isProjectView: true, activeView: "screening", currentUser: user, selectedProject: project,
    globalNavItems: [{ key: "dashboard", label: "Home", path: "/dashboard" }],
    projectNavItems: [{ key: "screening", label: "Screening", path: "" }, { key: "extraction", label: "Extraction", path: "" }, { key: "settings", label: "Settings", path: "" }],
    reviewPhaseNavKeys: new Set(["screening", "extraction"]), exportFailedCount: 0, getPhaseNavState: () => "current",
    canNavigateToProjectView: key => key !== "extraction", onGoDashboard: noop, onNavigate: noop, onToggleSidebar: noop, onToggleMobileNav: noop };
  const sidebarHtml = html(loadSection("app-sidebar").AppSidebar, sidebarProps);
  assert.match(sidebarHtml, /<a[^>]*aria-current="page"[^>]*aria-label="Screening"[^>]*href="[^"]+\/screening"/);
  assert.match(sidebarHtml, /<span(?=[^>]*aria-label="Extraction")(?=[^>]*role="link")(?=[^>]*aria-disabled="true")(?=[^>]*tabindex="-1")[^>]*>/);
  assert.match(sidebarHtml, /href="\/dashboard"/);
  for (const [activeView, queueView, label, route] of [
    ["screeningConflicts", "screening", "Screening", "screening"],
    ["fullTextConflicts", "fullText", "Full text", "full-text"]
  ]) {
    const conflictsSidebar = html(loadSection("app-sidebar").AppSidebar, {
      ...sidebarProps, activeView,
      projectNavItems: [{ key: queueView, label, path: "" }], reviewPhaseNavKeys: new Set([queueView])
    });
    assert.match(conflictsSidebar, new RegExp(`<a(?=[^>]*aria-current="page")(?=[^>]*aria-label="${label}")(?=[^>]*href="[^"]+/${route}")[^>]*>`), `${activeView}: its phase stays selected in the sidebar`);
  }
  assert.equal(buildPathForState("systemSettings", project.id), "/admin/settings");
  assert.equal(buildPathForState("storageInfo", project.id), "/admin/storage");
  assert.equal(buildPathForState("infrastructure", project.id), "/admin/infrastructure");
  const adminNavItems = [
    { key: "dashboard", label: "All Reviews", path: "/dashboard" },
    { key: "adminReviews", label: "Review Admin", path: "/admin/reviews" },
    { key: "registeredUsers", label: "Registered Users", path: "/admin/users" },
    { key: "systemSettings", label: "System Settings", path: "/admin/settings" },
    { key: "storageInfo", label: "Storage Info", path: "/admin/storage" },
    { key: "infrastructure", label: "Infrastructure", path: "/admin/infrastructure" }
  ];
  const adminSidebar = html(loadSection("app-sidebar").AppSidebar, {
    ...sidebarProps, currentUser: { ...user, isAdmin: true }, isProjectView: false,
    activeView: "systemSettings", globalNavItems: adminNavItems
  });
  assert.doesNotMatch(adminSidebar, /href="\/dashboard"|All Reviews/);
  assert.match(adminSidebar, /href="\/admin\/reviews"/);
  assert.match(adminSidebar, /href="\/admin\/storage"/);
  assert.match(adminSidebar, /href="\/admin\/infrastructure"/);
  assert.match(adminSidebar, /<a(?=[^>]*aria-current="page")(?=[^>]*href="\/admin\/settings")[^>]*>/);
  const reviewerSidebar = html(loadSection("app-sidebar").AppSidebar, {
    ...sidebarProps, isProjectView: false, activeView: "dashboard", globalNavItems: adminNavItems
  });
  assert.match(reviewerSidebar, /href="\/dashboard"/);
  assert.doesNotMatch(reviewerSidebar, /href="\/admin\//);
  const adminProjectSidebar = html(loadSection("app-sidebar").AppSidebar, {
    ...sidebarProps, currentUser: { ...user, isAdmin: true }, globalNavItems: adminNavItems
  });
  assert.match(adminProjectSidebar, /aria-label="Home"[^>]*href="\/admin\/reviews"/);
  assert.doesNotMatch(adminProjectSidebar, /href="\/dashboard"/);
  let navigations = 0, prevented = false;
  const link = PageLink({ href: "/about", onNavigate: () => navigations++, children: "About" });
  assert.equal(link.props.href, "/about");
  assert.equal(link.props.onClick, undefined); // Next Link handles ordinary and modified clicks.
  link.props.onNavigate({ preventDefault: () => prevented = true });
  assert.equal(navigations, 1); assert.equal(prevented, true);
  assert.equal(PageLink({ href: "/about", disabled: true, onNavigate: noop }).type, "span");

  const shellProps = { pageKey: "/dashboard", isSidebarCollapsed: false, isMobileNavOpen: false, brandLogoAlt: "Home", currentUser: user,
    breadcrumbItems: [{ label: "All reviews", href: "/dashboard", onClick: noop }, { label: "Screening", current: true }],
    sidebar: null, children: React.createElement("button", null, "Review"), onGoDashboard: noop, onNavigateProfile: noop, onNavigateAbout: noop, onToggleMobileNav: noop };
  const shellHtml = html(loadSection("app-shell").AppShell, shellProps);
  assert.match(shellHtml, /href="#main-content"[^>]*>Skip to main content/);
  assert.match(shellHtml, /<main id="main-content" tabindex="-1"/);
  assert.match(shellHtml, /<a class="breadcrumbLink" href="\/dashboard"/);
  assert.match(shellHtml, /aria-current="page">Screening/);
  const pendingHtml = html(loadSection("app-shell").AppShell, { ...shellProps, isMainPending: true, mainPendingLabel: "Opening review" });
  assert.match(pendingHtml, /aria-busy="true"/);
  assert.match(pendingHtml, /class="mainLoadingOverlay" role="status"/);
  assert.match(pendingHtml, /Opening review/);

  const screeningProps = { projectScreeningStudies: data.screeningStudies, totalScreeningStudyCount: 10, screeningProgress: 20,
    decisions: [], selectedProjectId: project.id, blindMode: project.blindMode, currentUserId: user.id, studyIndex: 0, setStudyIndex: noop, titleAbstractEvaluations: new Map(),
    formatDecision: String, decisionTone: () => "info", currentStudy: study, stageEvaluation: { state: "open", label: "Open" },
    screeningNote: "", setScreeningNote: noop, screeningMessage: "", canRecordScreeningDecision: true, checkoutError: "", currentStageDecisions: [],
    pendingScreeningDecision: null, isUndoingScreeningDecision: false, reviewedCount: 2, onOpenReviewed: noop, formatConflictResolutionHint: String,
    selectedProjectAbstractRequiredVotes: 2, addScreeningDecision: noop, undoLastDecision: noop, conflicts: [], onResolveConflict: noop };
  const dedupProps = { projectImportBatches: [], projectScreeningStudies: data.screeningStudies, recordsIdentified: 10,
    projectDedupCandidates: data.dedupCandidates, pendingDedupAction: null, dedupMessage: "", isRejectingAllDedupCandidates: false,
    updateDedupCandidate: noop, updateDedupStudy: noop, rejectAllPendingDedupCandidates: noop };
  const fullTextProps = { hasProjectSeedData: true, phaseProgress: { percent: 20, label: "20%" }, projectReportQueue: [report], totalFullTextReportCount: 1,
    activeReport: report, decisions: [], selectedProject: project, currentUser: user, fullTextMessage: "", checkoutError: "",
    setActiveReportId: noop, setFullTextMessage: noop, pdfInputRef: { current: null }, pendingFullTextAction: null, uploadReportPdf: noop,
    updateFullTextReport: noop, formatDecision: String, formatConflictResolutionHint: String, decisionTone: () => "info", fullTextReason: "",
    setFullTextReason: noop, exclusionReasons: [], studies: data.screeningStudies, reviewedCount: 0, onOpenReviewed: noop, onOpenPdfUpload: noop,
    conflicts: [], onResolveConflict: noop };
  const extractionProps = { activeCounts: data.prismaCounts, projectReportQueue: [report], projectExtractionStudyIds: new Set([study.id]), selectedProject: project,
    currentUser: user, extractionMessage: "", activeExtractionTemplate: { id: "template", title: "Review template", fields: [] }, isEditingExtractionTemplate: false,
    projectExtractionReports: [report], totalExtractionReportCount: 1, setActiveView: noop, setActiveExtractionReportId: noop, setActiveReportId: noop,
    projectScreeningStudies: data.screeningStudies, extractionResponses: [], extractionFormValues: {}, submitExtractionResponse: noop, reviewedCount: 0, onOpenReviewed: noop };
  const screeningHtml = html(loadSection("screening-section").ScreeningSection, screeningProps);
  assert.ok(screeningHtml.indexOf("citationPanel") < screeningHtml.indexOf("actionPanel"));
  assert.ok(screeningHtml.indexOf("actionPanel") < screeningHtml.indexOf("reviewQueueDisclosure"));
  assert.match(screeningHtml, /<details class="reviewQueueDisclosure"><summary>Screening queue/);
  const dedupHtml = html(loadSection("dedup-section").DedupSection, dedupProps);
  assert.ok(dedupHtml.indexOf("dedupRecordActions") < dedupHtml.indexOf("reviewQueueDisclosure"));
  const fullTextHtml = html(loadSection("full-text-section").FullTextSection, fullTextProps);
  assert.ok(fullTextHtml.indexOf("fullTextPanel") < fullTextHtml.indexOf("pdfPane"));
  assert.match(fullTextHtml, /href="[^"]+\/full-text\/pdf-upload"/);
  const extractionHtml = html(loadSection("extraction-section").ExtractionSection, extractionProps);
  assert.ok(extractionHtml.indexOf("extractionFormPanel") < extractionHtml.indexOf("pdfPane"));
  const overviewProps = { selectedProject: { ...project, stage: "full_text" }, currentUserId: user.id, workflowConflicts: [], recordsIdentified: 10, activeCounts: data.prismaCounts,
    exportFailedCount: 0, projectEvents: [], latestProjectEvents: [], projectUserStats: [], projectScreeningStudies: [], projectReportQueue: [],
    getWorkflowStepState: () => "pending",
    formatProjectPhase: String, projectPhaseStatusTone: () => "info", formatMaybePolicy: String, formatAuditEntityLabel: String,
    formatAuditTime: String, formatNumber: String, onOpenSettings: noop, onOpenAudit: noop, onNavigate: noop };
  const overviewHtml = html(loadSection("project-dashboard-section").ProjectDashboardSection, overviewProps);
  assert.doesNotMatch(overviewHtml, /conflictButton/);
  const conflict = { id: "conflict", projectId: project.id, stage: "title_abstract", studyId: study.id, title: study.title, subtitle: "Resolve conflict", decisions: [] };
  const fullTextConflict = { ...conflict, id: "full-text-conflict", stage: "full_text", reportId: report.id };
  const overviewWithConflict = html(loadSection("project-dashboard-section").ProjectDashboardSection, {
    ...overviewProps, selectedProject: { ...project, stage: "screening" }, workflowConflicts: [conflict]
  });
  assert.match(overviewWithConflict, /class="ghostButton conflictButton"[^>]*href="[^"]+\/screening\/conflicts"/);
  assert.match(overviewWithConflict, /Continue screening/);
  assert.ok(overviewWithConflict.indexOf("conflictButton") < overviewWithConflict.indexOf("Continue screening"), "resolve action appears before the continue action");
  assert.doesNotMatch(overviewWithConflict, /class="conflictList"|class="conflictItem"/, "overview no longer lists conflicts");
  for (const [stage, route] of [["screening", "screening"], ["full_text", "full-text"]]) {
    const mixedOverview = html(loadSection("project-dashboard-section").ProjectDashboardSection, {
      ...overviewProps, selectedProject: { ...project, stage },
      workflowConflicts: [fullTextConflict, conflict, { ...conflict, id: "screening-second" }, { ...conflict, id: "other-project-conflict", projectId: "another-project" }]
    });
    assert.match(mixedOverview, new RegExp(`class="ghostButton conflictButton"[^>]*href="[^"]+/${route}/conflicts"`), `${stage}: current phase determines the destination rather than the first conflict`);
    assert.match(mixedOverview, stage === "screening" ? /Resolve 2 conflicts/ : /Resolve 1 conflict/, `${stage}: button count belongs to the current phase`);
  }
  for (const stage of ["setup", "import", "extraction", "complete"]) {
    assert.doesNotMatch(html(loadSection("project-dashboard-section").ProjectDashboardSection, {
      ...overviewProps, selectedProject: { ...project, stage }, workflowConflicts: [conflict, fullTextConflict]
    }), /conflictButton/, `${stage}: no unrelated phase conflict shortcut appears`);
  }
  assert.doesNotMatch(html(loadSection("project-dashboard-section").ProjectDashboardSection, {
    ...overviewProps, selectedProject: { ...project, stage: "full_text" }, workflowConflicts: [conflict]
  }), /conflictButton/, "a phase without conflicts does not link to another phase's conflicts");
  assert.doesNotMatch(screeningHtml, /conflictButton/);
  assert.doesNotMatch(fullTextHtml, /conflictButton/);
  for (const empty of [false, true]) {
    const screeningConflictHtml = html(loadSection("screening-section").ScreeningSection, {
      ...screeningProps, conflicts: [conflict, { ...conflict, id: "second-screening-conflict" }], projectScreeningStudies: empty ? [] : screeningProps.projectScreeningStudies
    });
    assert.match(screeningConflictHtml, /class="ghostButton conflictButton"[^>]*href="[^"]+\/screening\/conflicts"/);
    assert.match(screeningConflictHtml, /Resolve 2 conflicts/);
    const fullTextConflictHtml = html(loadSection("full-text-section").FullTextSection, {
      ...fullTextProps, conflicts: [fullTextConflict], projectReportQueue: empty ? [] : [report]
    });
    assert.match(fullTextConflictHtml, /class="ghostButton conflictButton"[^>]*href="[^"]+\/full-text\/conflicts"/);
    assert.match(fullTextConflictHtml, /Resolve 1 conflict/);
  }
  const { ResolveConflictButton } = loadSection("resolve-conflict-button");
  let resolved = false;
  const conflictButton = ResolveConflictButton({ conflicts: [conflict], currentUserId: user.id, view: "screeningConflicts", onResolve: () => resolved = true });
  conflictButton.props.onNavigate();
  assert.equal(resolved, true, "resolve action calls the conflicts page navigation handler");
  resolved = false;
  const ownConflictButton = ResolveConflictButton({
    conflicts: [{ ...conflict, decisions: [{ userId: user.id, isCurrent: true }] }], currentUserId: user.id,
    view: "screeningConflicts", onResolve: () => resolved = true
  });
  assert.match(ownConflictButton.props.className, /\bownConflictsButton\b/);
  assert.equal(ownConflictButton.props.children.at(-1), "Conflicts", "own-only shortcut uses the plain label");
  ownConflictButton.props.onNavigate();
  assert.equal(resolved, true, "the neutral shortcut still opens the conflicts page");
  assert.equal(ResolveConflictButton({ conflicts: [], currentUserId: user.id, view: "screeningConflicts", onResolve: noop }), null);
  assert.match(overviewHtml, /<ol class="workflowMap" aria-label="Review workflow">/);
  assert.equal((overviewHtml.match(/<li class="workflowNode /g) ?? []).length, 6);
  assert.match(overviewHtml, /<a class="primaryButton" href="[^"]+\/full-text">/);

  // Exercise component event handlers and effects with DOM focus stubs, without a browser dependency.
  let hooks = [], cursor = 0, pendingEffects = [], wide = false;
  const fakeReact = { ...React,
    useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial; return [hooks[i], value => hooks[i] = typeof value === "function" ? value(hooks[i]) : value]; },
    useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
    useMemo(fn) { return fn(); },
    useSyncExternalStore() { return wide; },
    useEffect(fn, deps) { const i = cursor++, previous = hooks[i]; if (!previous || deps.some((dep, j) => dep !== previous.deps[j])) { previous?.cleanup?.(); hooks[i] = { deps }; pendingEffects.push(() => hooks[i].cleanup = fn()); } }
  };
  const mockedFiles = new Set(sections.map(name => path.join(temp, `components/review-sections/${name}.js`)));
  mockedFiles.add(path.join(temp, "components/use-review-queue-scroll.js"));
  Module._load = function(name, parent, ...args) { return name === "react" && mockedFiles.has(parent?.filename) ? fakeReact : originalLoad.call(this, name, parent, ...args); };
  for (const file of mockedFiles) delete require.cache[file];
  function nodes(node, result = []) { if (Array.isArray(node)) node.forEach(n => nodes(n, result)); else if (node?.props) { result.push(node); nodes(node.props.children, result); } return result; }
  function focusNode(label) { return { textContent: label, focus() { globalThis.document.activeElement = this; }, click() { this.clicked = true; }, closest() { return null; }, getClientRects() { return [1]; } }; }
  const items = [focusNode("Profile"), focusNode("About")], trigger = focusNode("Account"), navTrigger = focusNode("Navigation"), main = focusNode("Main"), before = focusNode("Before"), after = focusNode("After");
  const listeners = new Map();
  globalThis.document = { activeElement: trigger, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name),
    querySelectorAll: () => [before, trigger, after], querySelector: () => after };
  const scrollCalls = [];
  globalThis.window = { matchMedia: () => ({ matches: true }), location: { hash: "" }, scrollY: 900,
    scrollTo(options) { scrollCalls.push(options); this.scrollY = options.top; } };
  const { AppShell } = loadSection("app-shell");
  function renderShell(props = shellProps) {
    cursor = 0; const tree = AppShell(props);
    for (const node of nodes(tree)) {
      if (!node.props.ref) continue;
      node.props.ref.current = node.props.className?.startsWith("userMenu ") || node.props.className === "userMenu" ? { querySelectorAll: () => items, contains: () => true }
        : node.props.className?.includes("userMenuTrigger") ? trigger : node.props.className?.includes("topbarNavToggle") ? navTrigger : node.type === "main" ? main : null;
    }
    pendingEffects.splice(0).forEach(fn => fn()); return tree;
  }
  const keyEvent = (key, extra = {}) => ({ key, preventDefault() { this.defaultPrevented = true; }, ...extra });
  function menuKey(tree, key, extra) { const event = keyEvent(key, extra); nodes(tree).find(n => n.props.role === "menu").props.onKeyDown(event); return event; }
  let tree = renderShell();
  assert.equal(window.scrollY, 900); // Mounting preserves a restored position.
  nodes(tree).find(n => n.props.className === "skipLink").props.onClick(); assert.equal(document.activeElement, main);
  const account = nodes(tree).find(n => n.props.className?.includes("userMenuTrigger"));
  account.props.onClick(); tree = renderShell(); assert.equal(document.activeElement, items[0]);
  menuKey(tree, "ArrowUp"); assert.equal(document.activeElement, items[1]);
  menuKey(tree, "ArrowDown"); assert.equal(document.activeElement, items[0]);
  menuKey(tree, "End"); assert.equal(document.activeElement, items[1]);
  menuKey(tree, "Home"); assert.equal(document.activeElement, items[0]);
  menuKey(tree, "a"); assert.equal(document.activeElement, items[1]);
  menuKey(tree, " "); assert.equal(items[1].clicked, true);
  menuKey(tree, "Escape"); tree = renderShell(); assert.equal(document.activeElement, trigger); assert.ok(!nodes(tree).some(n => n.props.role === "menu"));
  account.props.onKeyDown(keyEvent("ArrowUp")); tree = renderShell(); assert.equal(document.activeElement, items[1]);
  menuKey(tree, "Tab"); renderShell(); assert.equal(document.activeElement, after);
  account.props.onKeyDown(keyEvent("ArrowDown")); tree = renderShell(); assert.equal(document.activeElement, items[0]);
  menuKey(tree, "Tab", { shiftKey: true }); renderShell(); assert.equal(document.activeElement, before);
  const pendingTree = renderShell({ ...shellProps, navigationTarget: "/projects/review", isMainPending: true });
  assert.ok(nodes(pendingTree).some(node => node.props.className === "mainLoadingOverlay"));
  assert.equal(window.scrollY, 900); // Wait until the destination is rendered.
  renderShell({ ...shellProps, pageKey: "/projects/review", navigationTarget: "/projects/review" });
  assert.equal(window.scrollY, 0);
  assert.deepEqual(scrollCalls, [{ top: 0, left: 0, behavior: "instant" }]);
  assert.equal(document.activeElement, main);
  window.scrollY = 400;
  renderShell({ ...shellProps, pageKey: "/projects/review" });
  renderShell({ ...shellProps, pageKey: "/projects/review" });
  assert.equal(window.scrollY, 400); // Updates within a page do not move the reader.
  window.scrollY = 900;
  renderShell(shellProps);
  assert.equal(window.scrollY, 900); // Back/Forward has no navigation target.
  assert.equal(scrollCalls.length, 1);
  window.location.hash = "#exclusion-reasons";
  renderShell({ ...shellProps, pageKey: "/projects/review/settings", navigationTarget: "/projects/review/settings" });
  assert.equal(scrollCalls.length, 1); // Keep links to a specific section intact.
  window.location.hash = "";
  renderShell({ ...shellProps, pageKey: "/about" }); assert.equal(document.activeElement, main);
  renderShell({ ...shellProps, pageKey: "/about", isMobileNavOpen: true }); assert.equal(document.activeElement, after);
  let mobileClosed = false;
  renderShell({ ...shellProps, pageKey: "/about", isMobileNavOpen: true, onToggleMobileNav: () => mobileClosed = true });
  listeners.get("keydown")(keyEvent("Escape")); assert.equal(mobileClosed, true); assert.equal(document.activeElement, navTrigger);
  assert.equal(getMenuItemIndex("ArrowUp", -1, ["Profile", "About"]), 1);
  assert.equal(getMenuItemIndex("z", 0, ["Profile", "About"]), undefined);
  assert.equal(getMenuItemIndex("ArrowDown", 0, []), undefined);

  const { useReviewQueueScroll } = require(path.join(temp, "components/use-review-queue-scroll.js"));
  let mobileViewport = true, reducedMotion = false;
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = query => ({ matches: query.includes("prefers-reduced-motion") ? reducedMotion : mobileViewport });
  function renderQueueScroll(queueKey, itemId, savedDecision = null) {
    cursor = 0;
    useReviewQueueScroll(queueKey, itemId, savedDecision);
    pendingEffects.splice(0).forEach(fn => fn());
  }
  for (const phase of ["screening", "fullText", "extraction", "consensus", "dedup"]) {
    hooks = []; pendingEffects = []; scrollCalls.length = 0; window.scrollY = 900;
    const queueKey = `review:${phase}`;
    renderQueueScroll(queueKey, "first");
    assert.equal(window.scrollY, 900); // Opening a queue preserves its position.
    renderQueueScroll(queueKey, "second");
    assert.equal(scrollCalls.length, 0); // Manual selection or a failed save has no signal.
    const saved = { queueKey, itemId: "second" };
    renderQueueScroll(queueKey, "third", saved);
    assert.deepEqual(scrollCalls, [{ top: 0, left: 0, behavior: "smooth" }]);
    renderQueueScroll(queueKey, "third", saved);
    renderQueueScroll(queueKey, "fourth", saved);
    assert.equal(scrollCalls.length, 1); // A save is handled once; later selections do not scroll.
    renderQueueScroll(queueKey, "fourth", { queueKey, itemId: "fourth" });
    renderQueueScroll(queueKey, "fifth");
    assert.equal(scrollCalls.length, 1); // A saved vote that retains the item does not scroll.
    renderQueueScroll(queueKey, "", { queueKey, itemId: "fifth" });
    assert.equal(scrollCalls.length, 2); // Reveal the queue completion message too.
    renderQueueScroll("other-review:screening", "other", { queueKey, itemId: "fifth" });
    assert.equal(scrollCalls.length, 2); // An in-flight save cannot scroll another page/project.
    mobileViewport = false;
    renderQueueScroll(queueKey, "next", { queueKey, itemId: "previous" });
    assert.equal(scrollCalls.length, 2); // Desktop keeps its current scroll position.
    mobileViewport = true; reducedMotion = true;
    renderQueueScroll(queueKey, "last", { queueKey, itemId: "next" });
    assert.deepEqual(scrollCalls.at(-1), { top: 0, left: 0, behavior: "instant" });
    reducedMotion = false;
    hooks = []; pendingEffects = [];
    renderQueueScroll(queueKey, "last", saved);
    assert.equal(scrollCalls.length, 3); // Remounting does not replay an earlier save.
  }
  window.matchMedia = originalMatchMedia;

  hooks = []; cursor = 0;
  const { ReviewQueueDisclosure } = loadSection("review-queue");
  let disclosure = ReviewQueueDisclosure({ label: "Queue", children: null }); assert.equal(disclosure.props.open, false);
  disclosure.props.onToggle({ currentTarget: { open: true } }); cursor = 0;
  assert.equal(ReviewQueueDisclosure({ label: "Queue" }).props.open, true);
  hooks = []; cursor = 0; wide = true;
  assert.equal(ReviewQueueDisclosure({ label: "Queue" }).props.open, true);
  // Verify queues remain siblings of review controls, including when no candidate is selected.
  for (const [name, component, props, layout, expected] of [
    ["dedup-section", "DedupSection", dedupProps, "dedupGrid", ["dedupDetailColumn", ReviewQueueDisclosure]],
    ["screening-section", "ScreeningSection", screeningProps, "screeningLayout", ["panel citationPanel", "panel actionPanel", ReviewQueueDisclosure]]
  ]) {
    hooks = []; cursor = 0; pendingEffects = [];
    const result = loadSection(name)[component](props);
    const children = nodes(result).find(node => node.props.className === layout).props.children.filter(Boolean);
    assert.deepEqual(children.map(child => typeof child.type === "string" ? child.props.className : child.type), expected);
  }

  const css = require("postcss").parse(fs.readFileSync(path.join(root, "app/globals.css"), "utf8"));
  function declaration(selector, property, width) {
    let value;
    css.walkRules(rule => {
      if (!rule.selector.split(",").map(s => s.trim()).includes(selector)) return;
      for (let parent = rule.parent; parent; parent = parent.parent) {
        if (parent.type !== "atrule" || parent.name !== "media") continue;
        for (const match of parent.params.matchAll(/(min|max)-width:\s*(\d+)px/g)) {
          if (match[1] === "min" ? width < +match[2] : width > +match[2]) return;
        }
      }
      rule.walkDecls(property, decl => value = decl.value);
    });
    return value;
  }
  assert.equal(declaration(".screeningLayout", "grid-template-areas", 320), '"citation" "decision" "queue"');
  assert.equal(declaration(".screeningLayout", "grid-template-areas", 1440), '"queue citation decision"');
  assert.equal(declaration(".fullTextLayout", "grid-template-areas", 768), '"decision" "pdf"');
  assert.equal(declaration(".extractionWorkspace", "grid-template-areas", 768), '"extraction" "pdf"');
  for (const [width, columns] of [[320, "minmax(0, 1fr)"], [768, "repeat(2, minmax(0, 1fr))"], [1024, "repeat(3, minmax(0, 1fr))"]]) {
    assert.equal(declaration(".workflowMap", "grid-template-columns", width), columns);
  }
  assert.equal(declaration(".appFrame.sidebar-collapsed .navLabel", "display", 768), undefined);
  assert.equal(declaration(".appFrame.sidebar-collapsed .navLabel", "display", 1440), "none");
  for (const width of [320, 768, 860]) {
    assert.equal(declaration(".contentHeader", "position", width), "sticky");
    assert.equal(declaration(".contentHeader", "top", width), "0");
    assert.equal(declaration(".contentHeader", "background", width), "var(--surface)");
    assert.equal(declaration(".contentHeader", "backdrop-filter", width), "none");
    assert.equal(declaration(".contentHeader", "-webkit-backdrop-filter", width), "none");
    assert.equal(declaration(".contentHeader", "z-index", width), "40");
    assert.equal(declaration(".contentHeader .topbarNavToggle", "display", width), "inline-flex");
    assert.equal(declaration(".contentHeader .topbarBrand", "display", width), "inline-flex");
  }
  assert.equal(declaration(".contentHeader", "backdrop-filter", 1440), "blur(calc(10px * var(--ui-scale)))");
  for (const width of [320, 768, 1440]) {
    assert.equal(declaration(".mainLoadingOverlay", "position", width), "fixed");
    assert.equal(declaration(".mainLoadingOverlay", "inset", width), "0");
    assert.equal(declaration(".mainLoadingOverlay", "place-items", width), "center");
    assert.equal(declaration(".mainLoadingPanel", "max-width", width), "100%");
    assert.equal(declaration(".mainLoadingPanel", "max-height", width), "100%");
    assert.equal(declaration(".mainLoadingPanel", "overflow-y", width), "auto");
  }

  // Execute the production deletion/navigation functions and route effects while
  // Next's router deliberately leaves the old project pathname in place.
  const babel = require("next/dist/compiled/babel/bundle");
  const appSource = fs.readFileSync(path.join(root, "components/prisma-review-app.tsx"), "utf8");
  const appProgram = babel.parser().parse(appSource, { sourceType: "module", plugins: ["typescript", "jsx"] }).program;
  const findFunction = (statements, name) => statements.map(node => node.declaration ?? node).find(node => node.type === "FunctionDeclaration" && node.id?.name === name);
  const appFunction = findFunction(appProgram.body, "PrismaReviewApp");
  const routeEffects = appFunction.body.body.filter(node => node.type === "ExpressionStatement" && node.expression.type === "CallExpression" && node.expression.callee.name === "useEffect");
  const effectDependencies = node => node.expression.arguments[1]?.elements?.filter(item => item?.type === "Identifier").map(item => item.name) ?? [];
  const accessEffect = routeEffects.find(node => effectDependencies(node).includes("requestedProjectId") && appSource.slice(node.start, node.end).includes("missingProjectId"));
  const completedRouteEffect = routeEffects.find(node => {
    const dependencies = effectDependencies(node);
    return dependencies.length === 2 && dependencies.includes("pathname") && dependencies.includes("pendingRoutePath");
  });
  const sourceText = node => appSource.slice(node.start, node.end);
  const reviewPhaseKeys = appProgram.body.find(node => node.type === "VariableDeclaration" && node.declarations.some(declaration => declaration.id.name === "reviewPhaseNavKeys"));
  const phaseNavigationCode = babel.core().transformSync([
    reviewPhaseKeys,
    ...["getProjectPhaseAccessView", "getViewLabel"].map(name => findFunction(appProgram.body, name)),
    findFunction(appFunction.body.body, "canNavigateToProjectView")
  ].map(sourceText).join("\n"), {
    filename: "conflict-phase-navigation.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()]
  }).code;
  const phaseNavigation = {
    selectedProject: { requireSequentialPhases: true }, sequentialPhaseAccess: { screening: true, fullText: false },
    globalNavItems: [], projectNavItems: []
  };
  vm.runInContext(phaseNavigationCode, vm.createContext(phaseNavigation));
  for (const [view, queue, label] of [
    ["screeningConflicts", "screening", "Screening Conflicts"], ["fullTextConflicts", "fullText", "Full Text Conflicts"]
  ]) {
    assert.equal(phaseNavigation.getProjectPhaseAccessView(view), queue);
    assert.equal(phaseNavigation.getViewLabel(view), label);
    assert.equal(phaseNavigation.canNavigateToProjectView(view), phaseNavigation.sequentialPhaseAccess[queue], `${view}: conflict page follows its phase access`);
  }
  phaseNavigation.sequentialPhaseAccess = { screening: false, fullText: true };
  assert.equal(phaseNavigation.canNavigateToProjectView("screeningConflicts"), false);
  assert.equal(phaseNavigation.canNavigateToProjectView("fullTextConflicts"), true);
  phaseNavigation.selectedProject.requireSequentialPhases = false;
  assert.equal(phaseNavigation.canNavigateToProjectView("screeningConflicts"), true, "parallel reviews retain access to screening conflicts");

  for (const [renderer, destination] of [["renderScreening", "screeningConflicts"], ["renderFullText", "fullTextConflicts"]]) {
    const renderFunction = findFunction(appFunction.body.body, renderer);
    const returnedSection = renderFunction.body.body.find(node => node.type === "ReturnStatement").argument;
    const handler = returnedSection.openingElement.attributes.find(node => node.name?.name === "onResolveConflict").value.expression;
    const handlerCode = babel.core().transformSync(`(${sourceText(handler)})`, {
      filename: "conflict-header-handler.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()]
    }).code;
    const destinations = [];
    vm.runInNewContext(handlerCode, { navigateToProjectView: view => destinations.push(view) })();
    assert.deepEqual(destinations, [destination], `${renderer}: Resolve opens the list rather than selecting its first item`);
  }

  const checkoutDeclarationIndex = appFunction.body.body.findIndex(node => node.type === "VariableDeclaration" && node.declarations.some(declaration => declaration.id.name === "checkoutTarget"));
  const checkoutSelectionCode = babel.core().transformSync([
    sourceText(appFunction.body.body[checkoutDeclarationIndex]), sourceText(appFunction.body.body[checkoutDeclarationIndex + 1]), "checkoutTarget;"
  ].join("\n"), { filename: "conflict-checkout-target.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()] }).code;
  for (const activeView of ["screeningConflicts", "fullTextConflicts", "fullTextReviewed", "screening", "fullText"]) {
    const target = vm.runInNewContext(checkoutSelectionCode, {
      activeView, isAuthenticated: true, isAuthResolved: true, selectedProject: project, currentStudy: study,
      isCurrentStudyInActiveScreeningQueue: true, isActiveReportInActiveFullTextQueue: true, activeReport: report
    });
    assert.equal(target === null, !["screening", "fullText"].includes(activeView), `${activeView}: browsing conflicts or reviewed reports does not reserve a paper`);
  }
  const reviewedSelector = appFunction.body.body
    .filter(node => node.type === "VariableDeclaration")
    .flatMap(node => node.declarations)
    .find(node => node.id.name === "reviewedScreeningItems").init.arguments[0];
  const reviewedSelectorCode = babel.core().transformSync(`(${sourceText(reviewedSelector)})`, {
    filename: "reviewed-screening.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()]
  }).code;
  const reviewedStudyIds = ["oldest", "latest", "same-second-first", "same-second-last", "inactive", "other-user", "other-stage", "other-project"];
  const reviewedDecision = (studyId, createdAt, extra = {}) => ({
    id: `${studyId}-decision`, projectId: project.id, studyId, userId: user.id, stage: "title_abstract", isCurrent: true,
    decisionValue: "include", createdAt, ...extra
  });
  const reviewedDecisions = [
    reviewedDecision("oldest", "10/21/2026, 9:00:00 AM"),
    reviewedDecision("latest", "10/21/2026, 9:30:00 AM", { id: "superseded", isCurrent: false }),
    reviewedDecision("same-second-first", "10/21/2026, 10:00:00 AM"),
    reviewedDecision("same-second-last", "10/21/2026, 10:00:00 AM"),
    reviewedDecision("latest", "2026-10-21T10:01:00.000Z", { decisionValue: "exclude" }),
    reviewedDecision("inactive", "2026-10-21T10:02:00.000Z", { isCurrent: false }),
    reviewedDecision("other-user", "2026-10-21T10:03:00.000Z", { userId: "another-reviewer" }),
    reviewedDecision("other-stage", "2026-10-21T10:04:00.000Z", { stage: "full_text" }),
    reviewedDecision("other-project", "2026-10-21T10:05:00.000Z", { projectId: "another-review" }),
    reviewedDecision("missing-study", "2026-10-21T10:06:00.000Z")
  ];
  const selectReviewedItems = decisions => vm.runInNewContext(reviewedSelectorCode, {
    selectedProject: project, currentUser: user, decisions,
    projectScreeningStudies: reviewedStudyIds.map(id => ({ ...study, id, title: id })),
    formatStudySubtitle: item => item.title, formatDecision: String, decisionTone: () => "neutral"
  })();
  const savedDecisionIds = reviewedDecisions.map(item => item.id);
  const reviewedItems = selectReviewedItems(reviewedDecisions);
  assert.deepEqual(Array.from(reviewedItems, item => item.id), ["latest", "same-second-last", "same-second-first", "oldest"], "reviewed citations follow newest save first, independently of study order and equal-second timestamps");
  assert.equal(reviewedItems[0].statusLabel, "exclude", "the current revision supplies the displayed decision");
  assert.deepEqual(reviewedDecisions.map(item => item.id), savedDecisionIds, "display ordering preserves the stored decision history");
  const duplicateCurrentItems = selectReviewedItems([...reviewedDecisions, reviewedDecision("oldest", "Unparseable legacy time", { decisionValue: "maybe" })]);
  assert.deepEqual(Array.from(duplicateCurrentItems, item => item.id), ["oldest", "latest", "same-second-last", "same-second-first"], "legacy dates and duplicate current revisions retain the latest saved decision per citation");
  assert.equal(duplicateCurrentItems[0].statusLabel, "maybe");
  const routeCode = babel.core().transformSync([
    findFunction(appProgram.body, "normalizePathname"),
    ...["clearPendingRoute", "setActiveView", "deleteCurrentProjectFromSettings"].map(name => findFunction(appFunction.body.body, name))
  ].map(sourceText).join("\n") + `\nfunction renderRouteEffects() {\n${sourceText(completedRouteEffect)}\n${sourceText(accessEffect)}\n}`, {
    filename: "project-navigation.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()]
  }).code;

  function projectRouteHarness({ isAdmin = false, lastProject = false, missing = false, deletionError = false } = {}) {
    const review = { id: "delete-review", title: "Deleted test review" };
    const remaining = { id: "remaining-review", title: "Remaining review" };
    const requestedId = missing ? "missing / review" : review.id;
    const hardRedirects = [], routeRequests = [], apiRequests = [], effects = [], dependencies = [];
    let effectIndex = 0;
    const scope = {
      isAuthenticated: true, isAuthResolved: true,
      pathname: `/projects/${encodeURIComponent(requestedId)}/settings`, requestedProjectId: requestedId,
      selectedProject: review, selectedProjectId: review.id,
      userProjects: lastProject ? [review] : [review, remaining],
      homeView: isAdmin ? "adminReviews" : "dashboard", pendingRoutePath: null,
      confirmDiscardExtractionAnswers: () => true,
      dashboardMessage: "", deleteProjectMessage: "", isDeletingProject: false,
      buildPathForState, startTransition: callback => callback(),
      getPendingRouteLabel: () => "Opening reviews", getErrorMessage: error => error.message,
      setPendingRoutePath: value => scope.pendingRoutePath = value,
      setPendingRouteLabel: noop,
      setSelectedProjectId: value => scope.selectedProjectId = value,
      setDashboardMessage: value => scope.dashboardMessage = value,
      setDeleteProjectMessage: value => scope.deleteProjectMessage = value,
      setIsDeletingProject: value => scope.isDeletingProject = value,
      applyAppState(payload) {
        scope.userProjects = payload.projects;
        scope.selectedProjectId = payload.projects[0]?.id ?? "demo-review";
      },
      async apiRequest(url, options) {
        apiRequests.push({ url, method: options.method });
        if (deletionError) throw new Error("Deletion failed.");
        return { projects: scope.userProjects.filter(item => item.id !== review.id), message: "Review deleted successfully." };
      },
      router: {
        replace: target => routeRequests.push({ method: "replace", target }),
        push: target => routeRequests.push({ method: "push", target })
      },
      window: { confirm: () => true, location: { pathname: "", replace: target => hardRedirects.push(target) } },
      useEffect(effect, nextDependencies) {
        const index = effectIndex++, previous = dependencies[index];
        if (!previous || nextDependencies.some((value, position) => !Object.is(value, previous[position]))) {
          dependencies[index] = nextDependencies;
          effects.push(effect);
        }
      }
    };
    scope.window.location.pathname = scope.pathname;
    vm.runInContext(routeCode, vm.createContext(scope));
    function render() {
      effectIndex = 0;
      scope.renderRouteEffects();
      effects.splice(0).forEach(effect => effect());
    }
    function commitRoute(target) {
      scope.pathname = target;
      scope.window.location.pathname = target;
      scope.requestedProjectId = null;
      render();
    }
    return { scope, render, commitRoute, hardRedirects, routeRequests, apiRequests };
  }

  for (const isAdmin of [false, true]) {
    for (const lastProject of [false, true]) {
      const navigation = projectRouteHarness({ isAdmin, lastProject });
      navigation.render();
      await navigation.scope.deleteCurrentProjectFromSettings();
      const destination = isAdmin ? "/admin/reviews" : "/dashboard";
      assert.deepEqual(navigation.apiRequests, [{ url: "/api/projects/delete-review", method: "DELETE" }]);
      assert.deepEqual(navigation.routeRequests, [{ method: "replace", target: destination }]);
      assert.equal(navigation.scope.pathname, "/projects/delete-review/settings", "Next has not committed the destination yet");
      navigation.render();
      assert.deepEqual(navigation.hardRedirects, [], `deletion waits for ${destination}, including lastProject=${lastProject}`);
      navigation.commitRoute(destination);
      assert.equal(navigation.scope.pendingRoutePath, null, "navigation completes after the dashboard pathname commits");
      assert.equal(navigation.scope.dashboardMessage, "Review deleted successfully.");
      assert.equal(navigation.scope.userProjects.length, lastProject ? 0 : 1);
      assert.deepEqual(navigation.hardRedirects, []);
    }
  }
  const missingProject = projectRouteHarness({ missing: true });
  missingProject.render();
  assert.deepEqual(missingProject.hardRedirects, ["/__not-found?missingProjectId=missing%20%2F%20review"], "direct visits to inaccessible reviews still open the missing-project page");
  const missingDestination = projectRouteHarness({ missing: true });
  missingDestination.scope.pendingRoutePath = missingDestination.scope.pathname;
  missingDestination.render();
  assert.equal(missingDestination.hardRedirects.length, 1, "a committed navigation to a missing review still checks access");
  const cancelledNavigation = projectRouteHarness({ missing: true });
  cancelledNavigation.scope.pendingRoutePath = "/dashboard";
  cancelledNavigation.render();
  assert.deepEqual(cancelledNavigation.hardRedirects, []);
  cancelledNavigation.scope.pendingRoutePath = null;
  cancelledNavigation.render();
  assert.equal(cancelledNavigation.hardRedirects.length, 1, "clearing a pending navigation reruns the access check");
  const failedDeletion = projectRouteHarness({ deletionError: true });
  failedDeletion.render();
  await failedDeletion.scope.deleteCurrentProjectFromSettings();
  failedDeletion.render();
  assert.equal(failedDeletion.scope.deleteProjectMessage, "Deletion failed.");
  assert.equal(failedDeletion.scope.isDeletingProject, false);
  assert.equal(failedDeletion.scope.userProjects.length, 2);
  assert.deepEqual(failedDeletion.routeRequests, []);
  assert.deepEqual(failedDeletion.hardRedirects, []);

  // Hold router commits until after auth changes to reproduce logout/login races.
  const authRouteEffect = routeEffects.find(node => sourceText(node).includes("applyPostAuthRedirect()"));
  const clearUnauthenticatedRouteEffect = routeEffects.find(node => {
    const dependencies = effectDependencies(node);
    return dependencies.length === 1 && dependencies[0] === "isAuthenticated" && sourceText(node).includes("clearPendingRoute()");
  });
  const authLoader = appFunction.body.body.find(node => node.type === "IfStatement" && sourceText(node.consequent).includes("authLoadingPanel"));
  const viewKeyDeclaration = appProgram.body.find(node => node.type === "VariableDeclaration" && node.declarations.some(declaration => declaration.id.name === "viewKeySet"));
  const authCode = babel.core().transformSync([
    viewKeyDeclaration,
    ...["isViewKey", "normalizePathname", "parseRouteState", "sanitizeRedirectTarget"].map(name => findFunction(appProgram.body, name)),
    ...["clearPendingRoute", "setActiveView", "applyPostAuthRedirect", "handleLogout"].map(name => findFunction(appFunction.body.body, name))
  ].map(sourceText).join("\n") + `\nfunction renderAuthEffects() {\n${sourceText(clearUnauthenticatedRouteEffect)}\n${sourceText(authRouteEffect)}\n${sourceText(completedRouteEffect)}\n}\nfunction shouldShowAuthLoader() { return ${sourceText(authLoader.test)}; }`, {
    filename: "auth-navigation.ts", configFile: false, babelrc: false, presets: [babel.presetTypescript()]
  }).code;

  function authRouteHarness({ isAdmin = false, url = "/profile", authenticated = true } = {}) {
    const origin = "https://prismatica.example.test";
    const routeRequests = [], apiRequests = [], dependencies = [], effects = [];
    let effectIndex = 0, completeLogout;
    const scope = {
      URL, URLSearchParams, isAuthenticated: authenticated, isAuthResolved: true,
      currentUser: { isAdmin }, homeView: isAdmin ? "adminReviews" : "dashboard",
      selectedProjectId: "previous-review", pendingRoutePath: null, pendingAuthAction: null,
      confirmDiscardExtractionAnswers: () => true,
      buildPathForState, startTransition: callback => callback(),
      getPendingRouteLabel: view => `Opening ${view}`,
      setPendingRoutePath: value => scope.pendingRoutePath = value,
      setPendingRouteLabel: value => scope.pendingRouteLabel = value,
      setSelectedProjectId: value => scope.selectedProjectId = value,
      setPendingAuthAction: value => scope.pendingAuthAction = value,
      setIsAuthenticated: value => scope.isAuthenticated = value,
      initialWorkspace: { currentUserId: "guest", projects: [] },
      sessionGeneration: 0, commentVersions: { current: new Map() },
      setSessionGeneration: update => scope.sessionGeneration = update(scope.sessionGeneration),
      setWorkspace: value => scope.workspace = value,
      clearLoginPassword: noop,
      apiRequest(target, options) {
        apiRequests.push({ url: target, method: options.method });
        return new Promise(resolve => { completeLogout = () => resolve({ ok: true }); });
      },
      router: {
        replace: target => routeRequests.push({ method: "replace", target }),
        push: target => routeRequests.push({ method: "push", target })
      },
      window: { location: { origin } },
      useEffect(effect, nextDependencies) {
        const index = effectIndex++, previous = dependencies[index];
        if (!previous || nextDependencies.some((value, position) => !Object.is(value, previous[position]))) {
          dependencies[index] = nextDependencies;
          effects.push(effect);
        }
      }
    };
    vm.runInContext(authCode, vm.createContext(scope));
    function render() {
      effectIndex = 0;
      scope.renderAuthEffects();
      effects.splice(0).forEach(effect => effect());
    }
    function commitRoute(target) {
      const location = new URL(target, origin);
      scope.pathname = location.pathname;
      scope.routeSearch = location.search.slice(1);
      scope.searchParams = location.searchParams;
      scope.requestedProjectId = scope.parseRouteState(location.pathname, location.search).projectId ?? null;
      scope.window.location.pathname = location.pathname;
      render();
    }
    commitRoute(url);
    return { scope, render, commitRoute, routeRequests, apiRequests, completeLogout: () => completeLogout() };
  }

  for (const isAdmin of [false, true]) {
    const destination = isAdmin ? "/admin/reviews" : "/dashboard";
    const auth = authRouteHarness({ isAdmin });
    const logout = auth.scope.handleLogout();
    assert.equal(auth.scope.pendingAuthAction, "logout", "sign out shows pending feedback while the request is in flight");
    auth.render();
    assert.deepEqual(auth.routeRequests, [], "logout waits for its request before changing the page");
    auth.completeLogout();
    await logout;
    assert.equal(auth.scope.sessionGeneration, 1, "logout invalidates pending workspace responses");
    assert.equal(auth.scope.workspace, auth.scope.initialWorkspace, "signing out clears cached review data before switching accounts");
    assert.deepEqual(auth.apiRequests, [{ url: "/api/auth/logout", method: "POST" }]);
    assert.deepEqual(auth.routeRequests, [], "logout leaves navigation to the central auth guard");
    auth.render();
    assert.deepEqual(auth.routeRequests, [{ method: "replace", target: "/sign-in" }], "logging out of Profile opens plain sign-in, without an intermediate dashboard or saved Profile target");
    assert.equal(auth.scope.pathname, "/profile", "the old Profile pathname remains until the router commits");
    auth.commitRoute("/sign-in");
    assert.equal(auth.scope.shouldShowAuthLoader(), false, "signed-out users can see the sign-in form");
    auth.scope.isAuthenticated = true;
    auth.render();
    assert.equal(auth.scope.shouldShowAuthLoader(), true, "login keeps the loading screen until its destination commits");
    assert.equal(auth.routeRequests.at(-1).target, destination, "ordinary sign-in opens the role's Home page");
    auth.commitRoute(destination);
    assert.equal(auth.scope.shouldShowAuthLoader(), false, "the app shell appears after Home commits");
    assert.equal(auth.scope.pendingRoutePath, null);

    for (const target of ["/profile", "https://external.example.test/profile", "//external.example.test/projects/review", "/projects/review/unknown-view"]) {
      const stale = authRouteHarness({ isAdmin, url: `/sign-in?redirect=${encodeURIComponent(target)}`, authenticated: true });
      assert.deepEqual(stale.routeRequests, [{ method: "replace", target: destination }], `stale, external, or unknown target ${target} falls back to Home`);
      assert.equal(stale.scope.selectedProjectId, "previous-review", "rejected targets do not change the selected review");
    }
  }

  const deepLink = "/projects/review%20one/screening?queue=pending";
  const deepAuth = authRouteHarness({ url: deepLink, authenticated: false });
  const signInLink = `/sign-in?redirect=${encodeURIComponent(deepLink)}`;
  assert.deepEqual(deepAuth.routeRequests, [{ method: "replace", target: signInLink }], "an explicit review deep link is retained through sign-in");
  deepAuth.commitRoute(signInLink);
  deepAuth.scope.isAuthenticated = true;
  deepAuth.render();
  assert.equal(deepAuth.routeRequests.at(-1).target, deepLink, "login returns to the known review route and keeps its query");
  assert.equal(deepAuth.scope.selectedProjectId, "review one", "the target review becomes selected");
  assert.equal(deepAuth.scope.shouldShowAuthLoader(), true);
  deepAuth.commitRoute(deepLink);
  assert.equal(deepAuth.scope.shouldShowAuthLoader(), false);
  for (const view of ["screeningConflicts", "fullTextConflicts"]) {
    const conflictDeepLink = `${buildPathForState(view, "review / one")}?status=open`;
    const conflictAuth = authRouteHarness({ url: conflictDeepLink, authenticated: false });
    const parsedConflictRoute = conflictAuth.scope.parseRouteState(conflictDeepLink.split("?")[0], "?status=open");
    assert.equal(parsedConflictRoute.view, view);
    assert.equal(parsedConflictRoute.projectId, "review / one");
    assert.equal(parsedConflictRoute.isKnownRoute, true, `${view}: direct visits are known review routes`);
    const conflictSignIn = `/sign-in?redirect=${encodeURIComponent(conflictDeepLink)}`;
    assert.equal(conflictAuth.routeRequests.at(-1).target, conflictSignIn, `${view}: signed-out deep links retain their destination`);
    conflictAuth.commitRoute(conflictSignIn);
    conflictAuth.scope.isAuthenticated = true;
    conflictAuth.render();
    assert.equal(conflictAuth.routeRequests.at(-1).target, conflictDeepLink, `${view}: sign-in returns to the requested conflict page`);
    conflictAuth.commitRoute(conflictDeepLink);
    assert.equal(conflictAuth.scope.shouldShowAuthLoader(), false);
  }
  const unresolvedAuth = authRouteHarness({ authenticated: false });
  unresolvedAuth.scope.isAuthResolved = false;
  unresolvedAuth.routeRequests.length = 0;
  unresolvedAuth.render();
  assert.deepEqual(unresolvedAuth.routeRequests, [], "unresolved sessions do not redirect prematurely");
  assert.equal(unresolvedAuth.scope.shouldShowAuthLoader(), true);

  console.log("Navigation checks passed: dedicated phase conflict pages, overview and queue links, conflict deep links through sign-in, phase access and sidebar selection, no checkout while listing conflicts, auth logout/login redirects and loading with delayed router commits, safe Home fallback and review deep links, European reviewed timestamps and newest-first citations, deletion redirects with delayed router commits, missing-project access checks, link URLs, locked phases, skip link, keyboard menus, navigation scroll reset and history/anchor preservation, mobile queue advancement scroll and reduced motion, viewport loading overlay, mobile navigation focus, queue disclosure and content order, and responsive CSS at 320–1440px.");
} finally {
  Module._resolveFilename = originalResolve; Module._load = originalLoad;
  if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  fs.rmSync(temp, { recursive: true, force: true });
}
