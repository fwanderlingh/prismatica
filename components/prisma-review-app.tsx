"use client";

import { buildPathForState, buildReviewedFullTextReportPath } from "@/lib/navigation";
import { StudyDoiEditContext } from "@/components/doi-edit";
import { PaperComments } from "@/components/paper-comments";
import { NavigationProvider } from "@/components/navigation-link";
import { useUserPresence } from "@/components/use-user-presence";
import { useReviewCheckout, type ReviewCheckoutRequest, type ReviewCheckoutTarget } from "@/components/use-review-checkout";
import { useReviewQueueScroll, type SavedQueueDecision } from "@/components/use-review-queue-scroll";
import { useExtractionDiscardConfirmation } from "@/components/use-extraction-discard-confirmation";
import { hasUnsavedExtractionAnswers } from "@/lib/extractionDraft";
import type { FeedbackMessage } from "@/lib/feedback";

import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  ClipboardCheck,
  Download,
  FileSearch,
  FolderPlus,
  GitMerge,
  History,
  HardDrive,
  Home,
  Info,
  Import,
  LayoutDashboard,
  Server,
  Settings,
  Wrench,
  Users
} from "lucide-react";
import {
  dedupCandidates as seedDedupCandidates,
  initialDecisions,
  initialWorkflowEvents,
  reportQueue,
  reviewProjects,
  type AppUser,
  type WorkspaceUser,
  screeningStudies,
  type DedupCandidate,
  type Decision,
  type ExtractionFieldType,
  type ExtractionResponse,
  type ExtractionResponseValue,
  type ExtractionTemplate,
  type ImportBatch,
  type ProjectWorkflowConflict,
  type ReviewProject,
  type Report,
  type Study,
  type WebsitePalette,
  type WebsiteTheme,
  type WebsiteWidth,
  type ViewKey,
  type WorkflowEvent
} from "@/lib/prismaData";
import { groupByKey } from "@/lib/collectionIndexes";
import { getProjectAuditEvents } from "@/lib/auditHistory";
import { mergePaperComment, mergeProjectWorkspace, validateProjectResponse, workspaceData, type WorkspaceData } from "@/lib/projectWorkspace";
import { getExportConsistency } from "@/lib/exportConsistency";
import { getExtractionConsensusQueue } from "@/lib/consensusQueue";
import { getNavigationAttention, getProjectAttention } from "@/lib/projectAttention";
import { readFileWithProgress, readImportProgress, type LoadProgress as LoadingProgress } from "@/lib/loadProgress";
import { LoadProgress } from "./review-sections/load-progress";
import type { ApiErrorPayload, AppAuthSettings, AppMutationPayload, AppStatePayload, AuthSessionPayload, ProfileUpdatePayload, PublicAuthConfigPayload } from "@/lib/apiTypes";
import { evaluateStage, type DecisionValue } from "@/lib/workflow";
import { formatAuthorList } from "@/lib/reviewDisplay";
import {
  getActiveExtractionReports,
  getActiveFullTextReports,
  getActiveTitleAbstractStudies,
  getConfirmedDuplicateStudyIds,
  getCountsForProject,
  getDedupCandidateProjectId,
  getNextReviewQueueItemId,
  getPendingReviewWorkCounts,
  getProjectPhaseProgress,
  getScreeningCompletion,
  getWorkflowReportsForProject,
  getSequentialPhaseAccess,
  sortReportsByStudyOrder,
  sumObject
} from "@/lib/workflowSelectors";
import { FullTextSection } from "./review-sections/full-text-section";
import { PdfUploadSection } from "./review-sections/pdf-upload-section";
import { ExtractionSection } from "./review-sections/extraction-section";
import { ConsensusSection } from "./review-sections/consensus-section";
import { ExclusionReasonCorrections } from "./review-sections/exclusion-reason-corrections";
import { DashboardSection } from "./review-sections/dashboard-section";
import { ProjectDashboardSection } from "./review-sections/project-dashboard-section";
import { ConflictsSection } from "./review-sections/conflicts-section";
import { ExportsSection } from "./review-sections/exports-section";
import { AuditTrailSection } from "./review-sections/audit-trail-section";
import { AboutSection } from "./review-sections/about-section";
import { AdminReviewsSection } from "./review-sections/admin-reviews-section";
import { RegisteredUsersSection } from "./review-sections/registered-users-section";
import { SystemSettingsSection } from "./review-sections/system-settings-section";
import { MaintenanceSection } from "./review-sections/maintenance-section";
import { StorageInfoSection } from "./review-sections/storage-info-section";
import { InfrastructureSection } from "./review-sections/infrastructure-section";
import { ImportEditorSection } from "./review-sections/import-editor-section";
import { ImportsSection } from "./review-sections/imports-section";
import { DedupSection } from "./review-sections/dedup-section";
import { ScreeningSection } from "./review-sections/screening-section";
import { ReviewedItemsSection, type ReviewedQueueItem } from "./review-sections/reviewed-items-section";
import { ReviewedFullTextReportSection } from "./review-sections/reviewed-full-text-report-section";
import { RiskSection } from "./review-sections/risk-section";
import { LoginShell } from "./review-sections/login-shell";
import { AppSidebar } from "./review-sections/app-sidebar";
import { AppShell } from "./review-sections/app-shell";
import { SettingsSection } from "./review-sections/settings-section";
import { ProfileSection, type ProfileSaveAction } from "./review-sections/profile-section";
import { NewProjectSection, type NewProjectInviteDraft } from "./review-sections/new-project-section";
import { useNewProjectState, type NewProjectForm } from "./use-new-project-state";
import { useAuthState } from "./use-auth-state";
import { TemporaryPasswordDialog, type TemporaryPasswordNotice } from "./temporary-password-dialog";

type NavItem = {
  key: ViewKey;
  label: string;
  path: string;
  Icon?: LucideIcon;
};

type DecisionAction = {
  studyId: string;
  previousDecisionId?: string;
};

type ReopenPhase = "screening" | "fullText" | "extraction";

type PendingReopenItem = {
  phase: ReopenPhase;
  id: string;
} | null;

type FormSubmitEvent = {
  preventDefault: () => void;
};

type WorkflowConflict = ProjectWorkflowConflict & {
  studyIndex?: number;
};

const numberFormatter = new Intl.NumberFormat("en-US");
const AUDIT_PAGE_SIZE = 10;
const BRAND_NAME = "PRISMATICA";
const BRAND_TAGLINE = "Open source PRISMA review platform";
const BRAND_LOGO_ALT = `${BRAND_NAME} logo`;
const defaultAuthSettings: AppAuthSettings = {
  registrationEnabled: true,
  transactionalEmailEnabled: false,
};

const defaultReviewSettings = {
  screeningCheckoutWindowMinutes: 60,
  extractionCheckoutWindowMinutes: 120,
  pdfUploadMaxSizeMb: 25,
  auditHistoryLimit: 100
};

const globalNavItems: NavItem[] = [
  { key: "dashboard", label: "All Reviews", path: "/dashboard", Icon: Home },
  { key: "newProject", label: "New Review", path: "/projects/new", Icon: FolderPlus },
  { key: "adminReviews", label: "Review Admin", path: "/admin/reviews", Icon: LayoutDashboard },
  { key: "registeredUsers", label: "Registered Users", path: "/admin/users", Icon: Users },
  { key: "systemSettings", label: "System Settings", path: "/admin/settings", Icon: Settings },
  { key: "maintenance", label: "Maintenance Mode", path: "/admin/maintenance", Icon: Wrench },
  { key: "storageInfo", label: "Storage Info", path: "/admin/storage", Icon: HardDrive },
  { key: "infrastructure", label: "Infrastructure", path: "/admin/infrastructure", Icon: Server },
  { key: "profile", label: "Profile", path: "/profile" },
  { key: "about", label: "About", path: "/about", Icon: Info }
];

const projectNavItems: NavItem[] = [
  { key: "projectDashboard", label: "Overview", path: "/project/current/dashboard", Icon: LayoutDashboard },
  { key: "imports", label: "Imports", path: "/project/current/imports", Icon: Import },
  { key: "dedup", label: "Dedup", path: "/project/current/dedup", Icon: GitMerge },
  { key: "screening", label: "Screening", path: "/project/current/screen/title-abstract", Icon: FileSearch },
  { key: "fullText", label: "Full text", path: "/project/current/full-text", Icon: BookOpen },
  { key: "extraction", label: "Extraction", path: "/project/current/extraction", Icon: ClipboardCheck },
  { key: "consensus", label: "Consensus", path: "/project/current/extraction/consensus", Icon: GitMerge },
  //{ key: "risk", label: "Risk of Bias", path: "/project/current/risk-of-bias", Icon: ShieldCheck },
  { key: "exports", label: "Exports", path: "/project/current/exports", Icon: Download },
  { key: "audit", label: "Audit", path: "/project/current/audit", Icon: History },
  { key: "settings", label: "Settings", path: "/project/current/settings", Icon: Settings }
];

const globalViewKeys: ViewKey[] = ["dashboard", "newProject", "about", "adminReviews", "registeredUsers", "systemSettings", "maintenance", "storageInfo", "infrastructure", "profile"];
const reviewPhaseNavKeys = new Set<ViewKey>([
  "imports",
  "dedup",
  "screening",
  "screeningConflicts",
  "screeningReviewed",
  "fullText",
  "fullTextConflicts",
  "fullTextReviewed",
  "pdfUpload",
  "extraction",
  "extractionReviewed",
  "consensus"
]);
const viewKeySet = new Set<ViewKey>([
  "dashboard",
  "projectDashboard",
  "imports",
  "dedup",
  "screening",
  "screeningConflicts",
  "screeningReviewed",
  "fullText",
  "fullTextConflicts",
  "fullTextReviewed",
  "pdfUpload",
  "extraction",
  "extractionReviewed",
  "consensus",
  "risk",
  "exports",
  "audit",
  "settings",
  "newProject",
  "about",
  "adminReviews",
  "registeredUsers",
  "systemSettings",
  "maintenance",
  "storageInfo",
  "infrastructure",
  "profile"
]);

function isViewKey(value: string | null): value is ViewKey {
  return value !== null && viewKeySet.has(value as ViewKey);
}

function isProjectScopedView(view: ViewKey) {
  return !globalViewKeys.includes(view);
}

function normalizePathname(pathname: string) {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}


function getViewLabel(view: ViewKey) {
  const subpageLabels: Partial<Record<ViewKey, string>> = {
    screeningConflicts: "Screening Conflicts",
    screeningReviewed: "Screening Reviewed",
    fullTextConflicts: "Full Text Conflicts",
    fullTextReviewed: "Full text reviewed",
    pdfUpload: "PDFs Upload",
    extractionReviewed: "Extraction Reviewed"
  };
  return subpageLabels[view] ?? globalNavItems.find((item) => item.key === view)?.label ?? projectNavItems.find((item) => item.key === view)?.label ?? "Review";
}

function parseRouteState(pathname: string, search: string): { view: ViewKey; projectId?: string; isKnownRoute: boolean } {
  const normalizedPath = normalizePathname(pathname);

  if (normalizedPath === "/" || normalizedPath === "/dashboard") {
    return { view: "dashboard", isKnownRoute: true };
  }
  if (normalizedPath === "/projects/new") {
    return { view: "newProject", isKnownRoute: true };
  }
  if (normalizedPath === "/about") {
    return { view: "about", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/reviews") {
    return { view: "adminReviews", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/users") {
    return { view: "registeredUsers", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/settings") {
    return { view: "systemSettings", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/maintenance") {
    return { view: "maintenance", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/storage") {
    return { view: "storageInfo", isKnownRoute: true };
  }
  if (normalizedPath === "/admin/infrastructure") {
    return { view: "infrastructure", isKnownRoute: true };
  }
  if (normalizedPath === "/profile") {
    return { view: "profile", isKnownRoute: true };
  }
  if (normalizedPath === "/sign-in") {
    return { view: "dashboard", isKnownRoute: true };
  }

  const parts = normalizedPath.split("/").filter(Boolean);
  if (parts[0] === "projects" && parts[1] && parts[1] !== "new") {
    const routeKey = parts.slice(2).join("/");
    const routeViewMap: Record<string, ViewKey> = {
      "": "projectDashboard",
      imports: "imports",
      dedup: "dedup",
      screening: "screening",
      "screening/conflicts": "screeningConflicts",
      "screening/reviewed": "screeningReviewed",
      "screen/title-abstract": "screening",
      "full-text": "fullText",
      "full-text/conflicts": "fullTextConflicts",
      "full-text/reviewed": "fullTextReviewed",
      "full-text/pdf-upload": "pdfUpload",
      extraction: "extraction",
      "extraction/reviewed": "extractionReviewed",
      "extraction/consensus": "consensus",
      risk: "risk",
      exports: "exports",
      audit: "audit",
      settings: "settings"
    };
    const routeView = routeViewMap[routeKey];

    return {
      view: routeView ?? "projectDashboard",
      projectId: decodeURIComponent(parts[1]),
      isKnownRoute: routeView !== undefined
    };
  }

  // Backward compatibility for links using query params.
  const params = new URLSearchParams(search);
  const requestedView = params.get("view");
  const requestedProjectId = params.get("projectId");

  return {
    view: isViewKey(requestedView) ? requestedView : "dashboard",
    projectId: requestedProjectId ?? undefined,
    isKnownRoute: isViewKey(requestedView)
  };
}

function sanitizeRedirectTarget(redirectTarget: string | null) {
  if (!redirectTarget) {
    return null;
  }

  try {
    const url = new URL(redirectTarget, window.location.origin);
    if (url.origin !== window.location.origin) {
      return null;
    }

    const normalizedPath = normalizePathname(url.pathname);
    if (normalizedPath === "/sign-in") {
      return null;
    }

    return `${normalizedPath}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

type ProjectSettingsForm = Omit<NewProjectForm, "memberIds">;
type ProjectSettingsFormState = ProjectSettingsForm & {
  exclusionReasonsText: string;
};

type ImportDetailForm = {
  sourceName: string;
  filename: string;
};

type StudyEditForm = {
  title: string;
  authors: string;
  journal: string;
  year: string;
  doi: string;
  keywords: string;
  abstract: string;
};

type ExtractionTemplateFieldForm = {
  id: string;
  title: string;
  type: ExtractionFieldType;
  optionsText: string;
};

type ExtractionTemplateForm = {
  title: string;
  fields: ExtractionTemplateFieldForm[];
};

type ProjectUserStats = {
  user: WorkspaceUser;
  importedRecords: number;
  duplicatePairsResolved: number;
  screened: number;
  uploadedPdf: number;
  fullTextReviews: number;
  extractions: number;
};

type PhaseNavState = "done" | "current" | "pending";
type PhaseAccessMap = Partial<Record<ViewKey, boolean>>;

const emptyProjectSettingsForm: ProjectSettingsFormState = {
  title: "",
  organization: "",
  protocolId: "",
  description: "",
  searchStrategies: "",
  dueDate: "",
  blindMode: true,
  abstractRequiredVotes: 2,
  fullTextRequiredVotes: 2,
  extractionRequiredVotes: 2,
  exclusionReasonsText: "",
  maybePolicy: "advance_to_full_text",
  requireSequentialPhases: true
};
function parseExclusionReasonsText(value: string) {
  const uniqueReasons = new Set<string>();
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    uniqueReasons.add(trimmed);
  }
  return Array.from(uniqueReasons);
}

const emptyImportDetailForm: ImportDetailForm = {
  sourceName: "",
  filename: ""
};

const emptyStudyEditForm: StudyEditForm = {
  title: "",
  authors: "",
  journal: "",
  year: "",
  doi: "",
  keywords: "",
  abstract: ""
};

function createClientId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createBlankExtractionField(type: ExtractionFieldType = "multiline_text"): ExtractionTemplateFieldForm {
  return {
    id: createClientId("field"),
    title: "",
    type,
    optionsText: type === "multiline_text" ? "" : "Yes\nNo"
  };
}

function createExtractionTemplateFormFromTemplate(template: ExtractionTemplate): ExtractionTemplateForm {
  return {
    title: template.title,
    fields: template.fields.map((field) => ({
      id: field.id,
      title: field.title,
      type: field.type,
      optionsText: field.options.join("\n")
    }))
  };
}

const emptyExtractionTemplateForm: ExtractionTemplateForm = {
  title: "Data Template",
  fields: [
    {
      id: "field-initial",
      title: "",
      type: "multiline_text",
      optionsText: ""
    }
  ]
};

const guestUser: AppUser = {
  id: "guest",
  name: "New reviewer",
  email: "",
  isAdmin: false,
  initials: "NR",
  organization: "Prismatica",
  title: "Reviewer",
  timezone: "Europe/Rome",
  avatarColor: "#167d7f",
  websitePalette: "teal",
  websiteTheme: "system"
};

const initialWorkspace: WorkspaceData = {
  currentUserId: guestUser.id, users: [], projects: reviewProjects, imports: [], studies: [], reports: reportQueue,
  extractionTemplates: [], extractionResponses: [], extractionConsensus: [],
  decisions: initialDecisions, workflowConflicts: [], events: initialWorkflowEvents, dedupCandidates: seedDedupCandidates
};

class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly maintenance: boolean) {
    super(message);
  }
}

function isWorkspacePayload(value: AppStatePayload) {
  return typeof value?.currentUser?.id === "string" && typeof value.currentUser.email === "string" && Array.isArray(value.users) &&
    value.users.some(user => user?.id === value.currentUser.id && typeof user.email === "string") &&
    [value.projects, value.imports, value.studies, value.reports, value.extractionTemplates,
      value.extractionResponses, value.extractionConsensus, value.decisions, value.workflowConflicts,
      value.events, value.dedupCandidates].every(Array.isArray);
}

async function apiRequest<T>(url: string, init?: RequestInit, onProgress?: (progress: LoadingProgress) => void): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, { ...init, headers });
  onProgress?.({ label: "Receiving workspace data", detail: "Loading your reviews, citations, and decisions." });
  const payload = (await response.json().catch(() => ({}))) as T | ApiErrorPayload;
  if (!response.ok) {
    const failure = payload as ApiErrorPayload | null;
    const maintenance = response.status === 503 && failure?.maintenance === true;
    if (maintenance && window.location.pathname !== "/sign-in") {
      window.location.replace("/maintenance");
    }
    throw new ApiRequestError(failure?.error || "The server request failed.", response.status, maintenance);
  }

  return payload as T;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "The server request failed.";
}

function formatExtractionResponseValue(value: ExtractionResponseValue | undefined) {
  if (Array.isArray(value)) {
    return value.join(" | ");
  }
  return value?.trim() || "-";
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 8192;
  let binary = "";
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(index, index + chunkSize));
  }
  return btoa(binary);
}

export function PrismaReviewApp() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeSearch = searchParams.toString();
  const routeState = useMemo(
    () => parseRouteState(pathname ?? "/dashboard", routeSearch ? `?${routeSearch}` : ""),
    [pathname, routeSearch]
  );
  const activeView = routeState.view;
  const reviewedFullTextReportId = activeView === "fullTextReviewed" ? searchParams.get("reportId") : null;
  const requestedProjectId = routeState.projectId ?? null;
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [pendingRoutePath, setPendingRoutePath] = useState<string | null>(null);
  const [pendingRouteLabel, setPendingRouteLabel] = useState("");
  const [isAuthResolved, setIsAuthResolved] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [websiteVisitCount, setWebsiteVisitCount] = useState<number | null>(null);
  const [websiteVisitCountLoading, setWebsiteVisitCountLoading] = useState(false);
  const websiteVisitRequestStarted = useRef(false);
  const [pendingAuthAction, setPendingAuthAction] = useState<"login" | "register" | "logout" | null>(null);
  const [workspace, setWorkspace] = useState(initialWorkspace);
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const commentVersions = useRef(new Map<string, number>());
  const {
    currentUserId, users, projects, imports, studies, reports, extractionTemplates, extractionResponses,
    extractionConsensus, decisions, workflowConflicts: serverWorkflowConflicts, events, dedupCandidates
  } = workspace;
  const [authSettings, setAuthSettings] = useState<AppAuthSettings>(defaultAuthSettings);
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);
  const [authSettingsMessage, setAuthSettingsMessage] = useState("");
  const [authNotice, setAuthNotice] = useState("");
  const [reviewSettings, setReviewSettings] = useState(defaultReviewSettings);
  const [reviewSettingsMessage, setReviewSettingsMessage] = useState("");
  const [reviewSettingsForm, setReviewSettingsForm] = useState({
    screeningCheckoutWindowMinutes: defaultReviewSettings.screeningCheckoutWindowMinutes,
    extractionCheckoutWindowMinutes: defaultReviewSettings.extractionCheckoutWindowMinutes,
    auditHistoryLimit: defaultReviewSettings.auditHistoryLimit,
    pdfUploadMaxSizeMb: defaultReviewSettings.pdfUploadMaxSizeMb
  });
  const [captchaChallenge, setCaptchaChallenge] = useState<PublicAuthConfigPayload["captcha"] | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState(() => requestedProjectId ?? reviewProjects[0].id);
  const [teamUserSearch, setTeamUserSearch] = useState("");
  const [temporaryPasswordNotices, setTemporaryPasswordNotices] = useState<TemporaryPasswordNotice[]>([]);

  function showTemporaryPassword(payload: AppMutationPayload, user: { name: string; email: string }, reason: TemporaryPasswordNotice["reason"] = "created") {
    if (!payload.temporaryPassword) return;
    const notice = { ...user, password: payload.temporaryPassword, reason };
    setTemporaryPasswordNotices((previous) => [...previous, notice]);
  }

  const [inviteForm, setInviteForm] = useState({
    name: "",
    email: "",
    title: "Reviewer"
  });
  const [teamFeedback, setTeamFeedbackState] = useState<(FeedbackMessage & { projectId: string }) | null>(null);
  const [teamRolePendingUserId, setTeamRolePendingUserId] = useState<string | null>(null);
  const [teamRemovePendingUserId, setTeamRemovePendingUserId] = useState<string | null>(null);
  const [teamAddPendingUserId, setTeamAddPendingUserId] = useState<string | null>(null);
  const [isInvitingProjectUser, setIsInvitingProjectUser] = useState(false);
  const [dashboardMessage, setDashboardMessage] = useState("");
  const [newProjectTeamMessage, setNewProjectTeamMessage] = useState("");
  const [newProjectMemberSearch, setNewProjectMemberSearch] = useState("");
  const [newProjectInviteDraft, setNewProjectInviteDraft] = useState<NewProjectInviteDraft>({
    name: "",
    email: "",
    title: "Reviewer"
  });
  const [queuedNewProjectInvites, setQueuedNewProjectInvites] = useState<NewProjectInviteDraft[]>([]);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [projectSettingsForm, setProjectSettingsForm] = useState<ProjectSettingsFormState>(emptyProjectSettingsForm);
  const [projectSettingsMessage, setProjectSettingsMessage] = useState("");
  const [isSavingProjectSettings, setIsSavingProjectSettings] = useState(false);
  const [isSavingImportDetails, setIsSavingImportDetails] = useState(false);
  const [isSavingStudyEdit, setIsSavingStudyEdit] = useState(false);
  const [isReviewingImportWarnings, setIsReviewingImportWarnings] = useState(false);
  const [pendingReviewedStudyId, setPendingReviewedStudyId] = useState("");
  const [pendingDeleteStudyId, setPendingDeleteStudyId] = useState("");
  const [pendingDeleteImportId, setPendingDeleteImportId] = useState("");
  const [deleteProjectMessage, setDeleteProjectMessage] = useState("");
  const [isDeletingProject, setIsDeletingProject] = useState(false);
  const [pendingDedupAction, setPendingDedupAction] = useState<{
    candidateId: string;
    status: DedupCandidate["status"];
    excludedStudyId?: string;
  } | null>(null);
  const [isRejectingAllDedupCandidates, setIsRejectingAllDedupCandidates] = useState(false);
  const [dedupMessage, setDedupMessage] = useState("");
  const [selectedScreeningStudyId, setSelectedScreeningStudyId] = useState("");
  const [screeningQueueTailByReviewer, setScreeningQueueTailByReviewer] = useState<Record<string, string[]>>({});
  const [savedQueueDecision, setSavedQueueDecision] = useState<SavedQueueDecision | null>(null);
  const [decisionActions, setDecisionActions] = useState<DecisionAction[]>([]);
  const [pendingScreeningDecision, setPendingScreeningDecision] = useState<Exclude<DecisionValue, "not_retrieved"> | null>(null);
  const [isUndoingScreeningDecision, setIsUndoingScreeningDecision] = useState(false);
  const [pendingReopenItem, setPendingReopenItem] = useState<PendingReopenItem>(null);
  const [screeningMessage, setScreeningMessage] = useState("");
  const [activeReportId, setActiveReportId] = useState("");
  const [auditPage, setAuditPage] = useState(1);
  const [activeExtractionReportId, setActiveExtractionReportId] = useState("");
  const [activeConsensusReportId, setActiveConsensusReportId] = useState("");
  const [extractionTemplateForm, setExtractionTemplateForm] = useState<ExtractionTemplateForm>(emptyExtractionTemplateForm);
  const [isEditingExtractionTemplate, setIsEditingExtractionTemplate] = useState(false);
  const [extractionFormValues, setExtractionFormValues] = useState<Record<string, ExtractionResponseValue>>({});
  const [extractionFormBaseline, setExtractionFormBaseline] = useState<{
    key: string;
    values: Record<string, ExtractionResponseValue>;
  }>({ key: "", values: {} });
  const [extractionMessage, setExtractionMessage] = useState("");
  const [isCreatingExtractionTemplate, setIsCreatingExtractionTemplate] = useState(false);
  const [isSubmittingExtractionResponse, setIsSubmittingExtractionResponse] = useState(false);
  const [consensusFormValues, setConsensusFormValues] = useState<Record<string, ExtractionResponseValue>>({});
  const [consensusMessage, setConsensusMessage] = useState("");
  const [isFinalizingExtractionConsensus, setIsFinalizingExtractionConsensus] = useState(false);
  const [exportMessage, setExportMessage] = useState("");
  const [isExportingConsensusCsv, setIsExportingConsensusCsv] = useState(false);
  const [pendingReasonCorrectionReportId, setPendingReasonCorrectionReportId] = useState("");
  const [reasonCorrectionMessage, setReasonCorrectionMessage] = useState("");
  const [reasonCorrectionMessageProjectId, setReasonCorrectionMessageProjectId] = useState("");
  const [fullTextReason, setFullTextReason] = useState("");
  const [screeningCheckoutIssue, setScreeningCheckoutIssue] = useState<{ key: string; error: string } | null>(null);
  const [fullTextCheckoutIssue, setFullTextCheckoutIssue] = useState<{ key: string; error: string } | null>(null);
  const [fullTextMessage, setFullTextMessage] = useState("");
  const [pendingFullTextAction, setPendingFullTextAction] = useState<"upload" | "retrieval" | "include" | "exclude" | null>(null);
  const [importMessage, setImportMessage] = useState("");
  const [isImportingCitation, setIsImportingCitation] = useState(false);
  const [importProgress, setImportProgress] = useState<LoadingProgress | null>(null);
  const [workspaceProgress, setWorkspaceProgress] = useState<LoadingProgress>({ label: "Loading your workspace", detail: "Waiting for your reviews and permissions from the server." });
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = useState(false);
  const [workspaceAttempt, setWorkspaceAttempt] = useState(0);
  const [selectedImportId, setSelectedImportId] = useState("");
  const [isImportEditorOpen, setIsImportEditorOpen] = useState(false);
  const [importDetailFeedback, setImportDetailFeedbackState] = useState<(FeedbackMessage & { projectId: string; importId: string }) | null>(null);
  const [importDetailForm, setImportDetailForm] = useState<ImportDetailForm>(emptyImportDetailForm);
  const [studyEditId, setStudyEditId] = useState("");
  const [studyEditForm, setStudyEditForm] = useState<StudyEditForm>(emptyStudyEditForm);
  const [accountMessage, setAccountMessage] = useState("");
  const [accountMessageTarget, setAccountMessageTarget] = useState<ProfileSaveAction>("account");
  const [pendingAccountAction, setPendingAccountAction] = useState<ProfileSaveAction | null>(null);
  const [adminDirectoryMessage, setAdminDirectoryMessage] = useState("");
  const [adminCreateUserMessage, setAdminCreateUserMessage] = useState("");
  const [isCreatingAdminUser, setIsCreatingAdminUser] = useState(false);
  const [pendingAdminUserAction, setPendingAdminUserAction] = useState<{ userId: string; action: "reset" | "delete" | "role" } | null>(null);
  const [isUpdatingRegistrationSetting, setIsUpdatingRegistrationSetting] = useState(false);
  const [isUpdatingReviewSettings, setIsUpdatingReviewSettings] = useState(false);
  const [adminCreateUserForm, setAdminCreateUserForm] = useState({
    name: "",
    email: "",
    organization: "",
    title: "Reviewer"
  });
  const [accountForm, setAccountForm] = useState({
    name: "",
    organization: "",
    title: "",
    currentPassword: "",
    newPassword: "",
    websitePalette: "teal" as WebsitePalette,
    websiteTheme: "system" as WebsiteTheme,
    websiteWidth: "limited" as WebsiteWidth
  });
  const bibtexInputRef = useRef<HTMLInputElement>(null);
  const risInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const previousSettingsProjectIdRef = useRef(selectedProjectId);

  const {
    authMode,
    loginEmail,
    loginPassword,
    showLoginPassword,
    showRegisterPassword,
    loginError,
    registerForm,
    setLoginEmail,
    setLoginPassword,
    setLoginError,
    switchAuthMode,
    toggleLoginPasswordVisibility,
    toggleRegisterPasswordVisibility,
    updateRegisterForm,
    resetRegisterForm,
    clearRegisterCaptcha,
    clearLoginPassword
  } = useAuthState({
    registrationEnabled: authSettings.registrationEnabled,
    isAuthenticated,
    hasCaptchaChallenge: Boolean(captchaChallenge),
    loadAuthConfig
  });

  const accountProfiles = useMemo(() => users.filter((user): user is AppUser => user.email !== undefined), [users]);
  const currentUser = accountProfiles.find((user) => user.id === currentUserId) ?? guestUser;
  const homeView = currentUser.isAdmin ? "adminReviews" : "dashboard";
  useUserPresence(isAuthenticated ? currentUser.id : null);
  const { newProjectForm, canCreate, creationStatus, creationSummary, updateNewProjectForm, syncNewProjectUserContext, resetNewProjectForm } = useNewProjectState(currentUser);
  const normalizedTeamUserSearch = teamUserSearch.trim().toLowerCase();
  const normalizedNewProjectMemberSearch = newProjectMemberSearch.trim().toLowerCase();
  const newProjectMemberSearchResults = useMemo(
    () => {
      if (normalizedNewProjectMemberSearch.length < 2) {
        return [];
      }
      return users
        .filter(
          (user) =>
            user.id !== currentUser.id &&
            !newProjectForm.memberIds.includes(user.id) &&
            (user.name.toLowerCase().includes(normalizedNewProjectMemberSearch) || user.email?.toLowerCase().includes(normalizedNewProjectMemberSearch))
        )
        .slice(0, 8);
    },
    [currentUser.id, newProjectForm.memberIds, normalizedNewProjectMemberSearch, users]
  );
  const canShowNewProjectInviteForm = Boolean(newProjectInviteDraft.email.trim()) && !users.some((user) => user.email?.toLowerCase() === normalizeEmail(newProjectInviteDraft.email));
  const userProjects = useMemo(
    () => (currentUser.isAdmin ? projects : projects.filter((project) => project.memberIds.includes(currentUser.id) || project.ownerIds.includes(currentUser.id) || project.ownerId === currentUser.id)),
    [currentUser.id, currentUser.isAdmin, projects]
  );
  const requestedProject = requestedProjectId ? userProjects.find((project) => project.id === requestedProjectId) : undefined;
  const hasRequestedProject = Boolean(requestedProjectId);
  const canAccessRequestedProject = hasRequestedProject ? Boolean(requestedProject) : true;
  const selectedProject = requestedProject ?? projects.find((project) => project.id === selectedProjectId) ?? userProjects[0] ?? projects[0] ?? reviewProjects[0];
  const activeReviewRef = useRef({
    projectId: selectedProject.id, view: activeView, userId: currentUser.id, isAdmin: currentUser.isAdmin, sessionGeneration
  });
  useLayoutEffect(() => {
    activeReviewRef.current = {
      projectId: selectedProject.id, view: activeView, userId: currentUser.id, isAdmin: currentUser.isAdmin, sessionGeneration
    };
  }, [selectedProject.id, activeView, currentUser.id, currentUser.isAdmin, sessionGeneration]);
  const teamUserSearchResults = useMemo(
    () => {
      if (normalizedTeamUserSearch.length < 2) {
        return [];
      }
      return users
        .filter(
          (user) =>
            !selectedProject.memberIds.includes(user.id) &&
            (user.name.toLowerCase().includes(normalizedTeamUserSearch) || user.email?.toLowerCase().includes(normalizedTeamUserSearch))
        )
        .slice(0, 8);
    },
    [normalizedTeamUserSearch, selectedProject.memberIds, users]
  );
  const isProjectView = isProjectScopedView(activeView);
  const hasProjectSeedData = selectedProject.id === "demo-review";
  const projectImportBatches = useMemo(() => imports.filter((batch) => batch.projectId === selectedProject.id), [imports, selectedProject.id]);
  const importedProjectStudies = useMemo(() => studies.filter((study) => study.projectId === selectedProject.id), [studies, selectedProject.id]);
  const projectDedupCandidates = useMemo(
    () => dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === selectedProject.id),
    [dedupCandidates, selectedProject.id]
  );
  const confirmedDuplicateStudyIds = useMemo(() => getConfirmedDuplicateStudyIds(projectDedupCandidates), [projectDedupCandidates]);
  const projectScreeningStudies = useMemo(
    () => (hasProjectSeedData ? screeningStudies : importedProjectStudies).filter((study) => !confirmedDuplicateStudyIds.has(study.id)),
    [hasProjectSeedData, importedProjectStudies, confirmedDuplicateStudyIds]
  );
  const projectReportQueue = useMemo(
    () => sortReportsByStudyOrder(
      hasProjectSeedData ? reportQueue : getWorkflowReportsForProject(selectedProject, projectScreeningStudies, reports),
      projectScreeningStudies
    ),
    [hasProjectSeedData, selectedProject, reports, projectScreeningStudies]
  );
  const activeFullTextReports = useMemo(
    () => getActiveFullTextReports(selectedProject, projectReportQueue, decisions, currentUser.id),
    [currentUser.id, decisions, projectReportQueue, selectedProject]
  );
  const projectExtractionStudyIds = useMemo(
    () => new Set(projectScreeningStudies.filter((study) => study.stage === "extraction").map((study) => study.id)),
    [projectScreeningStudies]
  );
  const projectExtractionReports = useMemo(
    () => projectReportQueue.filter((report) => projectExtractionStudyIds.has(report.studyId)),
    [projectExtractionStudyIds, projectReportQueue]
  );
  const projectExtractionReportKey = projectExtractionReports.map((report) => report.id).join("|");
  const activeExtractionTemplate =
    extractionTemplates.find((template) => template.projectId === selectedProject.id && template.isActive) ??
    extractionTemplates.find((template) => template.projectId === selectedProject.id);
  const activeExtractionReports = useMemo(
    () =>
      activeExtractionTemplate
        ? getActiveExtractionReports(selectedProject, projectExtractionReports, extractionResponses, activeExtractionTemplate.id, currentUser.id)
        : projectExtractionReports,
    [activeExtractionTemplate, currentUser.id, extractionResponses, projectExtractionReports, selectedProject]
  );
  const consensusQueue = useMemo(
    () => activeExtractionTemplate
      ? getExtractionConsensusQueue(selectedProject, projectExtractionReports, extractionResponses, extractionConsensus, activeExtractionTemplate.id)
      : [],
    [activeExtractionTemplate, selectedProject, projectExtractionReports, extractionResponses, extractionConsensus]
  );
  const pendingConsensusItems = useMemo(() => consensusQueue.filter((item) => item.status === "pending"), [consensusQueue]);
  const hasUnsavedExtractionChanges = activeView === "extraction" &&
    extractionFormBaseline.key === JSON.stringify([selectedProject.id, activeExtractionReportId, activeExtractionTemplate?.id, currentUser.id]) &&
    hasUnsavedExtractionAnswers(activeExtractionTemplate?.fields ?? [], extractionFormValues, extractionFormBaseline.values);
  // A checkout refresh must not replace a report while its answers are unsaved.
  const dirtyExtractionReport = hasUnsavedExtractionChanges
    ? projectExtractionReports.find((report) => report.id === activeExtractionReportId)
    : undefined;
  const activeExtractionReport =
    activeView === "extraction"
      ? dirtyExtractionReport ?? activeExtractionReports.find((report) => report.id === activeExtractionReportId) ?? activeExtractionReports[0]
      : activeView === "consensus"
        ? projectExtractionReports.find((report) => report.id === activeConsensusReportId) ?? pendingConsensusItems[0]?.report ?? projectExtractionReports[0]
        : projectExtractionReports.find((report) => report.id === activeExtractionReportId) ?? projectExtractionReports[0];
  const isActiveExtractionReportInActiveQueue = Boolean(
    activeExtractionTemplate && activeExtractionReport && activeExtractionReports.some((report) => report.id === activeExtractionReport.id)
  );
  const activeExtractionResponse = activeExtractionReport && activeExtractionTemplate
    ? extractionResponses.find(
        (response) =>
          response.projectId === selectedProject.id &&
          response.reportId === activeExtractionReport.id &&
          response.templateId === activeExtractionTemplate.id &&
          response.userId === currentUser.id
      )
    : undefined;
  const extractionDraftKey = JSON.stringify([selectedProject.id, activeExtractionReport?.id, activeExtractionTemplate?.id, currentUser.id]);
  const confirmDiscardExtractionAnswers = useExtractionDiscardConfirmation(hasUnsavedExtractionChanges, () => {
    setExtractionFormValues(extractionFormBaseline.values);
  });
  const activeExtractionConsensus = activeExtractionReport && activeExtractionTemplate
    ? extractionConsensus.find(
        (consensus) =>
          consensus.projectId === selectedProject.id &&
          consensus.reportId === activeExtractionReport.id &&
          consensus.templateId === activeExtractionTemplate.id
      )
    : undefined;
  const activeReport = activeFullTextReports.find((report) => report.id === activeReportId) ?? activeFullTextReports[0] ?? projectReportQueue[0] ?? reportQueue[0];
  const isActiveReportInActiveFullTextQueue = activeFullTextReports.some((report) => report.id === activeReport.id);
  const activeCounts = useMemo(
    () => getCountsForProject(selectedProject, projectScreeningStudies, projectReportQueue, decisions, extractionResponses, extractionTemplates, projectDedupCandidates),
    [decisions, extractionResponses, extractionTemplates, projectDedupCandidates, projectReportQueue, projectScreeningStudies, selectedProject]
  );
  const titleAbstractDecisionsByStudy = useMemo(
    () => groupByKey(decisions.filter((decision) => decision.projectId === selectedProject.id && decision.stage === "title_abstract" && decision.isCurrent), (decision) => decision.studyId),
    [decisions, selectedProject.id]
  );
  const titleAbstractEvaluations = useMemo(
    () =>
      new Map(
        projectScreeningStudies.map((study) => {
          const currentDecisions = titleAbstractDecisionsByStudy.get(study.id) ?? [];
          const evaluation = evaluateStage(
            "title_abstract",
            currentDecisions.map((decision) => decision.decisionValue),
            selectedProject.abstractRequiredVotes,
            selectedProject.maybePolicy
          );
          return [
            study.id,
            {
              state: study.titleAbstractStatus ?? evaluation.state,
              label: study.titleAbstractStatusLabel ?? evaluation.label
            }
          ];
        })
      ),
    [titleAbstractDecisionsByStudy, projectScreeningStudies, selectedProject.abstractRequiredVotes, selectedProject.maybePolicy]
  );
  const workflowConflicts = useMemo<WorkflowConflict[]>(
    () =>
      serverWorkflowConflicts
        .filter((conflict) => conflict.projectId === selectedProject.id)
        .map((conflict) => ({
          ...conflict,
          studyIndex:
            conflict.stage === "title_abstract" && conflict.studyId
              ? projectScreeningStudies.findIndex((study) => study.id === conflict.studyId)
              : undefined
        })),
    [projectScreeningStudies, selectedProject.id, serverWorkflowConflicts]
  );
  const titleAbstractConflictEvaluations = useMemo(() => {
    const evaluations = new Map(titleAbstractEvaluations);
    for (const conflict of workflowConflicts) {
      if (conflict.stage !== "title_abstract" || !conflict.studyId) {
        continue;
      }
      evaluations.set(conflict.studyId, {
        state: conflict.label === "Third vote needed" ? "needs_third_vote" : "conflict",
        label: conflict.label
      });
    }
    return evaluations;
  }, [titleAbstractEvaluations, workflowConflicts]);
  const screeningQueueScope = JSON.stringify([currentUser.id, selectedProject.id]);
  const screeningQueueTailStudyIds = useMemo(
    () => screeningQueueTailByReviewer[screeningQueueScope] ?? [],
    [screeningQueueTailByReviewer, screeningQueueScope]
  );
  const activeScreeningStudies = useMemo(
    () => getActiveTitleAbstractStudies(selectedProject, projectScreeningStudies, decisions, currentUser.id, screeningQueueTailStudyIds),
    [currentUser.id, decisions, projectScreeningStudies, selectedProject, screeningQueueTailStudyIds]
  );
  const projectIdSet = useMemo(() => new Set(projects.map((project) => project.id)), [projects]);
  const projectEvents = hasProjectSeedData
    ? events.filter((event) => !projectIdSet.has(event.entity) || event.entity === selectedProject.id)
    : getProjectAuditEvents(events, selectedProject.id, importedProjectStudies, reports.filter((report) => report.projectId === selectedProject.id), projectDedupCandidates);
  const latestProjectEvents = projectEvents.slice(0, 5);
  const auditPageCount = Math.max(1, Math.ceil(projectEvents.length / AUDIT_PAGE_SIZE));
  const currentAuditPage = Math.min(auditPage, auditPageCount);
  const pagedProjectEvents = projectEvents.slice((currentAuditPage - 1) * AUDIT_PAGE_SIZE, currentAuditPage * AUDIT_PAGE_SIZE);
  const projectUserStats = getProjectUserStats(selectedProject, users, imports, decisions, projectReportQueue, extractionResponses, projectDedupCandidates);
  const studyIndex = Math.max(activeScreeningStudies.findIndex((study) => study.id === selectedScreeningStudyId), 0);
  const currentStudy = activeScreeningStudies[studyIndex] ?? activeScreeningStudies[0] ?? projectScreeningStudies[0] ?? screeningStudies[0];
  const isCurrentStudyInActiveScreeningQueue = activeScreeningStudies.some((study) => study.id === currentStudy.id);
  const reviewQueueKey = `${selectedProject.id}:${activeView}`;
  const reviewQueueItemId = activeView === "screening"
    ? (isCurrentStudyInActiveScreeningQueue ? currentStudy.id : "")
    : activeView === "fullText"
      ? (isActiveReportInActiveFullTextQueue ? activeReport.id : "")
      : activeView === "extraction" || activeView === "consensus"
        ? activeExtractionReport?.id ?? ""
        : "";
  // Duplicate review owns its selection locally and handles its scroll below.
  useReviewQueueScroll(activeView === "dedup" ? "" : reviewQueueKey, reviewQueueItemId, savedQueueDecision);
  const currentUserDecision = useMemo(
    () =>
      decisions.find(
        (decision) =>
          decision.projectId === selectedProject.id &&
          decision.studyId === currentStudy.id &&
          decision.userId === currentUser.id &&
          decision.stage === "title_abstract" &&
          decision.isCurrent
      ),
    [currentStudy.id, currentUser.id, decisions, selectedProject.id]
  );

  const currentStageDecisions = useMemo(
    () =>
      decisions.filter(
        (decision) =>
          decision.projectId === selectedProject.id &&
          decision.studyId === currentStudy.id &&
          decision.stage === "title_abstract" &&
          decision.isCurrent
      ),
    [currentStudy.id, decisions, selectedProject.id]
  );

  const stageEvaluation = evaluateStage(
    "title_abstract",
    currentStageDecisions.map((decision) => decision.decisionValue),
    selectedProject.abstractRequiredVotes,
    selectedProject.maybePolicy
  );

  const reviewedScreeningItems = useMemo<ReviewedQueueItem[]>(() => {
    const studiesById = new Map(projectScreeningStudies.map((study) => [study.id, study]));
    const reviewedStudyIds = new Set<string>();

    // Decisions are appended when saved, including reviews saved in the same second.
    return decisions
      .filter(
        (decision) =>
          decision.projectId === selectedProject.id &&
          decision.userId === currentUser.id &&
          decision.stage === "title_abstract" &&
          decision.isCurrent
      )
      .reverse()
      .flatMap((decision) => {
        const study = studiesById.get(decision.studyId);
        if (!study || reviewedStudyIds.has(study.id)) return [];
        reviewedStudyIds.add(study.id);
        return [{
          id: study.id,
          title: study.title,
          subtitle: formatStudySubtitle(study),
          study,
          detail: study.titleAbstractStatusLabel ? `Queue state: ${study.titleAbstractStatusLabel}` : undefined,
          statusLabel: formatDecision(decision.decisionValue),
          statusTone: decisionTone(decision.decisionValue),
          completedAt: decision.createdAt
        }];
      });
  }, [currentUser.id, decisions, projectScreeningStudies, selectedProject.id]);

  const reviewedFullTextItems = useMemo<ReviewedQueueItem[]>(() => {
    const currentDecisionsByReportId = new Map(
      decisions
        .filter(
          (decision) =>
            decision.projectId === selectedProject.id &&
            decision.userId === currentUser.id &&
            decision.stage === "full_text" &&
            decision.reportId &&
            decision.isCurrent
        )
        .map((decision) => [decision.reportId ?? "", decision])
    );

    return projectReportQueue
      .filter((report) => currentDecisionsByReportId.has(report.id) || report.retrievalStatus === "not_retrieved")
      .map((report) => {
        const decision = currentDecisionsByReportId.get(report.id);
        const study = projectScreeningStudies.find((candidate) => candidate.id === report.studyId);
        return {
          id: report.id,
          title: report.title,
          subtitle: study ? formatStudySubtitle(study) : report.citation,
          study,
          filterValue: report.retrievalStatus === "not_retrieved" ? "not_retrieved" : decision?.decisionValue,
          detail: report.retrievalStatus === "not_retrieved"
            ? "Retrieval attempts ended without a full text. Return to resume retrieval."
            : report.fullTextStatusLabel ? `Queue state: ${report.fullTextStatusLabel}` : undefined,
          statusLabel: report.retrievalStatus === "not_retrieved" ? "Not retrieved" : decision ? formatDecision(decision.decisionValue) : "Reviewed",
          statusTone: report.retrievalStatus === "not_retrieved" ? "warning" : decision ? decisionTone(decision.decisionValue) : "neutral",
          completedAt: decision?.createdAt
        };
      });
  }, [currentUser.id, decisions, projectReportQueue, projectScreeningStudies, selectedProject.id]);

  const reviewedExtractionItems = useMemo<ReviewedQueueItem[]>(() => {
    if (!activeExtractionTemplate) {
      return [];
    }

    const submittedResponsesByReportId = new Map(
      extractionResponses
        .filter(
          (response) =>
            response.projectId === selectedProject.id &&
            response.userId === currentUser.id &&
            response.templateId === activeExtractionTemplate.id &&
            response.isSubmitted
        )
        .map((response) => [response.reportId, response])
    );
    const consensusStatusByReportId = new Map(consensusQueue.map((item) => [item.report.id, item.status]));

    return projectExtractionReports
      .filter((report) => submittedResponsesByReportId.has(report.id))
      .map((report) => {
        const response = submittedResponsesByReportId.get(report.id);
        const study = projectScreeningStudies.find((candidate) => candidate.id === report.studyId);
        const filledFieldCount = response ? countFilledExtractionFields(response.values) : 0;
        const consensusStatus = consensusStatusByReportId.get(report.id) ?? "collecting";
        return {
          id: report.id,
          title: report.title,
          subtitle: study ? formatStudySubtitle(study) : report.citation,
          study,
          filterValue: consensusStatus,
          detail: `Submitted · ${filledFieldCount}/${activeExtractionTemplate.fields.length} fields completed`,
          statusLabel: consensusStatus === "finalized" ? "Finalized" : consensusStatus === "pending" ? "Pending consensus" : "Awaiting extractions",
          statusTone: consensusStatus === "finalized" ? "success" : consensusStatus === "pending" ? "info" : "warning",
          completedAt: response?.submittedAt
        };
      });
  }, [activeExtractionTemplate, consensusQueue, currentUser.id, extractionResponses, projectExtractionReports, projectScreeningStudies, selectedProject.id]);

  const reportsExcludedTotal = sumObject(activeCounts.reportsExcludedWithReasons);
  const recordsIdentified =
    activeCounts.recordsIdentifiedDatabase + activeCounts.recordsIdentifiedRegisters + activeCounts.recordsIdentifiedOther;
  const exportConsistency = useMemo(() => getExportConsistency({
    project: selectedProject,
    counts: activeCounts,
    studies: projectScreeningStudies,
    reports: projectReportQueue,
    decisions
  }), [activeCounts, decisions, projectScreeningStudies, projectReportQueue, selectedProject]);
  const canCorrectExclusionReasons = Boolean(currentUser.isAdmin || selectedProject.ownerId === currentUser.id || selectedProject.ownerIds.includes(currentUser.id));
  const screeningProgress = useMemo(
    () => getScreeningCompletion(selectedProject, activeCounts, projectScreeningStudies, decisions).percent,
    [selectedProject, activeCounts, projectScreeningStudies, decisions]
  );
  const sequentialPhaseAccess = useMemo<PhaseAccessMap>(() => getSequentialPhaseAccess({
    project: selectedProject,
    studies: projectScreeningStudies,
    reports: projectReportQueue,
    decisions,
    dedupCandidates: projectDedupCandidates,
    recordsIdentified,
    studiesIncluded: activeCounts.studiesIncluded
  }), [
    activeCounts.studiesIncluded,
    decisions,
    projectDedupCandidates,
    projectReportQueue,
    projectScreeningStudies,
    recordsIdentified,
    selectedProject
  ]);
  const projectAttention = getProjectAttention({
    counts: activeCounts,
    consistency: exportConsistency,
    screeningConflictCount: workflowConflicts.filter((conflict) => conflict.stage === "title_abstract").length,
    fullTextConflictCount: workflowConflicts.filter((conflict) => conflict.stage === "full_text").length,
    pendingFullTextCount: projectReportQueue.filter((report) => {
      if (report.retrievalStatus !== "retrieved" && report.retrievalStatus !== "sought") return false;
      const status = report.fullTextStatus ?? evaluateStage("full_text", decisions.filter((decision) =>
        decision.projectId === selectedProject.id && decision.reportId === report.id && decision.stage === "full_text" && decision.isCurrent
      ).map((decision) => decision.decisionValue), report.fullTextRequiredVotes ?? selectedProject.fullTextRequiredVotes, selectedProject.maybePolicy).state;
      return status === "awaiting_votes" || status === "manual_review";
    }).length,
    pendingConsensusCount: activeExtractionTemplate?.isActive ? pendingConsensusItems.length : 0,
    phaseAccess: selectedProject.requireSequentialPhases ? sequentialPhaseAccess : undefined
  });
  const attentionExportFailedCount = projectAttention.find((item) => item.id === "exports")?.count ?? 0;
  const pendingReviewWorkCounts = useMemo(
    () => getPendingReviewWorkCounts(selectedProject, projectScreeningStudies, projectReportQueue, decisions, currentUser.id),
    [selectedProject, projectScreeningStudies, projectReportQueue, decisions, currentUser.id]
  );
  const navigationAttention = getNavigationAttention(projectAttention, pendingReviewWorkCounts);

  function canNavigateToProjectView(view: ViewKey) {
    if (!selectedProject.requireSequentialPhases || !reviewPhaseNavKeys.has(view)) {
      return true;
    }
    return sequentialPhaseAccess[getProjectPhaseAccessView(view)] ?? true;
  }

  function getPendingRouteLabel(view: ViewKey, projectId: string) {
    if (view === "dashboard") {
      return `Opening ${getViewLabel(homeView)}`;
    }

    if (isProjectScopedView(view)) {
      const project = projects.find((candidate) => candidate.id === projectId);
      return project ? `Opening ${project.title}` : "Opening review";
    }

    return `Opening ${getViewLabel(view)}`;
  }

  function clearPendingRoute() {
    setPendingRoutePath(null);
    setPendingRouteLabel("");
  }

  function blurActiveFormControl() {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }

  function setActiveView(view: ViewKey, options: { projectId?: string; replace?: boolean } = {}) {
    const nextView = view === "dashboard" ? homeView : view;
    const nextProjectId = options.projectId ?? selectedProjectId;
    const nextPath = normalizePathname(buildPathForState(nextView, nextProjectId));
    const currentPath = normalizePathname(pathname ?? window.location.pathname);

    if (nextPath === currentPath) {
      clearPendingRoute();
      return true;
    }

    if (!confirmDiscardExtractionAnswers()) return false;

    setPendingRoutePath(nextPath);
    setPendingRouteLabel(getPendingRouteLabel(nextView, nextProjectId));
    startTransition(() => {
      if (options.replace) {
        router.replace(nextPath);
        return;
      }

      router.push(nextPath);
    });
    return true;
  }

  function navigateToProjectView(view: ViewKey) {
    if (!canNavigateToProjectView(view)) {
      setActiveView("projectDashboard", { replace: true });
      setIsMobileNavOpen(false);
      return;
    }

    setActiveView(view);
    setIsMobileNavOpen(false);
  }

  function getSelectedProjectPhaseNavState(key: ViewKey, stage: ReviewProject["stage"]): PhaseNavState | null {
    if (key === "dedup") {
      if (projectDedupCandidates.some((candidate) => candidate.status === "pending")) {
        return "current";
      }
      const hasImportedRecords = recordsIdentified > 0 || selectedProject.recordsTotal > 0 || projectScreeningStudies.length > 0;
      return hasImportedRecords ? "done" : "pending";
    }
    return getPhaseNavState(key, stage);
  }

  function getSelectedProjectWorkflowStepState(step: "imports" | "screening" | "fullText" | "extraction", stage: ReviewProject["stage"]) {
    if (selectedProject.requireSequentialPhases && !canNavigateToProjectView(step)) {
      return "pending";
    }
    return getWorkflowStepState(step, stage);
  }

  async function loadAuthConfig() {
    const payload = await apiRequest<PublicAuthConfigPayload>("/api/auth/config");
    setAuthSettings(payload.authSettings);
    setMaintenanceEnabled(Boolean(payload.maintenanceEnabled));
    setCaptchaChallenge(payload.captcha);
    if (!payload.authSettings.registrationEnabled) {
      switchAuthMode("signIn");
    }
  }

  function applyPostAuthRedirect() {
    const target = sanitizeRedirectTarget(searchParams.get("redirect"));

    if (!target) {
      setActiveView("dashboard", { replace: true });
      return;
    }

    const redirectUrl = new URL(target, window.location.origin);
    const routeState = parseRouteState(redirectUrl.pathname, redirectUrl.search);
    if (!routeState.isKnownRoute || !routeState.projectId) {
      setActiveView("dashboard", { replace: true });
      return;
    }

    const nextPath = normalizePathname(redirectUrl.pathname);
    const nextUrl = `${nextPath}${redirectUrl.search}${redirectUrl.hash}`;

    setSelectedProjectId(routeState.projectId);
    setPendingRoutePath(nextPath);
    setPendingRouteLabel(getPendingRouteLabel(routeState.view, routeState.projectId));
    startTransition(() => {
      router.replace(nextUrl);
    });
  }

  useEffect(() => {
    if (websiteVisitRequestStarted.current) {
      return;
    }
    websiteVisitRequestStarted.current = true;

    const sessionKey = "prismatica-visit-recorded";
    const countedUntil = Date.now() + 30 * 60 * 1000;
    try {
      const previousCountedUntil = Number(window.sessionStorage.getItem(sessionKey) ?? 0);
      if (previousCountedUntil > Date.now()) {
        return;
      }
      window.sessionStorage.setItem(sessionKey, String(countedUntil));
    } catch {}

    fetch("/api/website-visits", { method: "POST", credentials: "same-origin" })
      .then((response) => {
        if (!response.ok) {
          throw new Error("Visit count request failed.");
        }
      })
      .catch(() => {
        try {
          window.sessionStorage.removeItem(sessionKey);
        } catch {}
      });
  }, []);

  useEffect(() => {
    if (!isAuthResolved || !isAuthenticated || !currentUser.isAdmin || activeView !== "adminReviews") {
      return;
    }

    let isMounted = true;
    setWebsiteVisitCountLoading(true);
    apiRequest<{ visits: number }>("/api/admin/website-visits")
      .then((payload) => {
        if (isMounted) {
          setWebsiteVisitCount(payload.visits);
        }
      })
      .catch(() => {
        if (isMounted) {
          setWebsiteVisitCount(null);
        }
      })
      .finally(() => {
        if (isMounted) {
          setWebsiteVisitCountLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [activeView, currentUser.isAdmin, isAuthResolved, isAuthenticated]);

  function requestWorkspace(detail: string) {
    setIsAuthResolved(false);
    setWorkspaceLoadFailed(false);
    setWorkspaceProgress({ label: "Loading your workspace", detail });
    setWorkspaceAttempt((attempt) => attempt + 1);
  }

  function startAuthenticatedSession(payload: AuthSessionPayload) {
    if (!payload?.currentUser?.id || typeof payload.currentUser.email !== "string") {
      throw new Error("The server returned an incomplete sign-in response. Please try again.");
    }
    const { currentUser } = payload;
    switchAuthMode("signIn");
    setAuthNotice("");
    setLoginEmail(currentUser.email);
    clearLoginPassword();
    resetRegisterForm();
    resetNewProjectForm(currentUser);
    setTemporaryPasswordNotices([]);
    setSessionGeneration(previous => previous + 1);
    commentVersions.current.clear();
    setWorkspace({ ...initialWorkspace, currentUserId: currentUser.id, users: [currentUser] });
    setIsAuthenticated(true);
    // Keep navigation and review actions paused until the separate workspace request succeeds.
    requestWorkspace("Waiting for your reviews and permissions from the server.");
  }

  useEffect(() => {
    let isMounted = true;

    async function loadServerSession() {
      try {
        const payload = await apiRequest<AppStatePayload>("/api/app-state", undefined, (progress) => { if (isMounted) setWorkspaceProgress(progress); });
        if (!isMounted) {
          return;
        }
        applyAppState(payload);
        setLoginEmail(payload.currentUser.email);
        setIsAuthenticated(true);
      } catch (error) {
        if (!isMounted) return;
        // Maintenance blocks workspace requests but still permits admin sign-in.
        const showSignIn = error instanceof ApiRequestError &&
          (error.status === 401 || (error.maintenance && window.location.pathname === "/sign-in"));
        if (!showSignIn) {
          setWorkspaceLoadFailed(true);
          return;
        }
        setWorkspaceProgress({ label: "Preparing sign-in", detail: "Loading sign-in options." });
        await loadAuthConfig().catch(() => undefined);
        if (!isMounted) return;
        setIsAuthenticated(false);
      }
      setIsAuthResolved(true);
    }

    loadServerSession();
    return () => {
      isMounted = false;
    };
  }, [workspaceAttempt]);

  useEffect(() => {
    if (!isAuthenticated) {
      clearPendingRoute();
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthResolved) {
      return;
    }

    const currentPath = normalizePathname(pathname ?? "/dashboard");
    const currentSearch = routeSearch ? `?${routeSearch}` : "";
    const currentWithSearch = `${currentPath}${currentSearch}`;

    if (!isAuthenticated) {
      if (currentPath === "/sign-in") {
        return;
      }

      const nextUrl = requestedProjectId
        ? `/sign-in?redirect=${encodeURIComponent(currentWithSearch)}`
        : "/sign-in";
      router.replace(nextUrl);
      return;
    }

    if (currentPath === "/sign-in") {
      applyPostAuthRedirect();
    } else if (currentUser.isAdmin && (currentPath === "/" || currentPath === "/dashboard")) {
      setActiveView("adminReviews", { replace: true });
    }
  }, [isAuthResolved, isAuthenticated, currentUser.isAdmin, pathname, requestedProjectId, routeSearch]);

  useEffect(() => {
    if (!pendingRoutePath) {
      return;
    }

    const currentPath = normalizePathname(pathname ?? window.location.pathname);
    if (currentPath === pendingRoutePath) {
      setPendingRoutePath(null);
      setPendingRouteLabel("");
    }
  }, [pathname, pendingRoutePath]);

  useEffect(() => {
    if (!isAuthenticated || !isAuthResolved) {
      return;
    }

    // Wait for navigation away before checking access to the old project URL.
    if (pendingRoutePath && pendingRoutePath !== normalizePathname(pathname ?? window.location.pathname)) {
      return;
    }

    const routeProjectId = requestedProjectId;
    if (routeProjectId) {
      const canAccessRouteProject = userProjects.some((project) => project.id === routeProjectId);
      if (!canAccessRouteProject) {
        const notFoundUrl = `/__not-found?missingProjectId=${encodeURIComponent(routeProjectId)}`;
        if (normalizePathname(window.location.pathname) !== "/__not-found") {
          window.location.replace(notFoundUrl);
        }
        return;
      }

      if (selectedProjectId !== routeProjectId) {
        setSelectedProjectId(routeProjectId);
      }
      return;
    }

    if (userProjects.length === 0) {
      return;
    }

    const canAccessSelected = userProjects.some((project) => project.id === selectedProjectId);
    if (!canAccessSelected) {
      setSelectedProjectId(userProjects[0].id);
    }
  }, [isAuthenticated, isAuthResolved, pathname, pendingRoutePath, requestedProjectId, selectedProjectId, userProjects]);

  useEffect(() => {
    if (!isAuthenticated || !isAuthResolved || !selectedProject.requireSequentialPhases || !reviewPhaseNavKeys.has(activeView)) {
      return;
    }

    if (!canNavigateToProjectView(activeView)) {
      setActiveView("projectDashboard", { replace: true });
      setIsMobileNavOpen(false);
    }
  }, [activeView, isAuthenticated, isAuthResolved, selectedProject.requireSequentialPhases, sequentialPhaseAccess]);

  useEffect(() => {
    setSelectedScreeningStudyId(activeScreeningStudies[studyIndex]?.id ?? "");
  }, [activeScreeningStudies, studyIndex]);

  useEffect(() => {
    setScreeningMessage("");
  }, [currentStudy.id]);

  let checkoutTarget: ReviewCheckoutTarget | null = null;
  if (isAuthenticated && isAuthResolved) {
    if (activeView === "screening" && isCurrentStudyInActiveScreeningQueue) {
      checkoutTarget = { projectId: selectedProject.id, studyId: currentStudy.id, stage: "title_abstract" };
    } else if (activeView === "fullText" && isActiveReportInActiveFullTextQueue) {
      checkoutTarget = { projectId: selectedProject.id, studyId: activeReport.studyId, reportId: activeReport.id, stage: "full_text" };
    } else if (activeView === "extraction" && isActiveExtractionReportInActiveQueue && activeExtractionTemplate && activeExtractionReport) {
      checkoutTarget = {
        projectId: selectedProject.id, studyId: activeExtractionReport.studyId,
        reportId: activeExtractionReport.id, templateId: activeExtractionTemplate.id, stage: "extraction"
      };
    }
  }
  const checkoutIssueKey = checkoutTarget ? `${checkoutTarget.projectId}:${checkoutTarget.reportId ?? checkoutTarget.studyId}` : "";
  useReviewCheckout({
    userId: isAuthenticated && isAuthResolved ? currentUser.id : null,
    target: checkoutTarget,
    checkoutWindowMinutes: checkoutTarget?.stage === "extraction"
      ? reviewSettings.extractionCheckoutWindowMinutes
      : reviewSettings.screeningCheckoutWindowMinutes,
    acquire: acquireReviewCheckout,
    onStart: () => {
      if (checkoutTarget?.stage === "title_abstract") setScreeningCheckoutIssue(null);
      else if (checkoutTarget?.stage === "full_text") setFullTextCheckoutIssue(null);
    },
    onAcquired: (payload) => {
      if (applyAppState(payload) === false) return;
      if (checkoutTarget?.stage === "title_abstract") {
        setScreeningMessage(payload.message ?? "");
        setScreeningCheckoutIssue({ key: checkoutIssueKey, error: payload.message ?? "" });
      } else if (checkoutTarget?.stage === "full_text") {
        setFullTextCheckoutIssue({ key: checkoutIssueKey, error: payload.message ?? "" });
      }
    },
    onError: (error) => {
      if (checkoutTarget?.stage === "title_abstract") {
        setScreeningMessage(getErrorMessage(error));
        setScreeningCheckoutIssue({ key: checkoutIssueKey, error: getErrorMessage(error) });
      } else if (checkoutTarget?.stage === "full_text") {
        setFullTextCheckoutIssue({ key: checkoutIssueKey, error: getErrorMessage(error) });
      }
      // Extraction refresh failures must not interrupt an in-progress form.
    }
  });

  useEffect(() => {
    function handleKeydown(event: KeyboardEvent) {
      if (activeView !== "screening") {
        return;
      }

      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, button, a, [role=menu], [contenteditable=true]")) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "i") {
        event.preventDefault();
        addScreeningDecision("include");
      }
      if (key === "e") {
        event.preventDefault();
        addScreeningDecision("exclude");
      }
      if (key === "m") {
        event.preventDefault();
        addScreeningDecision("maybe");
      }
      if (key === "u") {
        event.preventDefault();
        undoLastDecision();
      }
      if (key === "j" || key === "arrowright") {
        event.preventDefault();
        setStudyIndex((index) => Math.min(index + 1, Math.max(activeScreeningStudies.length - 1, 0)));
      }
      if (key === "k" || key === "arrowleft") {
        event.preventDefault();
        setStudyIndex((index) => Math.max(index - 1, 0));
      }
    }

    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  }, [activeScreeningStudies, activeView, currentStudy.id, currentUserDecision, decisions, selectedProject.id]);

  useLayoutEffect(() => {
    setAccountForm((previous) => ({
      ...previous,
      name: currentUser.name,
      organization: currentUser.organization,
      title: currentUser.title,
      currentPassword: "",
      newPassword: ""
    }));
  }, [currentUser.id, currentUser.name, currentUser.organization, currentUser.title]);

  useLayoutEffect(() => {
    setAccountForm((previous) => ({
      ...previous,
      websitePalette: currentUser.websitePalette ?? "teal",
      websiteTheme: currentUser.websiteTheme ?? "system",
      websiteWidth: currentUser.websiteWidth ?? "full"
    }));
  }, [currentUser.id, currentUser.websitePalette, currentUser.websiteTheme, currentUser.websiteWidth]);

  useLayoutEffect(() => {
    setAccountMessage("");
  }, [currentUser.id]);

  useEffect(() => {
    setReviewSettingsForm({
      screeningCheckoutWindowMinutes: reviewSettings.screeningCheckoutWindowMinutes,
      extractionCheckoutWindowMinutes: reviewSettings.extractionCheckoutWindowMinutes,
      auditHistoryLimit: reviewSettings.auditHistoryLimit,
      pdfUploadMaxSizeMb: reviewSettings.pdfUploadMaxSizeMb
    });
  }, [
    reviewSettings.extractionCheckoutWindowMinutes,
    reviewSettings.pdfUploadMaxSizeMb,
    reviewSettings.auditHistoryLimit,
    reviewSettings.screeningCheckoutWindowMinutes
  ]);

  useLayoutEffect(() => {
    if (!isAuthResolved) return;

    const palette = !isAuthenticated ? "teal" : activeView === "profile"
      ? accountForm.websitePalette
      : currentUser.websitePalette ?? "teal";
    document.documentElement.setAttribute("data-palette", palette);
  }, [activeView, isAuthResolved, isAuthenticated, accountForm.websitePalette, currentUser.websitePalette]);

  useLayoutEffect(() => {
    if (!isAuthResolved) return;

    const theme = !isAuthenticated ? "system" : activeView === "profile"
      ? accountForm.websiteTheme
      : currentUser.websiteTheme ?? "system";
    const root = document.documentElement;
    if (theme === "system") {
      root.removeAttribute("data-theme");
      return;
    }
    root.setAttribute("data-theme", theme);
  }, [activeView, isAuthResolved, isAuthenticated, accountForm.websiteTheme, currentUser.websiteTheme]);

  useEffect(() => {
    if (!isAuthResolved) return;

    const palette = isAuthenticated ? currentUser.websitePalette ?? "teal" : "";
    const theme = isAuthenticated ? currentUser.websiteTheme ?? "system" : "";
    const maxAge = isAuthenticated ? 31536000 : 0;
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    const options = `Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
    document.cookie = `prismatica_palette=${palette}; ${options}`;
    document.cookie = `prismatica_theme=${theme}; ${options}`;
  }, [isAuthResolved, isAuthenticated, currentUser.websitePalette, currentUser.websiteTheme]);

  useLayoutEffect(() => {
    if (!isAuthResolved) return;

    const width = !isAuthenticated ? "full" : activeView === "profile"
      ? accountForm.websiteWidth
      : currentUser.websiteWidth ?? "full";
    document.documentElement.setAttribute("data-width", width);
  }, [activeView, isAuthResolved, isAuthenticated, accountForm.websiteWidth, currentUser.websiteWidth]);

  useEffect(() => {
    const hasProjectChanged = previousSettingsProjectIdRef.current !== selectedProject.id;
    setProjectSettingsForm({
      title: selectedProject.title,
      organization: selectedProject.organization,
      protocolId: selectedProject.protocolId,
      description: selectedProject.description,
      searchStrategies: selectedProject.searchStrategies,
      dueDate: selectedProject.dueDate,
      blindMode: selectedProject.blindMode,
      abstractRequiredVotes: selectedProject.abstractRequiredVotes,
      fullTextRequiredVotes: selectedProject.fullTextRequiredVotes,
      extractionRequiredVotes: selectedProject.extractionRequiredVotes,
      exclusionReasonsText: selectedProject.exclusionReasons.join("\n"),
      maybePolicy: selectedProject.maybePolicy,
      requireSequentialPhases: selectedProject.requireSequentialPhases
    });
    if (hasProjectChanged) {
      setProjectSettingsMessage("");
      setTeamFeedback(null);
      previousSettingsProjectIdRef.current = selectedProject.id;
    }
  }, [
    selectedProject.abstractRequiredVotes,
    selectedProject.blindMode,
    selectedProject.description,
    selectedProject.dueDate,
    selectedProject.extractionRequiredVotes,
    selectedProject.exclusionReasons,
    selectedProject.fullTextRequiredVotes,
    selectedProject.id,
    selectedProject.maybePolicy,
    selectedProject.organization,
    selectedProject.protocolId,
    selectedProject.requireSequentialPhases,
    selectedProject.searchStrategies,
    selectedProject.title
  ]);

  useEffect(() => {
    setExtractionTemplateForm({ title: "Data Template", fields: [createBlankExtractionField()] });
    setIsEditingExtractionTemplate(false);
    setExtractionFormValues({});
    setConsensusFormValues({});
    setExtractionMessage("");
    setConsensusMessage("");
    setExportMessage("");
    setAuditPage(1);
  }, [selectedProject.id]);

  useEffect(() => {
    if (!activeExtractionTemplate || isEditingExtractionTemplate) {
      return;
    }

    setExtractionTemplateForm(createExtractionTemplateFormFromTemplate(activeExtractionTemplate));
  }, [activeExtractionTemplate?.id, activeExtractionTemplate?.updatedAt, isEditingExtractionTemplate]);

  useEffect(() => {
    if (auditPage > auditPageCount) {
      setAuditPage(auditPageCount);
    }
  }, [auditPage, auditPageCount]);

  useEffect(() => {
    if (activeFullTextReports.length === 0) {
      if (projectReportQueue.length === 0 && activeReportId) {
        setActiveReportId("");
      }
      return;
    }
    if (!activeFullTextReports.some((report) => report.id === activeReportId)) {
      setActiveReportId(activeFullTextReports[0].id);
    }
  }, [activeFullTextReports, activeReportId, projectReportQueue.length]);

  useEffect(() => {
    if (activeView === "extraction") {
      if (hasUnsavedExtractionChanges) return;
      if (activeExtractionReports.length === 0) {
        if (projectExtractionReports.length === 0 && activeExtractionReportId) {
          setActiveExtractionReportId("");
        }
        return;
      }
      if (!activeExtractionReports.some((report) => report.id === activeExtractionReportId)) {
        setActiveExtractionReportId(activeExtractionReports[0].id);
      }
      return;
    }

    if (projectExtractionReports.length === 0) {
      setActiveExtractionReportId("");
      return;
    }
    if (!projectExtractionReports.some((report) => report.id === activeExtractionReportId)) {
      setActiveExtractionReportId(projectExtractionReports[0].id);
    }
  }, [activeExtractionReportId, activeExtractionReports, activeView, hasUnsavedExtractionChanges, projectExtractionReportKey, projectExtractionReports]);

  useEffect(() => {
    if (activeView !== "extraction" || hasUnsavedExtractionChanges) return;
    const values = activeExtractionResponse?.values ?? {};
    setExtractionFormValues(values);
    setExtractionFormBaseline({ key: extractionDraftKey, values });
    setExtractionMessage("");
  }, [activeView, extractionDraftKey, activeExtractionResponse?.id, hasUnsavedExtractionChanges]);

  useEffect(() => {
    setConsensusFormValues(activeExtractionConsensus?.resolvedValues ?? {});
    setConsensusMessage("");
  }, [activeExtractionConsensus?.id, activeExtractionReport?.id, activeExtractionTemplate?.id]);

  useEffect(() => {
    if (activeView !== "consensus" || projectExtractionReports.some((report) => report.id === activeConsensusReportId)) return;
    setActiveConsensusReportId(pendingConsensusItems[0]?.report.id ?? projectExtractionReports[0]?.id ?? "");
  }, [activeView, activeConsensusReportId, pendingConsensusItems, projectExtractionReports]);

  useEffect(() => {
    setReasonCorrectionMessage("");
  }, [selectedProject.id]);

  useEffect(() => {
    const decision = decisions.find(
      (candidate) =>
        candidate.projectId === selectedProject.id &&
        candidate.reportId === activeReportId &&
        candidate.userId === currentUser.id &&
        candidate.stage === "full_text" &&
        candidate.isCurrent
    );
    const configuredReason = selectedProject.exclusionReasons[0] ?? "";
    setFullTextReason(decision?.exclusionReasonId ?? configuredReason);
  }, [activeReportId, currentUser.id, decisions, selectedProject.id]);

  useEffect(() => {
    const batch = imports.find((candidate) => candidate.id === selectedImportId && candidate.projectId === selectedProject.id);
    if (!batch) {
      if (isImportEditorOpen) {
        setIsImportEditorOpen(false);
      }
      setImportDetailForm(emptyImportDetailForm);
      setStudyEditId("");
      setStudyEditForm(emptyStudyEditForm);
      return;
    }

    setImportDetailForm({
      sourceName: batch.sourceName,
      filename: batch.filename
    });
  }, [imports, isImportEditorOpen, selectedImportId, selectedProject.id]);

  useEffect(() => {
    if (!fullTextMessage || pendingFullTextAction !== null) {
      return;
    }

    const isErrorMessage = /error|failed|invalid|cannot|unable|missing|required|not found|forbidden|unauthorized|denied/i.test(fullTextMessage);
    if (isErrorMessage) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setFullTextMessage("");
    }, 2200);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [fullTextMessage, pendingFullTextAction]);

  if (!routeState.isKnownRoute) {
    return null;
  }

  if (!isAuthResolved || (isAuthenticated && normalizePathname(pathname ?? "") === "/sign-in")) {
    return (
      <main className="loginShell" aria-busy={!workspaceLoadFailed} aria-live="polite">
        <section className="loginPanel authLoadingPanel">
          <div className="brandBlock loginBrand">
            <div className="brandMark brandMarkImage">
              <img src="/icon.svg" alt={BRAND_LOGO_ALT} width={30} height={30} />
            </div>
            <div>
              <strong>{BRAND_NAME}</strong>
              <span>{BRAND_TAGLINE}</span>
            </div>
          </div>
          {workspaceLoadFailed ? (
            <div className="loginForm">
              <h1>We couldn’t load your workspace</h1>
              <p className="subtle">Check your connection or try again in a moment.</p>
              <button type="button" className="primaryButton" onClick={() => requestWorkspace("Retrying the connection.")}>Retry</button>
            </div>
          ) : (
            <div className="authLoadingBody">
              <span className="authLoadingSpinner" aria-hidden="true" />
              <LoadProgress {...(isAuthResolved ? { label: pendingRouteLabel || "Opening your workspace" } : workspaceProgress)} showTrack={false} />
            </div>
          )}
        </section>
      </main>
    );
  }

  function applyAppState(payload: AppStatePayload | AppMutationPayload) {
    // The same account can sign in again before an old request finishes.
    if (activeReviewRef.current.sessionGeneration !== sessionGeneration) return false;
    if (!isWorkspacePayload(payload)) throw new Error("The server returned an incomplete workspace. Please try again.");
    if ("projectScopeId" in payload) {
      // The response belongs to the project selected when the request started.
      // Refresh its cache even if the user moved on, without switching the UI back.
      const projectId = selectedProject.id;
      validateProjectResponse(payload, projectId);
      const active = activeReviewRef.current;
      if (active.userId !== payload.currentUser.id || active.isAdmin !== payload.currentUser.isAdmin) return false;
      setWorkspace(previous => mergeProjectWorkspace(previous, payload, projectId));
      return active.projectId === projectId && active.view === activeView;
    }
    setAuthSettings(payload.authSettings ?? defaultAuthSettings);

    const nextReviewSettings = payload.reviewSettings ?? defaultReviewSettings;
    setReviewSettings(nextReviewSettings);
    setReviewSettingsForm({
      screeningCheckoutWindowMinutes: nextReviewSettings.screeningCheckoutWindowMinutes,
      extractionCheckoutWindowMinutes: nextReviewSettings.extractionCheckoutWindowMinutes,
      auditHistoryLimit: nextReviewSettings.auditHistoryLimit,
      pdfUploadMaxSizeMb: nextReviewSettings.pdfUploadMaxSizeMb
    });
    setWorkspace(workspaceData(payload));
    syncNewProjectUserContext(payload.currentUser);
    setSelectedProjectId((previousProjectId) => {
      const visibleProjectIds = new Set(payload.projects.map((project) => project.id));
      if (requestedProjectId && visibleProjectIds.has(requestedProjectId)) {
        return requestedProjectId;
      }
      if ("selectedProjectId" in payload && payload.selectedProjectId && visibleProjectIds.has(payload.selectedProjectId)) {
        return payload.selectedProjectId;
      }
      if (visibleProjectIds.has(previousProjectId)) {
        return previousProjectId;
      }
      return payload.projects[0]?.id ?? reviewProjects[0].id;
    });
    return true;
  }

  async function handleLogin(event?: FormSubmitEvent) {
    event?.preventDefault();

    if (pendingAuthAction) {
      return;
    }

    if (!loginEmail.trim()) {
      setLoginError("Enter an email address to continue.");
      return;
    }

    if (!loginPassword.trim()) {
      setLoginError("Enter a password to continue.");
      return;
    }

    setLoginError("");
    setPendingAuthAction("login");
    try {
      const payload = await apiRequest<AuthSessionPayload>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          email: loginEmail,
          password: loginPassword
        })
      });
      blurActiveFormControl();
      startAuthenticatedSession(payload);
    } catch (error) {
      setLoginError(getErrorMessage(error));
    } finally {
      setPendingAuthAction(null);
    }
  }

  async function handleRegistration(event: FormSubmitEvent) {
    event.preventDefault();
    if (pendingAuthAction) {
      return;
    }

    if (!authSettings.registrationEnabled) {
      setLoginError("Public registration is disabled. Ask an administrator for an account.");
      switchAuthMode("signIn");
      return;
    }

    const email = registerForm.email.trim().toLowerCase();
    const name = registerForm.name.trim();
    const organization = registerForm.organization.trim();

    if (!name || !email || !organization || !registerForm.password.trim()) {
      setLoginError("Complete name, email, organization, and password to register.");
      return;
    }

    if (!registerForm.captchaAnswer.trim() || !captchaChallenge?.token) {
      setLoginError("Complete the captcha challenge to register.");
      return;
    }

    setLoginError("");
    setPendingAuthAction("register");
    try {
      const payload = await apiRequest<AuthSessionPayload | { verificationRequired: true; message: string }>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          name,
          email,
          organization,
          title: registerForm.title,
          password: registerForm.password,
          captchaToken: captchaChallenge.token,
          captchaAnswer: registerForm.captchaAnswer
        })
      });
      blurActiveFormControl();
      if ("verificationRequired" in payload) {
        switchAuthMode("signIn");
        setLoginEmail(email);
        clearLoginPassword();
        resetRegisterForm();
        setAuthNotice(payload.message);
        return;
      }
      startAuthenticatedSession(payload);
    } catch (error) {
      setLoginError(getErrorMessage(error));
      loadAuthConfig().catch(() => undefined);
      clearRegisterCaptcha();
      if (getErrorMessage(error).includes("already has an account")) {
        switchAuthMode("signIn");
        setLoginEmail(email);
      }
    } finally {
      setPendingAuthAction(null);
    }
  }

  async function handleLogout() {
    if (pendingAuthAction || !confirmDiscardExtractionAnswers()) return;

    setPendingAuthAction("logout");
    try {
      await apiRequest<{ ok: boolean }>("/api/auth/logout", { method: "POST" }).catch(() => undefined);
      setIsAuthenticated(false);
      setSessionGeneration(previous => previous + 1);
      commentVersions.current.clear();
      setWorkspace(initialWorkspace);
      clearLoginPassword();
    } finally {
      setPendingAuthAction(null);
    }
  }

  function setStudyIndex(index: number | ((previous: number) => number)) {
    setSelectedScreeningStudyId((previousId) => {
      const previousIndex = Math.max(activeScreeningStudies.findIndex((study) => study.id === previousId), 0);
      const nextIndex = typeof index === "function" ? index(previousIndex) : index;
      return activeScreeningStudies[nextIndex]?.id ?? activeScreeningStudies[0]?.id ?? "";
    });
  }

  function postponeScreeningStudy() {
    const status = titleAbstractConflictEvaluations.get(currentStudy.id)?.state;
    if (pendingScreeningDecision || isUndoingScreeningDecision || !isCurrentStudyInActiveScreeningQueue ||
      activeScreeningStudies.length < 2 || status === "conflict" || status === "needs_third_vote") return;

    setScreeningQueueTailByReviewer((previous) => ({
      ...previous,
      [screeningQueueScope]: [...(previous[screeningQueueScope] ?? []).filter((id) => id !== currentStudy.id), currentStudy.id]
    }));
    setSelectedScreeningStudyId(getNextReviewQueueItemId(activeScreeningStudies, currentStudy.id) ?? "");
  }

  function openProject(projectId: string, view: ViewKey = "projectDashboard") {
    const nextView = projectId === selectedProject.id && !canNavigateToProjectView(view) ? "projectDashboard" : view;
    if (!setActiveView(nextView, { projectId })) return;
    setSelectedProjectId(projectId);
    setIsMobileNavOpen(false);
    setSelectedScreeningStudyId("");
    setActiveReportId("");
    setFullTextMessage("");
    setScreeningMessage("");
  }

  function openConflict(conflict: WorkflowConflict) {
    setIsMobileNavOpen(false);
    setFullTextMessage("");
    setScreeningMessage("");
    if (conflict.stage === "full_text" && conflict.reportId) {
      setActiveReportId(conflict.reportId);
      navigateToProjectView("fullText");
      return;
    }
    const activeConflictIndex = conflict.studyId
      ? activeScreeningStudies.findIndex((study) => study.id === conflict.studyId)
      : -1;
    setStudyIndex(Math.max(activeConflictIndex >= 0 ? activeConflictIndex : conflict.studyIndex ?? 0, 0));
    navigateToProjectView("screening");
  }

  function updateProjectSettingsForm<Key extends keyof ProjectSettingsFormState>(key: Key, value: ProjectSettingsFormState[Key]) {
    setProjectSettingsMessage("");
    setProjectSettingsForm((previous) => ({
      ...previous,
      [key]: value
    }));
  }

  function setTeamFeedback(feedback: FeedbackMessage | null) {
    setTeamFeedbackState(feedback ? { ...feedback, projectId: selectedProject.id } : null);
  }

  function setImportDetailFeedback(feedback: FeedbackMessage | null, importId = selectedImportId) {
    setImportDetailFeedbackState(feedback ? { ...feedback, projectId: selectedProject.id, importId } : null);
  }

  async function updateProjectMembers(projectId: string, memberIds: string[], ownerIds: string[], eventLabel: string) {
    setTeamFeedback({ status: "pending", message: "Updating project team..." });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${projectId}/members`, {
        method: "PATCH",
        body: JSON.stringify({ memberIds, ownerIds, eventLabel })
      });
      applyAppState(payload);
      return true;
    } catch (error) {
      setTeamFeedback({ status: "error", message: getErrorMessage(error) });
      return false;
    }
  }

  async function addExistingUserToProject(userId: string) {
    const user = users.find((candidate) => candidate.id === userId);
    if (!user) {
      setTeamFeedback({ status: "error", message: "That user was not found." });
      return;
    }

    if (selectedProject.memberIds.includes(user.id)) {
      setTeamFeedback({ status: "warning", message: `${user.name} is already in this review.` });
      return;
    }

    setTeamAddPendingUserId(userId);
    try {
      const didUpdate = await updateProjectMembers(
        selectedProject.id,
        [...selectedProject.memberIds, user.id],
        selectedProject.ownerIds,
        `Added ${user.name} to project team`
      );
      if (didUpdate) {
        setTeamUserSearch("");
        setTeamFeedback({ status: "success", message: `${user.name} added to ${selectedProject.title}.` });
      }
    } finally {
      setTeamAddPendingUserId((previous) => (previous === userId ? null : previous));
    }
  }

  async function inviteUserToProject(event: FormSubmitEvent) {
    event.preventDefault();
    const email = inviteForm.email.trim().toLowerCase();
    const name = inviteForm.name.trim();

    if (!name || !email) {
      setTeamFeedback({ status: "warning", message: "Enter a name and email address." });
      return;
    }

    const invitedUser = users.find((user) => user.email?.toLowerCase() === email);
    if (invitedUser && selectedProject.memberIds.includes(invitedUser.id)) {
      setTeamFeedback({ status: "warning", message: `${invitedUser.name} is already in this review.` });
      return;
    }

    setIsInvitingProjectUser(true);
    setTeamFeedback({ status: "pending", message: `Inviting ${name}...` });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/invite`, {
        method: "POST",
        body: JSON.stringify({
          name,
          email,
          title: inviteForm.title
        })
      });
      applyAppState(payload);
      showTemporaryPassword(payload, { name, email });
      setInviteForm({ name: "", email: "", title: "Reviewer" });
      setTeamFeedback({ status: "success", message: payload.temporaryPassword ? `${name} invited to ${selectedProject.title}.` : payload.message ?? `${name} invited to ${selectedProject.title}.` });
    } catch (error) {
      setTeamFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setIsInvitingProjectUser(false);
    }
  }

  async function removeUserFromProject(userId: string) {
    const user = users.find((candidate) => candidate.id === userId);
    if (!user) {
      return;
    }

    if (!selectedProject.ownerIds.includes(currentUser.id) && selectedProject.ownerId !== currentUser.id) {
      setTeamFeedback({ status: "error", message: "Only project owners can remove members." });
      return;
    }

    if (selectedProject.ownerIds.includes(userId) && selectedProject.ownerIds.length === 1) {
      setTeamFeedback({ status: "warning", message: "The last project owner cannot be removed." });
      return;
    }

    if (!window.confirm(`Remove ${user.name} from ${selectedProject.title}?`)) {
      return;
    }

    try {
      setTeamRemovePendingUserId(userId);
      setTeamFeedback({ status: "pending", message: `Removing ${user.name}...` });
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/members/${userId}`, {
        method: "DELETE"
      });
      applyAppState(payload);
      setTeamFeedback({ status: "success", message: `${user.name} removed from ${selectedProject.title}.` });
    } catch (error) {
      setTeamFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setTeamRemovePendingUserId((previous) => (previous === userId ? null : previous));
    }
  }

  async function adminDeleteProject(project: ReviewProject) {
    if (!window.confirm(`Delete review "${project.title}"? This will remove its imports, studies, reports, decisions, and audit history.`)) {
      return;
    }

    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${project.id}`, {
        method: "DELETE"
      });
      applyAppState(payload);
      setDashboardMessage(payload.message ?? `Deleted review ${project.title}.`);
    } catch (error) {
      setDashboardMessage(getErrorMessage(error));
    }
  }

  async function deleteCurrentProjectFromSettings() {
    if (!window.confirm(`Delete review "${selectedProject.title}"? This action cannot be undone.`)) {
      return;
    }

    setDeleteProjectMessage("");
    try {
      setIsDeletingProject(true);
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}`, {
        method: "DELETE"
      });
      applyAppState(payload);
      setActiveView("dashboard", { replace: true });
      setDashboardMessage(payload.message ?? `Deleted review ${selectedProject.title}.`);
    } catch (error) {
      setDeleteProjectMessage(getErrorMessage(error));
    } finally {
      setIsDeletingProject(false);
    }
  }

  async function toggleProjectOwner(userId: string) {
    const user = users.find((candidate) => candidate.id === userId);
    if (!user) {
      return;
    }

    if (!selectedProject.ownerIds.includes(currentUser.id) && selectedProject.ownerId !== currentUser.id) {
      setTeamFeedback({ status: "error", message: "Only project owners can change project roles." });
      return;
    }

    const nextOwnerIds = selectedProject.ownerIds.includes(userId)
      ? selectedProject.ownerIds.filter((ownerId) => ownerId !== userId)
      : [...selectedProject.ownerIds, userId];

    if (nextOwnerIds.length === 0) {
      setTeamFeedback({ status: "warning", message: "A project must have at least one owner." });
      return;
    }

    setTeamRolePendingUserId(userId);
    try {
      const didUpdate = await updateProjectMembers(
        selectedProject.id,
        selectedProject.memberIds,
        nextOwnerIds,
        `${nextOwnerIds.includes(userId) ? "Promoted" : "Demoted"} ${user.name} ${nextOwnerIds.includes(userId) ? "to owner" : "to reviewer"}`
      );
      if (didUpdate) {
        setTeamFeedback({ status: "success", message: nextOwnerIds.includes(userId) ? `${user.name} is now an owner.` : `${user.name} is now a reviewer.` });
      }
    } finally {
      setTeamRolePendingUserId((previous) => (previous === userId ? null : previous));
    }
  }

  async function createProject(event: FormSubmitEvent) {
    event.preventDefault();
    const title = newProjectForm.title.trim();
    const dueDate = newProjectForm.dueDate.trim();
    if (!title || (dueDate.length > 0 && !isEuDate(dueDate))) {
      return;
    }

    setIsCreatingProject(true);
    try {
      const payload = await apiRequest<AppMutationPayload>("/api/projects", {
        method: "POST",
        body: JSON.stringify(newProjectForm)
      });
      applyAppState(payload);
      const createdProjectId = payload.selectedProjectId ?? selectedProjectId;
      setSelectedProjectId(createdProjectId);
      setActiveView("projectDashboard", { projectId: createdProjectId, replace: true });

      if (queuedNewProjectInvites.length > 0) {
        let sentInvites = 0;
        const failedInvites: string[] = [];
        for (const invite of queuedNewProjectInvites) {
          try {
            const invitePayload = await apiRequest<AppMutationPayload>(`/api/projects/${createdProjectId}/invite`, {
              method: "POST",
              body: JSON.stringify(invite)
            });
            applyAppState(invitePayload);
            showTemporaryPassword(invitePayload, invite);
            sentInvites += 1;
          } catch (error) {
            failedInvites.push(`${invite.email}: ${getErrorMessage(error)}`);
          }
        }
        if (sentInvites > 0 || failedInvites.length > 0) {
          const summary = `Invitations queued: ${sentInvites} sent${failedInvites.length > 0 ? `, ${failedInvites.length} failed.` : "."}`;
          setDashboardMessage(failedInvites.length > 0 ? `${summary} ${failedInvites.join(" ")}` : summary);
        }
      }

      resetNewProjectForm(currentUser);
      setNewProjectMemberSearch("");
      setNewProjectInviteDraft({ name: "", email: "", title: "Reviewer" });
      setQueuedNewProjectInvites([]);
      setNewProjectTeamMessage("");
    } catch (error) {
      setNewProjectTeamMessage(getErrorMessage(error));
    } finally {
      setIsCreatingProject(false);
    }
  }

  function updateNewProjectMemberSearch(value: string) {
    setNewProjectMemberSearch(value);
    const maybeEmail = normalizeEmail(value);
    if (maybeEmail.includes("@")) {
      setNewProjectInviteDraft((previous) => ({ ...previous, email: maybeEmail }));
    }
  }

  function addExistingMemberToNewProject(userId: string) {
    const user = users.find((candidate) => candidate.id === userId);
    if (!user) {
      setNewProjectTeamMessage("That user was not found.");
      return;
    }
    if (newProjectForm.memberIds.includes(user.id)) {
      setNewProjectTeamMessage(`${user.name} is already in this review.`);
      return;
    }
    updateNewProjectForm("memberIds", [...newProjectForm.memberIds, user.id]);
    if (user.email) {
      const email = normalizeEmail(user.email);
      setQueuedNewProjectInvites((previous) => previous.filter((invite) => normalizeEmail(invite.email) !== email));
    }
    setNewProjectTeamMessage("");
  }

  function removeMemberFromNewProject(userId: string) {
    if (userId === currentUser.id) {
      setNewProjectTeamMessage("Project creator remains on the review team.");
      return;
    }
    const nextMembers = newProjectForm.memberIds.filter((memberId) => memberId !== userId);
    updateNewProjectForm("memberIds", nextMembers.length > 0 ? nextMembers : [currentUser.id]);
  }

  function queueNewProjectInvite() {
    const email = normalizeEmail(newProjectInviteDraft.email || newProjectMemberSearch);
    const name = newProjectInviteDraft.name.trim();
    const title = newProjectInviteDraft.title.trim() || "Reviewer";

    if (!name || !email) {
      setNewProjectTeamMessage("Enter reviewer name and email to queue an invitation.");
      return;
    }

    const existingUser = users.find((candidate) => candidate.email?.toLowerCase() === email);
    if (existingUser) {
      addExistingMemberToNewProject(existingUser.id);
      return;
    }

    if (queuedNewProjectInvites.some((invite) => normalizeEmail(invite.email) === email)) {
      setNewProjectTeamMessage("That invitation is already queued.");
      return;
    }

    setQueuedNewProjectInvites((previous) => [...previous, { name, email, title }]);
    setNewProjectInviteDraft({ name: "", email: "", title: "Reviewer" });
    setNewProjectMemberSearch("");
    setNewProjectTeamMessage(`${name} queued for invitation when the project is created.`);
  }

  function removeQueuedNewProjectInvite(email: string) {
    setQueuedNewProjectInvites((previous) => previous.filter((invite) => normalizeEmail(invite.email) !== normalizeEmail(email)));
  }

  async function updateProjectSettings(event: FormSubmitEvent) {
    event.preventDefault();
    const title = projectSettingsForm.title.trim();
    const dueDate = projectSettingsForm.dueDate.trim();
    if (!title || (dueDate.length > 0 && !isEuDate(dueDate))) {
      setProjectSettingsMessage("Enter a review title. If due date is provided, use dd-mm-yyyy format.");
      return;
    }

    try {
      setIsSavingProjectSettings(true);
      const { exclusionReasonsText, ...projectSettingsRequest } = projectSettingsForm;
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...projectSettingsRequest,
          exclusionReasons: parseExclusionReasonsText(exclusionReasonsText)
        })
      });
      applyAppState(payload);

      setProjectSettingsMessage("Project settings saved.");
    } catch (error) {
      setProjectSettingsMessage(getErrorMessage(error));
    } finally {
      setIsSavingProjectSettings(false);
    }
  }

  function addExtractionTemplateField(type: ExtractionFieldType) {
    setExtractionTemplateForm((previous) => ({
      ...previous,
      fields: [...previous.fields, createBlankExtractionField(type)]
    }));
  }

  function updateExtractionTemplateField(fieldId: string, updates: Partial<ExtractionTemplateFieldForm>) {
    setExtractionTemplateForm((previous) => ({
      ...previous,
      fields: previous.fields.map((field) => {
        if (field.id !== fieldId) {
          return field;
        }
        const nextType = updates.type ?? field.type;
        return {
          ...field,
          ...updates,
          optionsText: nextType === "multiline_text" ? "" : (updates.optionsText ?? field.optionsText) || "Yes\nNo"
        };
      })
    }));
  }

  function removeExtractionTemplateField(fieldId: string) {
    setExtractionTemplateForm((previous) => ({
      ...previous,
      fields: previous.fields.length > 1 ? previous.fields.filter((field) => field.id !== fieldId) : previous.fields
    }));
  }

  function moveExtractionTemplateField(fieldId: string, targetFieldId: string, placeAfter: boolean) {
    setExtractionTemplateForm((previous) => {
      const moving = previous.fields.find((field) => field.id === fieldId);
      if (!moving || fieldId === targetFieldId) {
        return previous;
      }
      const remaining = previous.fields.filter((field) => field.id !== fieldId);
      const targetIndex = remaining.findIndex((field) => field.id === targetFieldId);
      if (targetIndex < 0) {
        return previous;
      }
      remaining.splice(targetIndex + (placeAfter ? 1 : 0), 0, moving);
      return { ...previous, fields: remaining };
    });
  }

  function startEditingExtractionTemplate() {
    if (!activeExtractionTemplate || !confirmDiscardExtractionAnswers()) {
      return;
    }

    setExtractionTemplateForm(createExtractionTemplateFormFromTemplate(activeExtractionTemplate));
    setExtractionMessage("");
    setIsEditingExtractionTemplate(true);
  }

  function cancelEditingExtractionTemplate() {
    if (activeExtractionTemplate) {
      setExtractionTemplateForm(createExtractionTemplateFormFromTemplate(activeExtractionTemplate));
    }
    setExtractionMessage("");
    setIsEditingExtractionTemplate(false);
  }

  async function saveExtractionTemplate(event: FormSubmitEvent) {
    event.preventDefault();
    setExtractionMessage("");
    setIsCreatingExtractionTemplate(true);
    const isUpdatingSchema = Boolean(activeExtractionTemplate);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/extraction-template`, {
        method: "POST",
        body: JSON.stringify({
          title: extractionTemplateForm.title,
          fields: extractionTemplateForm.fields.map((field) => ({
            id: field.id,
            title: field.title,
            type: field.type,
            options: field.optionsText
              .split(/\r?\n/)
              .map((option) => option.trim())
              .filter(Boolean)
          }))
        })
      });
      applyAppState(payload);
      setIsEditingExtractionTemplate(false);
      setExtractionMessage(isUpdatingSchema ? "Extraction schema updated." : "Extraction schema created.");
    } catch (error) {
      setExtractionMessage(getErrorMessage(error));
    } finally {
      setIsCreatingExtractionTemplate(false);
    }
  }

  function updateExtractionValue(fieldId: string, value: ExtractionResponseValue) {
    setExtractionFormValues((previous) => ({
      ...previous,
      [fieldId]: value
    }));
  }

  function selectExtractionReport(reportId: string) {
    if (reportId === activeExtractionReport?.id || !confirmDiscardExtractionAnswers()) return;
    setActiveExtractionReportId(reportId);
  }

  function toggleExtractionChoice(fieldId: string, option: string, checked: boolean) {
    const currentValue = extractionFormValues[fieldId];
    const currentChoices = Array.isArray(currentValue) ? currentValue : [];
    updateExtractionValue(fieldId, checked ? [...currentChoices, option] : currentChoices.filter((choice) => choice !== option));
  }

  function updateConsensusValue(fieldId: string, value: ExtractionResponseValue) {
    setConsensusFormValues((previous) => ({
      ...previous,
      [fieldId]: value
    }));
  }

  function toggleConsensusChoice(fieldId: string, option: string, checked: boolean) {
    const currentValue = consensusFormValues[fieldId];
    const currentChoices = Array.isArray(currentValue) ? currentValue : [];
    updateConsensusValue(fieldId, checked ? [...currentChoices, option] : currentChoices.filter((choice) => choice !== option));
  }

  async function submitExtractionResponse(event: FormSubmitEvent) {
    event.preventDefault();
    if (!activeExtractionTemplate || !activeExtractionReport) {
      return;
    }

    setExtractionMessage("");
    setIsSubmittingExtractionResponse(true);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/extractions`, {
        method: "POST",
        body: JSON.stringify({
          templateId: activeExtractionTemplate.id,
          reportId: activeExtractionReport.id,
          studyId: activeExtractionReport.studyId,
          values: extractionFormValues
        })
      });
      setExtractionFormBaseline((previous) => previous.key === extractionDraftKey
        ? { key: extractionDraftKey, values: extractionFormValues }
        : previous);
      applyAppState(payload);
      setExtractionMessage("Extraction submitted.");
      setSavedQueueDecision({ queueKey: reviewQueueKey, itemId: activeExtractionReport.id });
    } catch (error) {
      setExtractionMessage(getErrorMessage(error));
    } finally {
      setIsSubmittingExtractionResponse(false);
    }
  }

  async function finalizeExtractionConsensus(event: FormSubmitEvent) {
    event.preventDefault();
    if (!activeExtractionTemplate || !activeExtractionReport) {
      return;
    }

    setConsensusMessage("");
    setIsFinalizingExtractionConsensus(true);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/extractions/consensus`, {
        method: "POST",
        body: JSON.stringify({
          templateId: activeExtractionTemplate.id,
          reportId: activeExtractionReport.id,
          studyId: activeExtractionReport.studyId,
          resolvedValues: consensusFormValues
        })
      });
      applyAppState(payload);
      setConsensusMessage("Consensus finalized.");
      setSavedQueueDecision({ queueKey: reviewQueueKey, itemId: activeExtractionReport.id });
    } catch (error) {
      setConsensusMessage(getErrorMessage(error));
    } finally {
      setIsFinalizingExtractionConsensus(false);
    }
  }

  async function downloadConsensusExtractionCsv() {
    setExportMessage("");
    setIsExportingConsensusCsv(true);

    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/exports`, {
        method: "GET",
        credentials: "include"
      });

      if (!response.ok) {
        const errorPayload = (await response.json().catch(() => null)) as ApiErrorPayload | null;
        throw new Error(errorPayload?.error || "Failed to export consensus CSV.");
      }

      const blob = await response.blob();
      const objectUrl = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      const disposition = response.headers.get("content-disposition") ?? "";
      const fileNameMatch = /filename="?([^";]+)"?/i.exec(disposition);
      link.href = objectUrl;
      link.download = fileNameMatch?.[1] || `${selectedProject.id}-consensus-extraction.csv`;
      document.body.append(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(objectUrl);
      setExportMessage("Consensus extraction CSV downloaded.");
    } catch (error) {
      setExportMessage(getErrorMessage(error));
    } finally {
      setIsExportingConsensusCsv(false);
    }
  }

  async function importCitationFile(format: ImportBatch["format"], event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || isImportingCitation) {
      return;
    }

    setIsImportingCitation(true);
    setImportMessage(`Reading ${file.name}...`);
    try {
      const content = await readFileWithProgress(file, setImportProgress);
      setImportProgress({ label: `Uploading ${file.name}`, detail: "Sending citations to the server. Parsing starts after the upload finishes." });
      const response = await fetch(`/api/projects/${selectedProject.id}/imports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify({
          format,
          filename: file.name,
          byteSize: file.size,
          content
        })
      });
      const payload = await readImportProgress<AppMutationPayload>(response, setImportProgress);
      applyAppState(payload);
      const importedBatch = payload.imports.find((batch) => batch.projectId === selectedProject.id);
      const importedBatchId = importedBatch?.id ?? "";
      const successMessage = payload.message || `${file.name} imported and stored on the server.`;
      setSelectedImportId(importedBatchId);
      setIsImportEditorOpen(Boolean(importedBatchId));
      setImportDetailFeedback({
        status: importedBatch && (importedBatch.status === "needs_review" || importedBatch.parserWarnings > 0 || (importedBatch.pdfRetrievalFailures ?? 0) > 0) ? "warning" : "success",
        message: successMessage
      }, importedBatchId);
      setImportMessage(successMessage);
    } catch (error) {
      setImportMessage(getErrorMessage(error));
    } finally {
      setIsImportingCitation(false);
      setImportProgress(null);
    }
  }

  function openImportEditor(importId: string) {
    setSelectedImportId(importId);
    setStudyEditId("");
    setStudyEditForm(emptyStudyEditForm);
    setPendingReviewedStudyId("");
    setImportDetailFeedback(null);
    setIsImportEditorOpen(true);
  }

  function closeImportEditor() {
    setIsImportEditorOpen(false);
    setStudyEditId("");
    setStudyEditForm(emptyStudyEditForm);
    setPendingReviewedStudyId("");
    setImportDetailFeedback(null);
  }

  async function updateImportDetails(event: FormSubmitEvent) {
    event.preventDefault();
    if (!selectedImportId) {
      return;
    }

    setIsSavingImportDetails(true);
    setImportDetailFeedback({ status: "pending", message: "Saving import details..." });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/imports/${selectedImportId}`, {
        method: "PATCH",
        body: JSON.stringify(importDetailForm)
      });
      applyAppState(payload);
      setImportDetailFeedback({ status: "success", message: "Import details updated." });
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setIsSavingImportDetails(false);
    }
  }

  async function reviewImportWarnings(importId: string) {
    setIsReviewingImportWarnings(true);
    setImportDetailFeedback({ status: "pending", message: "Saving review..." }, importId);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/imports/${importId}/review`, {
        method: "POST",
        body: JSON.stringify(importDetailForm)
      });
      applyAppState(payload);
      setImportDetailFeedback({ status: "success", message: payload.message ?? "Parser warnings reviewed." }, importId);
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) }, importId);
    } finally {
      setIsReviewingImportWarnings(false);
    }
  }

  async function markImportStudyReviewed(study: Study) {
    if (!selectedImportId || pendingReviewedStudyId) {
      return;
    }

    setPendingReviewedStudyId(study.id);
    setImportDetailFeedback({ status: "pending", message: "Saving citation review..." });
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${selectedProject.id}/imports/${selectedImportId}/studies/${study.id}`,
        {
          method: "POST"
        }
      );
      applyAppState(payload);
      setImportDetailFeedback({ status: "success", message: payload.message ?? "Citation entry marked reviewed." });
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setPendingReviewedStudyId("");
    }
  }

  function editImportStudy(study: Study) {
    setStudyEditId(study.id);
    setStudyEditForm({
      title: study.title,
      authors: study.authors.join("; "),
      journal: study.journal,
      year: study.year > 0 ? String(study.year) : "",
      doi: study.doi,
      keywords: study.keywords.join("; "),
      abstract: study.abstract
    });
    setImportDetailFeedback(null);
  }

  async function updateImportStudy(event: FormSubmitEvent) {
    event.preventDefault();
    if (!selectedImportId || !studyEditId) {
      return;
    }

    setIsSavingStudyEdit(true);
    setImportDetailFeedback({ status: "pending", message: "Saving citation entry..." });
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${selectedProject.id}/imports/${selectedImportId}/studies/${studyEditId}`,
        {
          method: "PATCH",
          body: JSON.stringify(studyEditForm)
        }
      );
      applyAppState(payload);
      setStudyEditId("");
      setStudyEditForm(emptyStudyEditForm);
      setImportDetailFeedback({ status: "success", message: "Citation entry updated." });
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setIsSavingStudyEdit(false);
    }
  }

  async function deleteImportStudy(study: Study) {
    if (!selectedImportId || pendingDeleteStudyId || !window.confirm(`Delete "${study.title}" from this import batch?`)) {
      return;
    }

    setPendingDeleteStudyId(study.id);
    setImportDetailFeedback({ status: "pending", message: "Deleting citation entry..." });
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${selectedProject.id}/imports/${selectedImportId}/studies/${study.id}`,
        {
          method: "DELETE"
        }
      );
      applyAppState(payload);
      if (studyEditId === study.id) {
        setStudyEditId("");
        setStudyEditForm(emptyStudyEditForm);
      }
      setImportDetailFeedback({ status: "success", message: `Deleted "${study.title}" from this import batch.` });
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) });
    } finally {
      setPendingDeleteStudyId("");
    }
  }

  async function deleteImportBatch(importId: string) {
    if (pendingDeleteImportId) {
      return;
    }
    const batch = imports.find((candidate) => candidate.id === importId && candidate.projectId === selectedProject.id);
    const batchLabel = batch ? `"${batch.filename}" (${batch.records} citation ${batch.records === 1 ? "entry" : "entries"})` : "this import batch";
    if (!window.confirm(`Delete ${batchLabel}? This removes its citation entries, reports, decisions, and duplicate candidates.`)) {
      return;
    }

    setPendingDeleteImportId(importId);
    setImportDetailFeedback({ status: "pending", message: "Deleting import batch..." }, importId);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/imports/${importId}`, {
        method: "DELETE"
      });
      applyAppState(payload);
      setSelectedImportId("");
      closeImportEditor();
      setImportMessage(payload.message ?? "Import batch deleted.");
    } catch (error) {
      setImportDetailFeedback({ status: "error", message: getErrorMessage(error) }, importId);
    } finally {
      setPendingDeleteImportId("");
    }
  }

  async function updateAccount(event: FormSubmitEvent, action: ProfileSaveAction) {
    event.preventDefault();
    if (pendingAccountAction) {
      return;
    }

    setAccountMessage("");
    setAccountMessageTarget(action);
    setPendingAccountAction(action);
    try {
      const requestBody: Record<string, string> = {};
      if (action === "preferences") {
        if (accountForm.websitePalette !== (currentUser.websitePalette ?? "teal")) requestBody.websitePalette = accountForm.websitePalette;
        if (accountForm.websiteTheme !== (currentUser.websiteTheme ?? "system")) requestBody.websiteTheme = accountForm.websiteTheme;
        if (accountForm.websiteWidth !== (currentUser.websiteWidth ?? "full")) requestBody.websiteWidth = accountForm.websiteWidth;
      } else {
        if (accountForm.name !== currentUser.name) requestBody.name = accountForm.name;
        if (accountForm.organization !== currentUser.organization) requestBody.organization = accountForm.organization;
        if (accountForm.title !== currentUser.title) requestBody.title = accountForm.title;
        if (accountForm.newPassword.trim()) {
          requestBody.currentPassword = accountForm.currentPassword;
          requestBody.newPassword = accountForm.newPassword;
        }
      }

      if (Object.keys(requestBody).length) {
        const { currentUser: saved } = await apiRequest<ProfileUpdatePayload>("/api/me", {
          method: "PATCH",
          body: JSON.stringify(requestBody)
        });
        setWorkspace(previous => previous.currentUserId !== saved.id ? previous : {
          ...previous,
          users: previous.users.map(user => user.id === saved.id ? saved : user)
        });
        if (requestBody.organization !== undefined) syncNewProjectUserContext(saved);
      }
      if (action === "account") {
        setAccountForm((previous) => ({ ...previous, currentPassword: "", newPassword: "" }));
      }
      setAccountMessage(action === "preferences" ? "Preferences saved." : "Account details saved.");
    } catch (error) {
      setAccountMessage(getErrorMessage(error));
    } finally {
      setPendingAccountAction(null);
    }
  }

  async function adminResetUserPassword(user: AppUser) {
    setPendingAdminUserAction({ userId: user.id, action: "reset" });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/admin/users/${user.id}/reset-password`, {
        method: "POST"
      });
      applyAppState(payload);
      showTemporaryPassword(payload, user, "reset");
      setAdminDirectoryMessage(`Temporary password generated for ${user.name}.`);
    } catch (error) {
      setAdminDirectoryMessage(getErrorMessage(error));
    } finally {
      setPendingAdminUserAction((previous) => (previous?.userId === user.id ? null : previous));
    }
  }

  async function adminDeleteUser(user: AppUser) {
    if (!window.confirm(`Delete account \"${user.name}\"? This also removes their memberships and owned projects.`)) {
      return;
    }

    setPendingAdminUserAction({ userId: user.id, action: "delete" });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/admin/users/${user.id}`, {
        method: "DELETE"
      });
      applyAppState(payload);
      setAdminDirectoryMessage(payload.message ?? `Deleted account ${user.name}.`);
    } catch (error) {
      setAdminDirectoryMessage(getErrorMessage(error));
    } finally {
      setPendingAdminUserAction((previous) => (previous?.userId === user.id ? null : previous));
    }
  }

  async function adminChangeUserRole(user: AppUser) {
    if (pendingAdminUserAction) return;
    const action = user.isAdmin ? "Revoke" : "Grant";
    if (!window.confirm(`${action} administrator access for "${user.name}" (${user.email})? ${user.isAdmin ? "They will lose access to administration and reviews they do not belong to." : "They will be able to manage all reviews, users, and system settings."} They will need to sign in again.`)) return;
    setAdminDirectoryMessage("");
    setPendingAdminUserAction({ userId: user.id, action: "role" });
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ isAdmin: !user.isAdmin })
      });
      applyAppState(payload);
      setAdminDirectoryMessage(payload.message ?? "Administrator access updated.");
    } catch (error) {
      setAdminDirectoryMessage(getErrorMessage(error));
    } finally {
      setPendingAdminUserAction(previous => previous?.userId === user.id ? null : previous);
    }
  }

  async function adminCreateUser(event: FormSubmitEvent) {
    event.preventDefault();
    setAdminCreateUserMessage("");

    try {
      setIsCreatingAdminUser(true);
      const payload = await apiRequest<AppMutationPayload>("/api/admin/users", {
        method: "POST",
        body: JSON.stringify(adminCreateUserForm)
      });
      applyAppState(payload);
      showTemporaryPassword(payload, adminCreateUserForm);
      setAdminCreateUserForm((previous) => ({
        ...previous,
        name: "",
        email: ""
      }));
      setAdminCreateUserMessage("User account created.");
    } catch (error) {
      setAdminCreateUserMessage(getErrorMessage(error));
    } finally {
      setIsCreatingAdminUser(false);
    }
  }

  async function updateAuthSetting(settings: Partial<AppAuthSettings>) {
    setAuthSettingsMessage("");
    setIsUpdatingRegistrationSetting(true);
    try {
      const payload = await apiRequest<AppMutationPayload>("/api/admin/auth-settings", {
        method: "PATCH",
        body: JSON.stringify(settings)
      });
      applyAppState(payload);
      setAuthSettingsMessage(payload.message ?? "Website authentication settings saved.");
    } catch (error) {
      setAuthSettingsMessage(getErrorMessage(error));
    } finally {
      setIsUpdatingRegistrationSetting(false);
    }
  }

  async function updateReviewSettings(event: FormSubmitEvent) {
    event.preventDefault();
    setReviewSettingsMessage("");
    setIsUpdatingReviewSettings(true);
    
    try {
      const payload = await apiRequest<AppMutationPayload>("/api/admin/review-settings", {
        method: "PATCH",
        body: JSON.stringify({
          screeningCheckoutWindowMinutes: reviewSettingsForm.screeningCheckoutWindowMinutes,
          extractionCheckoutWindowMinutes: reviewSettingsForm.extractionCheckoutWindowMinutes,
          auditHistoryLimit: reviewSettingsForm.auditHistoryLimit,
          pdfUploadMaxSizeMb: reviewSettingsForm.pdfUploadMaxSizeMb
        })
      });
      applyAppState(payload);
      setReviewSettingsMessage(payload.message ?? "Global review settings saved.");
    } catch (error) {
      setReviewSettingsMessage(getErrorMessage(error));
    } finally {
      setIsUpdatingReviewSettings(false);
    }
  }

  async function addScreeningDecision(decisionValue: Exclude<DecisionValue, "not_retrieved">) {
    if (activeScreeningStudies.length === 0) {
      return;
    }

    setPendingScreeningDecision(decisionValue);
    setScreeningMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>("/api/decisions", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProject.id,
          studyId: currentStudy.id,
          decisionValue
        })
      });
      if (applyAppState(payload) === false) return;
      if (payload.decisionAction) {
        setDecisionActions((previous) => [...previous, payload.decisionAction as DecisionAction]);
      }
      setScreeningMessage(payload.message ?? `Saved ${formatDecision(decisionValue)} decision.`);
      const nextProject = payload.projects.find((project) => project.id === selectedProject.id) ?? selectedProject;
      const nextDuplicateIds = getConfirmedDuplicateStudyIds(payload.dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === selectedProject.id));
      const nextProjectStudies = (hasProjectSeedData ? screeningStudies : payload.studies.filter((study) => study.projectId === selectedProject.id))
        .filter((study) => !nextDuplicateIds.has(study.id));
      const nextActiveStudies = getActiveTitleAbstractStudies(nextProject, nextProjectStudies, payload.decisions, currentUser.id, screeningQueueTailStudyIds);
      setSelectedScreeningStudyId(getNextReviewQueueItemId(nextActiveStudies, currentStudy.id) ?? "");
      setSavedQueueDecision({ queueKey: reviewQueueKey, itemId: currentStudy.id });
    } catch (error) {
      setScreeningMessage(getErrorMessage(error));
    } finally {
      setPendingScreeningDecision(null);
    }
  }

  async function undoLastDecision() {
    const lastAction = decisionActions[decisionActions.length - 1];
    if (!lastAction) {
      return;
    }

    setIsUndoingScreeningDecision(true);
    setScreeningMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>("/api/decisions/undo", {
        method: "POST",
        body: JSON.stringify({
          projectId: selectedProject.id,
          studyId: lastAction.studyId,
          previousDecisionId: lastAction.previousDecisionId
        })
      });
      if (applyAppState(payload) === false) return;
      setDecisionActions((previous) => previous.slice(0, -1));
      const nextProject = payload.projects.find((project) => project.id === selectedProject.id) ?? selectedProject;
      const nextProjectStudies = hasProjectSeedData ? screeningStudies : payload.studies.filter((study) => study.projectId === selectedProject.id);
      const nextActiveStudies = getActiveTitleAbstractStudies(nextProject, nextProjectStudies, payload.decisions, currentUser.id, screeningQueueTailStudyIds);
      const restoredStudyIndex = nextActiveStudies.findIndex((study) => study.id === lastAction.studyId);
      setSelectedScreeningStudyId(nextActiveStudies[restoredStudyIndex >= 0 ? restoredStudyIndex : 0]?.id ?? "");
      setScreeningMessage("Latest screening decision undone.");
    } catch (error) {
      setScreeningMessage(getErrorMessage(error));
    } finally {
      setIsUndoingScreeningDecision(false);
    }
  }

  async function returnScreeningStudyToQueue(studyId: string) {
    if (pendingReopenItem) {
      return;
    }

    setPendingReopenItem({ phase: "screening", id: studyId });
    setScreeningMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${encodeURIComponent(selectedProject.id)}/studies/${encodeURIComponent(studyId)}/screening/reopen`,
        {
          method: "POST"
        }
      );
      if (applyAppState(payload) === false) return;
      setDecisionActions((previous) => previous.filter((action) => action.studyId !== studyId));
      const nextProject = payload.projects.find((project) => project.id === selectedProject.id) ?? selectedProject;
      const nextProjectStudies = hasProjectSeedData ? screeningStudies : payload.studies.filter((study) => study.projectId === selectedProject.id);
      const nextActiveStudies = getActiveTitleAbstractStudies(nextProject, nextProjectStudies, payload.decisions, currentUser.id, screeningQueueTailStudyIds);
      const restoredStudyIndex = nextActiveStudies.findIndex((study) => study.id === studyId);
      setSelectedScreeningStudyId(nextActiveStudies[restoredStudyIndex >= 0 ? restoredStudyIndex : 0]?.id ?? "");
      setScreeningMessage(payload.message ?? "Citation returned to the title/abstract queue.");
    } catch (error) {
      setScreeningMessage(getErrorMessage(error));
    } finally {
      setPendingReopenItem(null);
    }
  }

  async function correctExclusionReason(reportId: string, exclusionReasonId: string) {
    if (pendingReasonCorrectionReportId || !canCorrectExclusionReasons) return;
    setPendingReasonCorrectionReportId(reportId);
    setReasonCorrectionMessageProjectId(selectedProject.id);
    setReasonCorrectionMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${encodeURIComponent(selectedProject.id)}/reports/${encodeURIComponent(reportId)}/exclusion-reason`,
        { method: "PATCH", body: JSON.stringify({ exclusionReasonId }) }
      );
      if (applyAppState(payload) === false) return;
      setReasonCorrectionMessage(payload.message ?? "Exclusion reason corrected.");
    } catch (error) {
      setReasonCorrectionMessage(getErrorMessage(error));
    } finally {
      setPendingReasonCorrectionReportId("");
    }
  }

  async function returnFullTextReportToQueue(reportId: string) {
    if (pendingReopenItem) {
      return;
    }

    setPendingReopenItem({ phase: "fullText", id: reportId });
    setFullTextMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${encodeURIComponent(selectedProject.id)}/reports/${encodeURIComponent(reportId)}/full-text/reopen`,
        {
          method: "POST"
        }
      );
      if (applyAppState(payload) === false) return;
      setActiveReportId(reportId);
      setFullTextMessage(payload.message ?? "Report returned to the full-text queue.");
    } catch (error) {
      setFullTextMessage(getErrorMessage(error));
    } finally {
      setPendingReopenItem(null);
    }
  }

  async function returnExtractionReportToQueue(reportId: string) {
    if (pendingReopenItem) {
      return;
    }

    setPendingReopenItem({ phase: "extraction", id: reportId });
    setExtractionMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${encodeURIComponent(selectedProject.id)}/reports/${encodeURIComponent(reportId)}/extraction/reopen`,
        {
          method: "POST"
        }
      );
      if (applyAppState(payload) === false) return;
      setActiveExtractionReportId(reportId);
      setExtractionMessage(payload.message ?? "Extraction returned to the queue.");
    } catch (error) {
      setExtractionMessage(getErrorMessage(error));
    } finally {
      setPendingReopenItem(null);
    }
  }

  async function updateDedupCandidate(candidateId: string, status: DedupCandidate["status"], excludedStudyId?: string) {
    setPendingDedupAction({ candidateId, status, excludedStudyId });
    setDedupMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/dedup-candidates/${candidateId}`, {
        method: "PATCH",
        body: JSON.stringify({ status, excludedStudyId })
      });
      applyAppState(payload);
      setDedupMessage(
        status === "pending"
          ? "Deduplication decision undone."
          : status === "rejected"
            ? "Both citations included."
            : "Selected citation excluded as a duplicate."
      );
      if (status !== "pending") {
        setSavedQueueDecision({ queueKey: reviewQueueKey, itemId: candidateId });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      if (/already decided by another reviewer/i.test(message)) {
        try {
          const refreshedPayload = await apiRequest<AppStatePayload>("/api/app-state");
          applyAppState(refreshedPayload);
        } catch {}
      }
      setDedupMessage(message);
    } finally {
      setPendingDedupAction(null);
    }
  }

  async function saveStudyDoi(study: Study, doi: string) {
    if (!study.importBatchId) {
      throw new Error("This citation is not linked to an editable import batch.");
    }
    const payload = await apiRequest<AppMutationPayload>(
      `/api/projects/${encodeURIComponent(selectedProject.id)}/imports/${encodeURIComponent(study.importBatchId)}/studies/${encodeURIComponent(study.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          title: study.title,
          authors: study.authors.join("; "),
          journal: study.journal,
          year: study.year > 0 ? String(study.year) : "",
          doi,
          keywords: study.keywords.join("; "),
          abstract: study.abstract
        })
      }
    );
    applyAppState(payload);
  }

  async function updateDedupStudy(study: Study, form: StudyEditForm) {
    if (!study.importBatchId) {
      throw new Error("This citation is not linked to an editable import batch.");
    }
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${encodeURIComponent(selectedProject.id)}/imports/${encodeURIComponent(study.importBatchId)}/studies/${encodeURIComponent(study.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify(form)
        }
      );
      applyAppState(payload);
      setDedupMessage(`Updated citation entry: ${study.title}.`);
    } catch (error) {
      setDedupMessage(getErrorMessage(error));
      throw error;
    }
  }

  async function rejectAllPendingDedupCandidates() {
    const pendingCount = projectDedupCandidates.filter((candidate) => candidate.status === "pending").length;
    if (pendingCount === 0 || isRejectingAllDedupCandidates) {
      return;
    }
    if (!window.confirm(`Include both citations for all ${pendingCount} pending duplicate ${pendingCount === 1 ? "pair" : "pairs"}?`)) {
      return;
    }

    setIsRejectingAllDedupCandidates(true);
    setPendingDedupAction({ candidateId: "all", status: "rejected" });
    setDedupMessage("");
    try {
      const payload = await apiRequest<AppMutationPayload>(
        `/api/projects/${selectedProject.id}/dedup-candidates/reject-pending`,
        {
          method: "POST"
        }
      );
      applyAppState(payload);
      setDedupMessage(payload.message ?? "Both citations were included for every pending pair.");
    } catch (error) {
      setDedupMessage(getErrorMessage(error));
    } finally {
      setPendingDedupAction(null);
      setIsRejectingAllDedupCandidates(false);
    }
  }

  async function updateFullTextReport(input: {
    retrievalStatus?: Report["retrievalStatus"];
    decisionValue?: DecisionValue;
    exclusionReasonId?: string;
  }) {
    if (!activeReport?.id) {
      return;
    }

    const action =
      input.decisionValue === "include"
        ? "include"
        : input.decisionValue === "exclude"
          ? "exclude"
          : input.retrievalStatus
            ? "retrieval"
            : null;
    if (!action) {
      return;
    }
    setPendingFullTextAction(action);
    try {
      const payload = await apiRequest<AppMutationPayload>(`/api/projects/${selectedProject.id}/reports/${activeReport.id}`, {
        method: "PATCH",
        body: JSON.stringify(input)
      });
      if (applyAppState(payload) === false) return;
      setFullTextMessage(input.decisionValue ? "Full-text decision saved." : "Retrieval status updated.");
      if (input.decisionValue || input.retrievalStatus === "not_retrieved") {
        const nextProject = payload.projects.find((project) => project.id === selectedProject.id) ?? selectedProject;
        const nextDuplicateIds = getConfirmedDuplicateStudyIds(payload.dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === selectedProject.id));
        const nextProjectStudies = (hasProjectSeedData ? screeningStudies : payload.studies.filter((study) => study.projectId === selectedProject.id))
          .filter((study) => !nextDuplicateIds.has(study.id));
        const nextReports = hasProjectSeedData ? reportQueue : getWorkflowReportsForProject(nextProject, nextProjectStudies, payload.reports);
        const nextActiveReports = getActiveFullTextReports(nextProject, nextReports, payload.decisions, currentUser.id);
        setActiveReportId(getNextReviewQueueItemId(nextActiveReports, activeReport.id) ?? "");
        setSavedQueueDecision({ queueKey: reviewQueueKey, itemId: activeReport.id });
      }
    } catch (error) {
      setFullTextMessage(getErrorMessage(error));
    } finally {
      setPendingFullTextAction(null);
    }
  }

  async function uploadReportPdf(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !activeReport?.id) {
      return;
    }

    setFullTextMessage(`Uploading ${file.name}...`);
    setPendingFullTextAction("upload");
    try {
      await uploadPdfForReport(activeReport.id, file);
      setFullTextMessage(`${file.name} uploaded.`);
    } catch (error) {
      setFullTextMessage(getErrorMessage(error));
    } finally {
      setPendingFullTextAction(null);
    }
  }

  async function uploadPdfForReport(reportId: string, file: File) {
    if (file.size > reviewSettings.pdfUploadMaxSizeMb * 1024 * 1024) {
      throw new Error(`PDF file must be ${reviewSettings.pdfUploadMaxSizeMb} MB or smaller.`);
    }
    if (file.size === 0 || (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf"))) {
      throw new Error("Choose a non-empty PDF file.");
    }
    const contentBase64 = arrayBufferToBase64(await file.arrayBuffer());
    const payload = await apiRequest<AppMutationPayload>(`/api/projects/${encodeURIComponent(selectedProject.id)}/reports/${encodeURIComponent(reportId)}/pdf`, {
      method: "POST",
      body: JSON.stringify({ fileName: file.name, mimeType: "application/pdf", size: file.size, contentBase64 })
    });
    applyAppState(payload);
  }

  async function deletePdfForReport(reportId: string, checksum: string, storagePath: string) {
    const payload = await apiRequest<AppMutationPayload>(`/api/projects/${encodeURIComponent(selectedProject.id)}/reports/${encodeURIComponent(reportId)}/pdf`, {
      method: "DELETE",
      body: JSON.stringify({ checksum, storagePath })
    });
    applyAppState(payload);
    return payload.message;
  }

  function renderActiveView() {
    switch (activeView) {
      case "dashboard":
        return currentUser.isAdmin ? renderAdminReviews() : renderPortfolioDashboard();
      case "projectDashboard":
        return renderProjectDashboard();
      case "imports":
        return renderImports();
      case "dedup":
        return renderDedup();
      case "screening":
        return renderScreening();
      case "screeningConflicts":
        return renderConflicts("title_abstract");
      case "screeningReviewed":
        return renderScreeningReviewed();
      case "fullText":
        return renderFullText();
      case "fullTextConflicts":
        return renderConflicts("full_text");
      case "fullTextReviewed":
        return renderFullTextReviewed();
      case "pdfUpload":
        return (
          <PdfUploadSection
            key={selectedProject.id}
            projectTitle={selectedProject.title}
            projectId={selectedProject.id}
            reports={projectReportQueue}
            studies={projectScreeningStudies}
            maxSizeMb={reviewSettings.pdfUploadMaxSizeMb}
            uploadPdf={uploadPdfForReport}
            deletePdf={deletePdfForReport}
            onBack={() => navigateToProjectView("fullText")}
          />
        );
      case "extraction":
        return renderExtraction();
      case "extractionReviewed":
        return renderExtractionReviewed();
      case "consensus":
        return renderConsensus();
      case "risk":
        return renderRisk();
      case "exports":
        return renderExports();
      case "audit":
        return renderAuditTrail();
      case "settings":
        return renderSettings();
      case "newProject":
        return renderNewProject();
      case "about":
        return renderAbout();
      case "adminReviews":
        return currentUser.isAdmin ? renderAdminReviews() : renderProfile();
      case "registeredUsers":
        return currentUser.isAdmin ? renderRegisteredUsers() : renderProfile();
      case "systemSettings":
        return currentUser.isAdmin ? renderSystemSettings() : renderProfile();
      case "maintenance":
        return currentUser.isAdmin ? <MaintenanceSection /> : renderProfile();
      case "storageInfo":
        return currentUser.isAdmin ? <StorageInfoSection openProject={openProject} /> : renderProfile();
      case "infrastructure":
        return currentUser.isAdmin ? <InfrastructureSection /> : renderProfile();
      case "profile":
        return renderProfile();
      default:
        return renderPortfolioDashboard();
    }
  }

  function renderPortfolioDashboard() {
    return (
      <DashboardSection
        currentUser={currentUser}
        userProjects={userProjects}
        users={users}
        dashboardMessage={dashboardMessage}
        getProjectPhaseProgress={(project) => {
          const projectCandidates = dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === project.id);
          const projectDuplicateStudyIds = getConfirmedDuplicateStudyIds(projectCandidates);
          const projectStudies = (project.id === "demo-review" ? screeningStudies : studies.filter((study) => study.projectId === project.id)).filter(
            (study) => !projectDuplicateStudyIds.has(study.id)
          );
          const projectReports = sortReportsByStudyOrder(
            project.id === "demo-review" ? reportQueue : getWorkflowReportsForProject(project, projectStudies, reports),
            projectStudies
          );
          return getProjectPhaseProgress(
            project,
            getCountsForProject(project, projectStudies, projectReports, decisions, extractionResponses, extractionTemplates, projectCandidates),
            projectReports,
            formatNumber,
            projectStudies,
            decisions
          );
        }}
        formatProjectPhase={formatProjectPhase}
        projectPhaseBadgeTone={projectPhaseBadgeTone}
        openProject={openProject}
        formatEuDate={formatEuDate}
      />
    );
  }

  function renderProjectDashboard() {
    return (
      <ProjectDashboardSection
        selectedProject={selectedProject}
        currentUserId={currentUser.id}
        recordsIdentified={recordsIdentified}
        activeCounts={activeCounts}
        workflowConflicts={workflowConflicts}
        exportFailedCount={attentionExportFailedCount}
        pendingConsensusCount={pendingConsensusItems.length}
        finalizedConsensusCount={consensusQueue.filter((item) => item.status === "finalized").length}
        attentionItems={projectAttention}
        projectEvents={projectEvents}
        latestProjectEvents={latestProjectEvents}
        projectScreeningStudies={projectScreeningStudies}
        decisions={decisions}
        projectReportQueue={projectReportQueue}
        projectUserStats={projectUserStats}
        formatNumber={formatNumber}
        formatProjectPhase={formatProjectPhase}
        projectPhaseStatusTone={projectPhaseStatusTone}
        formatMaybePolicy={formatMaybePolicy}
        getWorkflowStepState={getSelectedProjectWorkflowStepState}
        formatAuditTime={formatAuditTime}
        formatAuditEntityLabel={(event, project, studies, reports) => formatAuditEntityLabel(event, project, studies, reports, projectDedupCandidates)}
        onOpenSettings={() => navigateToProjectView("settings")}
        onOpenAudit={() => navigateToProjectView("audit")}
        onNavigate={navigateToProjectView}
      />
    );
  }

  function renderImportEditor(batch: ImportBatch, batchStudies: Study[], warningMessages: string[]) {
    return (
      <ImportEditorSection
        batch={batch}
        batchStudies={batchStudies}
        warningMessages={warningMessages}
        importDetailFeedback={importDetailFeedback?.projectId === selectedProject.id && importDetailFeedback.importId === batch.id
          ? importDetailFeedback
          : null}
        importDetailForm={importDetailForm}
        studyEditId={studyEditId}
        studyEditForm={studyEditForm}
        isSavingImportDetails={isSavingImportDetails}
        isSavingStudyEdit={isSavingStudyEdit}
        isReviewingImportWarnings={isReviewingImportWarnings}
        pendingReviewedStudyId={pendingReviewedStudyId}
        pendingDeleteStudyId={pendingDeleteStudyId}
        pendingDeleteImportId={pendingDeleteImportId}
        closeImportEditor={closeImportEditor}
        deleteImportBatch={deleteImportBatch}
        openScreening={() => navigateToProjectView("screening")}
        updateImportDetails={updateImportDetails}
        onImportSourceNameChange={(value) => setImportDetailForm((previous) => ({ ...previous, sourceName: value }))}
        onImportFilenameChange={(value) => setImportDetailForm((previous) => ({ ...previous, filename: value }))}
        reviewImportWarnings={reviewImportWarnings}
        updateImportStudy={updateImportStudy}
        onStudyEditFormChange={(updates) => setStudyEditForm((previous) => ({ ...previous, ...updates }))}
        cancelStudyEdit={() => {
          setStudyEditId("");
          setStudyEditForm(emptyStudyEditForm);
        }}
        editImportStudy={editImportStudy}
        deleteImportStudy={deleteImportStudy}
        markImportStudyReviewed={markImportStudyReviewed}
      />
    );
  }

  function renderImports() {
    const selectedReviewBatch =
      projectImportBatches.find((batch) => batch.id === selectedImportId) ??
      projectImportBatches.find((batch) => batch.parserWarnings > 0) ??
      projectImportBatches[0];
    const selectedImportStudies = selectedReviewBatch
      ? studies.filter((study) => study.projectId === selectedProject.id && study.importBatchId === selectedReviewBatch.id)
      : [];
    const selectedBatchWarnings = selectedReviewBatch?.parserWarningMessages ?? [];

    if (isImportEditorOpen && selectedReviewBatch) {
      return renderImportEditor(selectedReviewBatch, selectedImportStudies, selectedBatchWarnings);
    }

    return (
      <ImportsSection
        projectImportBatches={projectImportBatches}
        selectedReviewBatch={selectedReviewBatch}
        importMessage={importMessage}
        isImportingCitation={isImportingCitation}
        importProgress={importProgress}
        bibtexInputRef={bibtexInputRef}
        risInputRef={risInputRef}
        onImportCitationFile={importCitationFile}
        onOpenImportEditor={openImportEditor}
      />
    );
  }

  function renderDedup() {
    return (
      <DedupSection
        queueKey={reviewQueueKey}
        savedQueueDecision={savedQueueDecision}
        projectImportBatches={projectImportBatches}
        projectScreeningStudies={projectScreeningStudies}
        recordsIdentified={recordsIdentified}
        projectDedupCandidates={projectDedupCandidates}
        pendingDedupAction={pendingDedupAction}
        dedupMessage={dedupMessage}
        isRejectingAllDedupCandidates={isRejectingAllDedupCandidates}
        updateDedupCandidate={updateDedupCandidate}
        updateDedupStudy={updateDedupStudy}
        rejectAllPendingDedupCandidates={rejectAllPendingDedupCandidates}
      />
    );
  }

  async function acquireReviewCheckout(request: ReviewCheckoutRequest) {
    const version = commentVersions.current.get(request.projectId);
    const payload = await apiRequest<AppMutationPayload>("/api/screening-checkouts", {
      method: "POST",
      body: JSON.stringify(request)
    });
    // A background refresh started before a successful save may still contain
    // the old comments and audit trail. The next refresh sees the committed edit.
    if (activeReviewRef.current.sessionGeneration !== sessionGeneration ||
        commentVersions.current.get(request.projectId) !== version) return null;
    return payload;
  }

  async function savePaperComment(projectId: string, studyId: string, comment: string) {
    const payload = await apiRequest<AppMutationPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/comment`,
      {
        method: "PATCH",
        body: JSON.stringify({ comment })
      }
    );
    if (activeReviewRef.current.sessionGeneration !== sessionGeneration) return;
    if ("projectScopeId" in payload) validateProjectResponse(payload, projectId);
    commentVersions.current.set(projectId, (commentVersions.current.get(projectId) ?? 0) + 1);
    setWorkspace(previous => mergePaperComment(previous, payload, projectId, studyId));
  }

  function renderPaperComments(studyId?: string) {
    const study = projectScreeningStudies.find((candidate) => candidate.id === studyId);
    if (!study) return null;
    return (
      <PaperComments
        key={JSON.stringify([selectedProject.id, study.id, currentUser.id])}
        projectId={selectedProject.id}
        study={study}
        currentUser={currentUser}
        onSaveComment={savePaperComment}
      />
    );
  }

  function renderScreening() {
    const conflicts = workflowConflicts.filter((conflict) => conflict.stage === "title_abstract");
    const currentEvaluation = titleAbstractConflictEvaluations.get(currentStudy.id) ?? stageEvaluation;
    const hasConflict = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
    return (
      <ScreeningSection
        conflicts={conflicts}
        onResolveConflict={() => navigateToProjectView("screeningConflicts")}
        projectScreeningStudies={activeScreeningStudies}
        totalScreeningStudyCount={projectScreeningStudies.length}
        screeningProgress={screeningProgress}
        decisions={decisions}
        selectedProjectId={selectedProject.id}
        blindMode={selectedProject.blindMode}
        currentUserId={currentUser.id}
        studyIndex={studyIndex}
        setStudyIndex={setStudyIndex}
        titleAbstractEvaluations={titleAbstractConflictEvaluations}
        currentStudy={currentStudy}
        stageEvaluation={currentEvaluation}
        paperComments={renderPaperComments(currentStudy.id)}
        screeningMessage={screeningMessage}
        canRecordScreeningDecision={Boolean(currentStudy.titleAbstractCheckedOutByCurrentUser || (currentUserDecision && !hasConflict))}
        checkoutError={screeningCheckoutIssue?.key === `${selectedProject.id}:${currentStudy.id}` ? screeningCheckoutIssue.error : ""}
        currentUserDecision={currentUserDecision}
        currentStageDecisions={currentStageDecisions}
        formatDecision={formatDecision}
        decisionTone={decisionTone}
        pendingScreeningDecision={pendingScreeningDecision}
        isUndoingScreeningDecision={isUndoingScreeningDecision}
        reviewedCount={reviewedScreeningItems.length}
        onOpenReviewed={() => navigateToProjectView("screeningReviewed")}
        formatConflictResolutionHint={formatConflictResolutionHint}
        selectedProjectAbstractRequiredVotes={selectedProject.abstractRequiredVotes}
        addScreeningDecision={addScreeningDecision}
        undoLastDecision={undoLastDecision}
        onPostpone={postponeScreeningStudy}
        canPostpone={!hasConflict && isCurrentStudyInActiveScreeningQueue && activeScreeningStudies.length > 1}
      />
    );
  }

  function renderConflicts(stage: WorkflowConflict["stage"]) {
    return (
      <ConflictsSection
        selectedProject={selectedProject}
        currentUserId={currentUser.id}
        stage={stage}
        workflowConflicts={workflowConflicts}
        openConflict={openConflict}
        canOpenConflict={(conflict) => conflict.stage === "full_text"
          ? activeFullTextReports.some((report) => report.id === conflict.reportId)
          : activeScreeningStudies.some((study) => study.id === conflict.studyId)}
        formatConflictStage={formatConflictStage}
        decisionTone={decisionTone}
        formatDecision={formatDecision}
        onBackToQueue={() => navigateToProjectView(stage === "full_text" ? "fullText" : "screening")}
      />
    );
  }

  function renderScreeningReviewed() {
    return (
      <ReviewedItemsSection
        icon={FileSearch}
        eyebrow="Title and abstract screening"
        title="Reviewed Citations"
        description="Completed title/abstract decisions you can reopen for another pass."
        queueLabel="Screening Queue"
        emptyTitle="No reviewed citations"
        emptyDescription="Items appear here after you record a title/abstract decision."
        items={reviewedScreeningItems}
        message={screeningMessage}
        pendingItemId={pendingReopenItem?.phase === "screening" ? pendingReopenItem.id : ""}
        actionLabel="Return"
        queueView="screening"
        onOpenQueue={() => navigateToProjectView("screening")}
        onReturnToQueue={returnScreeningStudyToQueue}
      />
    );
  }

  function renderExclusionReasonCorrections() {
    return (
      <ExclusionReasonCorrections
        key={selectedProject.id}
        issues={exportConsistency.exclusionReasonIssues}
        exclusionReasons={selectedProject.exclusionReasons}
        canCorrect={canCorrectExclusionReasons}
        pendingReportId={pendingReasonCorrectionReportId}
        message={reasonCorrectionMessageProjectId === selectedProject.id ? reasonCorrectionMessage : ""}
        onCorrect={correctExclusionReason}
      />
    );
  }

  function renderFullText() {
    const conflicts = workflowConflicts.filter((conflict) => conflict.stage === "full_text");
    return (
      <FullTextSection
        conflicts={conflicts}
        onResolveConflict={() => navigateToProjectView("fullTextConflicts")}
        hasProjectSeedData={hasProjectSeedData}
        phaseProgress={getProjectPhaseProgress({ ...selectedProject, stage: "full_text" }, activeCounts, projectReportQueue, formatNumber)}
        projectReportQueue={activeFullTextReports}
        totalFullTextReportCount={projectReportQueue.length}
        activeReport={activeReport}
        decisions={decisions}
        selectedProject={selectedProject}
        currentUser={currentUser}
        fullTextMessage={fullTextMessage}
        checkoutError={fullTextCheckoutIssue?.key === `${selectedProject.id}:${activeReport.id}` ? fullTextCheckoutIssue.error : ""}
        setActiveReportId={setActiveReportId}
        setFullTextMessage={setFullTextMessage}
        pdfInputRef={pdfInputRef}
        pendingFullTextAction={pendingFullTextAction}
        uploadReportPdf={uploadReportPdf}
        updateFullTextReport={updateFullTextReport}
        formatDecision={formatDecision}
        formatConflictResolutionHint={formatConflictResolutionHint}
        decisionTone={decisionTone}
        fullTextReason={fullTextReason}
        setFullTextReason={setFullTextReason}
        exclusionReasons={selectedProject.exclusionReasons}
        exclusionReasonCorrections={renderExclusionReasonCorrections()}
        studies={studies}
        reviewedCount={reviewedFullTextItems.length}
        onOpenReviewed={() => navigateToProjectView("fullTextReviewed")}
        onOpenPdfUpload={() => navigateToProjectView("pdfUpload")}
        paperComments={renderPaperComments(activeReport.studyId)}
      />
    );
  }

  function renderFullTextReviewed() {
    if (reviewedFullTextReportId !== null) {
      const item = reviewedFullTextItems.find((entry) => entry.id === reviewedFullTextReportId);
      const report = item ? projectReportQueue.find((entry) => entry.id === item.id) : undefined;
      const ownDecision = decisions.find((decision) => decision.projectId === selectedProject.id &&
        decision.reportId === report?.id && decision.userId === currentUser.id && decision.stage === "full_text" && decision.isCurrent);
      return <ReviewedFullTextReportSection
        key={`${selectedProject.id}:${reviewedFullTextReportId}`}
        project={selectedProject}
        report={report}
        item={item}
        study={item?.study}
        exclusionReason={ownDecision?.decisionValue === "exclude" ? ownDecision.exclusionReasonId : undefined}
        paperComments={report ? renderPaperComments(report.studyId) : undefined}
      />;
    }
    return (
      <ReviewedItemsSection
        key={`${selectedProject.id}:fullTextReviewed`}
        icon={BookOpen}
        eyebrow="Full-text screening"
        title="Reviewed Reports"
        description="View report details, PDFs, and shared comments, or filter your completed decisions by outcome. Return a report to reopen review or resume retrieval."
        queueLabel="Full-Text Queue"
        emptyTitle="No reviewed reports"
        emptyDescription="Reports appear here after a full-text decision or a completed retrieval attempt marked not retrieved."
        items={reviewedFullTextItems}
        filterLabel="My full-text decision"
        statusFilters={[
          { value: "include", label: "Included" },
          { value: "exclude", label: "Excluded" },
          { value: "maybe", label: "Maybe" },
          { value: "not_retrieved", label: "Not retrieved" }
        ]}
        message={fullTextMessage}
        pendingItemId={pendingReopenItem?.phase === "fullText" ? pendingReopenItem.id : ""}
        actionLabel="Return"
        queueView="fullText"
        onOpenQueue={() => navigateToProjectView("fullText")}
        onReturnToQueue={returnFullTextReportToQueue}
        getViewHref={(reportId) => buildReviewedFullTextReportPath(selectedProject.id, reportId)}
      >
        {renderExclusionReasonCorrections()}
      </ReviewedItemsSection>
    );
  }

  function renderExtraction() {
    return (
      <ExtractionSection
        activeCounts={activeCounts}
        projectReportQueue={projectReportQueue}
        projectExtractionStudyIds={projectExtractionStudyIds}
        selectedProject={selectedProject}
        currentUser={currentUser}
        extractionMessage={extractionMessage}
        activeExtractionTemplate={activeExtractionTemplate}
        saveExtractionTemplate={saveExtractionTemplate}
        isCreatingExtractionTemplate={isCreatingExtractionTemplate}
        isEditingExtractionTemplate={isEditingExtractionTemplate}
        extractionTemplateForm={extractionTemplateForm}
        setExtractionTemplateTitle={(title) =>
          setExtractionTemplateForm((previous) => ({ ...previous, title }))
        }
        removeExtractionTemplateField={removeExtractionTemplateField}
        moveExtractionTemplateField={moveExtractionTemplateField}
        updateExtractionTemplateField={updateExtractionTemplateField}
        addExtractionTemplateField={addExtractionTemplateField}
        startEditingExtractionTemplate={startEditingExtractionTemplate}
        cancelEditingExtractionTemplate={cancelEditingExtractionTemplate}
        activeExtractionReport={activeExtractionReport}
        projectExtractionReports={dirtyExtractionReport && !activeExtractionReports.some((report) => report.id === dirtyExtractionReport.id)
          ? [dirtyExtractionReport, ...activeExtractionReports]
          : activeExtractionReports}
        totalExtractionReportCount={projectExtractionReports.length}
        setActiveView={navigateToProjectView}
        setActiveExtractionReportId={selectExtractionReport}
        setActiveReportId={setActiveReportId}
        projectScreeningStudies={projectScreeningStudies}
        extractionResponses={extractionResponses}
        activeExtractionResponse={activeExtractionResponse}
        submitExtractionResponse={submitExtractionResponse}
        isSubmittingExtractionResponse={isSubmittingExtractionResponse}
        extractionFormValues={extractionFormValues}
        updateExtractionValue={updateExtractionValue}
        toggleExtractionChoice={toggleExtractionChoice}
        reviewedCount={reviewedExtractionItems.length}
        onOpenReviewed={() => navigateToProjectView("extractionReviewed")}
        paperComments={renderPaperComments(activeExtractionReport?.studyId)}
      />
    );
  }

  function renderExtractionReviewed() {
    return (
      <ReviewedItemsSection
        key={`${selectedProject.id}:extractionReviewed:${activeExtractionTemplate?.id ?? ""}`}
        icon={ClipboardCheck}
        eyebrow="Data extraction"
        title="Submitted Extractions"
        description="Track your submitted extractions through consensus, or reopen a response as a draft and return it to the queue."
        queueLabel="Extraction Queue"
        emptyTitle="No submitted extractions"
        emptyDescription="Reports appear here after you submit data extraction for the active template."
        items={reviewedExtractionItems}
        filterLabel="Consensus status"
        statusFilters={[
          { value: "collecting", label: "Awaiting extractions" },
          { value: "pending", label: "Pending consensus" },
          { value: "finalized", label: "Finalized" }
        ]}
        message={extractionMessage}
        pendingItemId={pendingReopenItem?.phase === "extraction" ? pendingReopenItem.id : ""}
        actionLabel="Return"
        queueView="extraction"
        onOpenQueue={() => navigateToProjectView("extraction")}
        onReturnToQueue={returnExtractionReportToQueue}
      />
    );
  }

  function renderConsensus() {
    return (
      <ConsensusSection
        activeCounts={activeCounts}
        selectedProject={selectedProject}
        currentUser={currentUser}
        consensusMessage={consensusMessage}
        activeExtractionTemplate={activeExtractionTemplate}
        projectExtractionReports={projectExtractionReports}
        extractionResponses={extractionResponses}
        extractionConsensus={extractionConsensus}
        activeExtractionReport={activeExtractionReport}
        projectScreeningStudies={projectScreeningStudies}
        activeExtractionConsensus={activeExtractionConsensus}
        setActiveView={navigateToProjectView}
        setActiveExtractionReportId={setActiveConsensusReportId}
        formatExtractionResponseValue={formatExtractionResponseValue}
        formatAuditTime={formatAuditTime}
        finalizeExtractionConsensus={finalizeExtractionConsensus}
        isFinalizingExtractionConsensus={isFinalizingExtractionConsensus}
        consensusFormValues={consensusFormValues}
        updateConsensusValue={updateConsensusValue}
        toggleConsensusChoice={toggleConsensusChoice}
      />
    );
  }

  function renderRisk() {
    return <RiskSection studiesIncluded={activeCounts.studiesIncluded} />;
  }

  function renderExports() {
    const canExportExtractionCsv = selectedProject.stage === "complete" && Boolean(activeExtractionTemplate?.isActive) && activeCounts.studiesIncluded > 0;
    const availableScreeningStudyIds = new Set(activeScreeningStudies.map((study) => study.id));
    const availableReportIds = new Set(activeFullTextReports.map((report) => report.id));
    const canOpenScreening = canNavigateToProjectView("screening");
    const canOpenFullText = canNavigateToProjectView("fullText");
    const exportUnavailableReasons = [
      ...(selectedProject.stage !== "complete" ? [`The review is currently in ${formatProjectPhase(selectedProject.stage)}; complete the remaining review work.`] : []),
      ...(!activeExtractionTemplate?.isActive ? ["Create an active extraction template."] : []),
      ...(activeCounts.studiesIncluded === 0 ? ["Include at least one study for extraction."] : [])
    ];

    return (
      <ExportsSection
        recordsIdentified={recordsIdentified}
        activeCounts={activeCounts}
        reportsExcludedTotal={reportsExcludedTotal}
        exportConsistency={exportConsistency}
        exportMessage={exportMessage}
        isExportingConsensusCsv={isExportingConsensusCsv}
        canExportExtractionCsv={canExportExtractionCsv}
        exportUnavailableReasons={exportUnavailableReasons}
        exclusionReasons={selectedProject.exclusionReasons}
        canCorrectExclusionReasons={canCorrectExclusionReasons}
        pendingReasonCorrectionReportId={pendingReasonCorrectionReportId}
        reasonCorrectionMessage={reasonCorrectionMessageProjectId === selectedProject.id ? reasonCorrectionMessage : ""}
        onCorrectExclusionReason={correctExclusionReason}
        pendingConsensusReports={pendingConsensusItems.map(({ report }) => ({
          id: report.id,
          title: report.title,
          importItemId: projectScreeningStudies.find((study) => study.id === report.studyId)?.importItemId
        }))}
        onOpenConsensusReport={(reportId) => {
          setActiveConsensusReportId(reportId);
          navigateToProjectView("consensus");
        }}
        canOpenScreeningStudy={(studyId) => canOpenScreening && availableScreeningStudyIds.has(studyId)}
        canOpenReport={(reportId) => canOpenFullText && availableReportIds.has(reportId)}
        onOpenScreeningStudy={(studyId) => {
          setSelectedScreeningStudyId(studyId);
          navigateToProjectView("screening");
        }}
        onOpenReport={(reportId) => {
          setActiveReportId(reportId);
          navigateToProjectView("fullText");
        }}
        downloadConsensusExtractionCsv={downloadConsensusExtractionCsv}
        formatNumber={formatNumber}
      />
    );
  }

  function renderAuditTrail() {
    return (
      <AuditTrailSection
        selectedProject={selectedProject}
        projectEvents={projectEvents}
        pagedProjectEvents={pagedProjectEvents}
        currentAuditPage={currentAuditPage}
        auditPageCount={auditPageCount}
        projectScreeningStudies={projectScreeningStudies}
        projectReportQueue={projectReportQueue}
        formatAuditTime={formatAuditTime}
        formatAuditEntityLabel={(event, project, studies, reports) => formatAuditEntityLabel(event, project, studies, reports, projectDedupCandidates)}
        onOpenOverview={() => setActiveView("projectDashboard")}
        onPreviousPage={() => setAuditPage((page) => Math.max(page - 1, 1))}
        onNextPage={() => setAuditPage((page) => Math.min(page + 1, auditPageCount))}
      />
    );
  }

  function renderSettings() {
    return (
      <SettingsSection
        selectedProject={selectedProject}
        currentUser={currentUser}
        users={users}
        projectSettingsForm={projectSettingsForm}
        projectSettingsMessage={projectSettingsMessage}
        updateProjectSettings={updateProjectSettings}
        onSettingsTitleChange={(value) => updateProjectSettingsForm("title", value)}
        onSettingsOrganizationChange={(value) => updateProjectSettingsForm("organization", value)}
        onSettingsProtocolIdChange={(value) => updateProjectSettingsForm("protocolId", value)}
        onSettingsDueDateChange={(value) => updateProjectSettingsForm("dueDate", value)}
        onSettingsDescriptionChange={(value) => updateProjectSettingsForm("description", value)}
        onSettingsSearchStrategiesChange={(value) => updateProjectSettingsForm("searchStrategies", value)}
        onSettingsBlindModeChange={(value) => updateProjectSettingsForm("blindMode", value)}
        onSettingsAbstractVotesChange={(value) => updateProjectSettingsForm("abstractRequiredVotes", value)}
        onSettingsFullTextVotesChange={(value) => updateProjectSettingsForm("fullTextRequiredVotes", value)}
        onSettingsExtractionVotesChange={(value) => updateProjectSettingsForm("extractionRequiredVotes", value)}
        onSettingsExclusionReasonsTextChange={(value) => updateProjectSettingsForm("exclusionReasonsText", value)}
        onSettingsMaybePolicyChange={(value) => updateProjectSettingsForm("maybePolicy", value)}
        onSettingsRequireSequentialPhasesChange={(value) => updateProjectSettingsForm("requireSequentialPhases", value)}
        teamUserSearch={teamUserSearch}
        setTeamUserSearch={setTeamUserSearch}
        teamUserSearchResults={teamUserSearchResults}
        addExistingUserToProject={addExistingUserToProject}
        inviteForm={inviteForm}
        onInviteNameChange={(value) => setInviteForm((previous) => ({ ...previous, name: value }))}
        onInviteEmailChange={(value) => setInviteForm((previous) => ({ ...previous, email: value }))}
        onInviteTitleChange={(value) => setInviteForm((previous) => ({ ...previous, title: value }))}
        inviteUserToProject={inviteUserToProject}
        teamFeedback={teamFeedback?.projectId === selectedProject.id ? teamFeedback : null}
        toggleProjectOwner={toggleProjectOwner}
        removeUserFromProject={removeUserFromProject}
        teamAddPendingUserId={teamAddPendingUserId}
        teamRolePendingUserId={teamRolePendingUserId}
        teamRemovePendingUserId={teamRemovePendingUserId}
        isInvitingProjectUser={isInvitingProjectUser}
        isSavingProjectSettings={isSavingProjectSettings}
        hasProjectSeedData={hasProjectSeedData}
        deleteProjectMessage={deleteProjectMessage}
        isDeletingProject={isDeletingProject}
        onDeleteProject={deleteCurrentProjectFromSettings}
      />
    );
  }

  function renderNewProject() {
    return (
      <NewProjectSection
        currentUser={currentUser}
        users={users}
        newProjectForm={newProjectForm}
        canCreate={canCreate}
        isCreatingProject={isCreatingProject}
        creationStatus={creationStatus}
        creationSummary={creationSummary}
        onBack={() => setActiveView("dashboard")}
        onSubmit={createProject}
        onTitleChange={(value) => updateNewProjectForm("title", value)}
        onOrganizationChange={(value) => updateNewProjectForm("organization", value)}
        onProtocolIdChange={(value) => updateNewProjectForm("protocolId", value)}
        onDueDateChange={(value) => updateNewProjectForm("dueDate", value)}
        onDescriptionChange={(value) => updateNewProjectForm("description", value)}
        onSearchStrategiesChange={(value) => updateNewProjectForm("searchStrategies", value)}
        onBlindModeChange={(value) => updateNewProjectForm("blindMode", value)}
        onAbstractVotesChange={(value) => updateNewProjectForm("abstractRequiredVotes", value)}
        onFullTextVotesChange={(value) => updateNewProjectForm("fullTextRequiredVotes", value)}
        onExtractionVotesChange={(value) => updateNewProjectForm("extractionRequiredVotes", value)}
        onMaybePolicyChange={(value) => updateNewProjectForm("maybePolicy", value)}
        teamMessage={newProjectTeamMessage}
        memberSearch={newProjectMemberSearch}
        onMemberSearchChange={updateNewProjectMemberSearch}
        memberSearchResults={newProjectMemberSearchResults}
        onAddMember={addExistingMemberToNewProject}
        onRemoveMember={removeMemberFromNewProject}
        inviteDraft={newProjectInviteDraft}
        onInviteNameChange={(value) => setNewProjectInviteDraft((previous) => ({ ...previous, name: value }))}
        onInviteEmailChange={(value) => setNewProjectInviteDraft((previous) => ({ ...previous, email: value }))}
        onInviteTitleChange={(value) => setNewProjectInviteDraft((previous) => ({ ...previous, title: value }))}
        onQueueInvite={queueNewProjectInvite}
        canShowInviteForm={canShowNewProjectInviteForm}
        queuedInvites={queuedNewProjectInvites}
        onRemoveQueuedInvite={removeQueuedNewProjectInvite}
      />
    );
  }

  function renderAbout() {
    return <AboutSection />;
  }

  function renderAdminReviews() {
    return (
      <AdminReviewsSection
        dashboardMessage={dashboardMessage}
        websiteVisitCount={websiteVisitCount}
        websiteVisitCountLoading={websiteVisitCountLoading}
        projects={projects}
        users={accountProfiles}
        formatProjectPhase={formatProjectPhase}
        projectPhaseBadgeTone={projectPhaseBadgeTone}
        formatEuDate={formatEuDate}
        openProject={openProject}
        adminDeleteProject={adminDeleteProject}
      />
    );
  }

  function renderRegisteredUsers() {
    return (
      <RegisteredUsersSection
        users={accountProfiles}
        currentUser={currentUser}
        adminDirectoryMessage={adminDirectoryMessage}
        createUserMessage={adminCreateUserMessage}
        adminResetUserPassword={adminResetUserPassword}
        adminDeleteUser={adminDeleteUser}
        adminChangeUserRole={adminChangeUserRole}
        createUserForm={adminCreateUserForm}
        onCreateUserFormNameChange={(value) => setAdminCreateUserForm((previous) => ({ ...previous, name: value }))}
        onCreateUserFormEmailChange={(value) => setAdminCreateUserForm((previous) => ({ ...previous, email: value }))}
        onCreateUserFormOrganizationChange={(value) => setAdminCreateUserForm((previous) => ({ ...previous, organization: value }))}
        onCreateUserFormTitleChange={(value) => setAdminCreateUserForm((previous) => ({ ...previous, title: value }))}
        onCreateUser={adminCreateUser}
        isCreatingUser={isCreatingAdminUser}
        pendingUserAction={pendingAdminUserAction}
      />
    );
  }

  function renderSystemSettings() {
    return (
      <SystemSettingsSection
        authSettings={authSettings}
        reviewSettings={reviewSettings}
        reviewSettingsForm={reviewSettingsForm}
        authSettingsMessage={authSettingsMessage}
        reviewSettingsMessage={reviewSettingsMessage}
        isUpdatingRegistrationSetting={isUpdatingRegistrationSetting}
        isUpdatingReviewSettings={isUpdatingReviewSettings}
        updateRegistrationSetting={(registrationEnabled) => void updateAuthSetting({ registrationEnabled })}
        updateTransactionalEmailSetting={(transactionalEmailEnabled) => void updateAuthSetting({ transactionalEmailEnabled })}
        onScreeningCheckoutWindowChange={(value) =>
          setReviewSettingsForm((previous) => ({
            ...previous,
            screeningCheckoutWindowMinutes: value
          }))
        }
        onExtractionCheckoutWindowChange={(value) =>
          setReviewSettingsForm((previous) => ({
            ...previous,
            extractionCheckoutWindowMinutes: value
          }))
        }
        onAuditHistoryLimitChange={(value) =>
          setReviewSettingsForm((previous) => ({ ...previous, auditHistoryLimit: value }))
        }
        onPdfUploadMaxSizeMbChange={(value) =>
          setReviewSettingsForm((previous) => ({
            ...previous,
            pdfUploadMaxSizeMb: value
          }))
        }
        updateReviewSettings={updateReviewSettings}
      />
    );
  }

  function renderProfile() {
    return (
      <ProfileSection
        currentUser={currentUser}
        handleLogout={handleLogout}
        isSigningOut={pendingAuthAction === "logout"}
        updateAccount={updateAccount}
        accountForm={accountForm}
        onAccountNameChange={(value) => setAccountForm((previous) => ({ ...previous, name: value }))}
        onAccountOrganizationChange={(value) => setAccountForm((previous) => ({ ...previous, organization: value }))}
        onAccountTitleChange={(value) => setAccountForm((previous) => ({ ...previous, title: value }))}
        onAccountCurrentPasswordChange={(value) => setAccountForm((previous) => ({ ...previous, currentPassword: value }))}
        onAccountNewPasswordChange={(value) => setAccountForm((previous) => ({ ...previous, newPassword: value }))}
        onAccountPaletteChange={(value) => setAccountForm((previous) => ({ ...previous, websitePalette: value }))}
        onAccountThemeChange={(value) =>
          setAccountForm((previous) => ({
            ...previous,
            websiteTheme: value
          }))
        }
        onAccountWidthChange={(value) => setAccountForm((previous) => ({ ...previous, websiteWidth: value }))}
        accountMessage={accountMessage}
        accountMessageTarget={accountMessageTarget}
        pendingAccountAction={pendingAccountAction}
      />
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginShell
        maintenanceEnabled={maintenanceEnabled}
        registrationEnabled={authSettings.registrationEnabled}
        transactionalEmailEnabled={authSettings.transactionalEmailEnabled}
        authNotice={authNotice}
        authMode={authMode}
        loginEmail={loginEmail}
        loginPassword={loginPassword}
        showLoginPassword={showLoginPassword}
        showRegisterPassword={showRegisterPassword}
        loginError={loginError}
        isLoginPending={pendingAuthAction === "login"}
        isRegistrationPending={pendingAuthAction === "register"}
        registerForm={registerForm}
        captchaQuestion={captchaChallenge?.question}
        brandName={BRAND_NAME}
        brandTagline={BRAND_TAGLINE}
        brandLogoAlt={BRAND_LOGO_ALT}
        onSwitchAuthMode={(mode) => { setAuthNotice(""); switchAuthMode(mode); }}
        onLoginSubmit={handleLogin}
        onRegisterSubmit={handleRegistration}
        onLoginEmailChange={setLoginEmail}
        onLoginPasswordChange={setLoginPassword}
        onToggleLoginPassword={toggleLoginPasswordVisibility}
        onToggleRegisterPassword={toggleRegisterPasswordVisibility}
        onRegisterFormChange={updateRegisterForm}
        onRefreshCaptcha={() => loadAuthConfig().catch(() => undefined)}
      />
    );
  }

  if (hasRequestedProject && !canAccessRequestedProject) {
    return (
      <main className="loginShell" aria-busy="true" aria-live="polite">
        <section className="loginPanel authLoadingPanel">
          <div className="brandBlock loginBrand">
            <div className="brandMark brandMarkImage">
              <img src="/icon.svg" alt={BRAND_LOGO_ALT} width={30} height={30} />
            </div>
            <div>
              <strong>{BRAND_NAME}</strong>
              <span>{BRAND_TAGLINE}</span>
            </div>
          </div>
          <div className="authLoadingBody">
            <span className="authLoadingSpinner" aria-hidden="true" />
            <LoadProgress label="Opening review" detail="Checking access and preparing the requested page." showTrack={false} />
          </div>
        </section>
      </main>
    );
  }

  const breadcrumbItems = isProjectView
    ? [
        {
          label: getViewLabel(homeView),
          href: buildPathForState(homeView, selectedProject.id),
          onClick: () => {
            setActiveView("dashboard");
            setIsMobileNavOpen(false);
          }
        },
        {
          label: selectedProject.title,
          href: buildPathForState("projectDashboard", selectedProject.id),
          current: activeView === "projectDashboard",
          onClick:
            activeView === "projectDashboard"
              ? undefined
              : () => {
                  setActiveView("projectDashboard");
                  setIsMobileNavOpen(false);
                }
        },
        ...(activeView === "projectDashboard"
          ? []
          : [
              {
                label: getViewLabel(activeView),
                current: true
              }
            ])
      ]
    : activeView === homeView || activeView === "dashboard"
      ? [
          {
            label: getViewLabel(homeView),
            current: true
          }
        ]
      : [
          {
            label: getViewLabel(homeView),
            href: buildPathForState(homeView, selectedProject.id),
            onClick: () => {
              setActiveView("dashboard");
              setIsMobileNavOpen(false);
            }
          },
          {
            label: getViewLabel(activeView),
            current: true
          }
        ];

  return (
    <StudyDoiEditContext.Provider value={saveStudyDoi}>
    <NavigationProvider projectId={selectedProject.id} homeView={homeView}>
      <AppShell
        pageKey={`${pathname ?? ""}${reviewedFullTextReportId !== null ? `?reportId=${encodeURIComponent(reviewedFullTextReportId)}` : ""}`}
        navigationTarget={pendingRoutePath}
        isSidebarCollapsed={isSidebarCollapsed}
        isMobileNavOpen={isMobileNavOpen}
        brandLogoAlt={BRAND_LOGO_ALT}
        isMainPending={Boolean(pendingRoutePath)}
        mainPendingLabel={pendingRouteLabel}
        currentUser={currentUser}
        breadcrumbItems={breadcrumbItems}
        sidebar={
          <AppSidebar
            brandName={BRAND_NAME}
            brandTagline={BRAND_TAGLINE}
            brandLogoAlt={BRAND_LOGO_ALT}
            isSidebarCollapsed={isSidebarCollapsed}
            isMobileNavOpen={isMobileNavOpen}
            isProjectView={isProjectView}
            activeView={activeView}
            currentUser={currentUser}
            selectedProject={selectedProject}
            globalNavItems={globalNavItems}
            projectNavItems={projectNavItems}
            reviewPhaseNavKeys={reviewPhaseNavKeys}
            exportFailedCount={attentionExportFailedCount}
            attentionItems={navigationAttention}
            getPhaseNavState={getSelectedProjectPhaseNavState}
            canNavigateToProjectView={canNavigateToProjectView}
            onGoDashboard={() => {
              setActiveView("dashboard");
              setIsMobileNavOpen(false);
            }}
            onNavigate={navigateToProjectView}
            onToggleSidebar={() => setIsSidebarCollapsed((collapsed) => !collapsed)}
            onToggleMobileNav={() => setIsMobileNavOpen((open) => !open)}
          />
        }
        onGoDashboard={() => {
          setActiveView("dashboard");
          setIsMobileNavOpen(false);
        }}
        onNavigateProfile={() => {
          setActiveView("profile");
          setIsMobileNavOpen(false);
        }}
        onNavigateAbout={() => {
          setActiveView("about");
          setIsMobileNavOpen(false);
        }}
        onToggleMobileNav={() => setIsMobileNavOpen((open) => !open)}
      >
        {renderActiveView()}
      </AppShell>
      {temporaryPasswordNotices[0] ? (
        <TemporaryPasswordDialog
          key={`${temporaryPasswordNotices[0].email}:${temporaryPasswordNotices[0].password}`}
          notice={temporaryPasswordNotices[0]}
          onAcknowledge={() => setTemporaryPasswordNotices((previous) => previous.slice(1))}
        />
      ) : null}
    </NavigationProvider>
    </StudyDoiEditContext.Provider>
  );
}

function formatNumber(value: number) {
  return numberFormatter.format(value);
}

function isEuDate(value: string) {
  return /^\d{2}-\d{2}-\d{4}$/.test(value);
}

function normalizeEmail(value: string) {
  return value.trim().toLowerCase();
}

function formatEuDate(value: string) {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (isoMatch) {
    return `${isoMatch[3]}-${isoMatch[2]}-${isoMatch[1]}`;
  }
  return value;
}

function formatMaybePolicy(value: "advance_to_full_text" | "conflict" | "third_vote") {
  if (value === "advance_to_full_text") {
    return "Advance to full text";
  }
  if (value === "third_vote") {
    return "Request third vote";
  }
  return "Treat as conflict";
}

function formatProjectPhase(stage: ReviewProject["stage"]) {
  if (stage === "setup" || stage === "import") {
    return "Import";
  }
  if (stage === "screening") {
    return "Screening";
  }
  if (stage === "full_text") {
    return "Full text";
  }
  if (stage === "extraction") {
    return "Data Extraction";
  }
  return "Complete";
}

function projectPhaseBadgeTone(stage: ReviewProject["stage"]): "success" | "warning" | "danger" | "info" | "neutral" {
  if (stage === "setup" || stage === "import") {
    return "warning";
  }
  if (stage === "screening" || stage === "full_text") {
    return "info";
  }
  if (stage === "extraction" || stage === "complete") {
    return "success";
  }
  return "neutral";
}

function projectPhaseStatusTone(stage: ReviewProject["stage"]): "secure" | "info" | "warning" | "danger" {
  if (stage === "setup" || stage === "import") {
    return "warning";
  }
  if (stage === "extraction" || stage === "complete") {
    return "secure";
  }
  return "info";
}

function getProjectPhaseIndex(stage: ReviewProject["stage"]) {
  if (stage === "setup" || stage === "import") {
    return 0;
  }
  if (stage === "screening") {
    return 1;
  }
  if (stage === "full_text") {
    return 2;
  }
  if (stage === "extraction") {
    return 3;
  }
  return 4;
}

function getProjectPhaseAccessView(view: ViewKey): ViewKey {
  if (view === "screeningReviewed" || view === "screeningConflicts") {
    return "screening";
  }
  if (view === "fullTextReviewed" || view === "fullTextConflicts" || view === "pdfUpload") {
    return "fullText";
  }
  if (view === "extractionReviewed") {
    return "extraction";
  }
  return view;
}

function getPhaseNavState(key: ViewKey, stage: ReviewProject["stage"]): PhaseNavState | null {
  const navPhaseIndex: Partial<Record<ViewKey, number>> = {
    imports: 0,
    dedup: 1,
    screening: 1,
    fullText: 2,
    extraction: 3,
    consensus: 3
  };
  const phaseIndex = navPhaseIndex[key];
  if (phaseIndex === undefined) {
    return null;
  }

  const currentIndex = getProjectPhaseIndex(stage);
  if (phaseIndex < currentIndex) {
    return "done";
  }
  if (phaseIndex === currentIndex) {
    return "current";
  }
  return "pending";
}

function getWorkflowStepState(key: ViewKey, stage: ReviewProject["stage"]) {
  const phaseState = getPhaseNavState(key, stage);
  if (phaseState === "done") {
    return "complete";
  }
  if (phaseState === "current") {
    return "active";
  }
  return "pending";
}

function getProjectUserStats(
  project: ReviewProject,
  users: WorkspaceUser[],
  imports: ImportBatch[],
  decisions: Decision[],
  reports: Report[],
  extractionResponses: ExtractionResponse[],
  dedupCandidates: DedupCandidate[]
): ProjectUserStats[] {
  const memberIds = new Set([project.ownerId, ...project.ownerIds, ...project.memberIds]);
  const projectImports = imports.filter((batch) => batch.projectId === project.id);
  const projectReports = reports.filter((report) => report.projectId === project.id);
  const projectDedupCandidates = dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === project.id);
  return users
    .filter((user) => memberIds.has(user.id))
    .map((user) => {
      const uploadedPdf = projectReports.filter((report) => report.uploadedByUserId === user.id).length;
      const importedRecords = projectImports
        .filter((batch) => batch.uploadedByUserId === user.id || (!batch.uploadedByUserId && batch.uploadedBy === user.name))
        .reduce((total, batch) => total + batch.records, 0);
      const duplicatePairsResolved = projectDedupCandidates.filter(
        (candidate) =>
          candidate.resolvedByUserId === user.id &&
          (candidate.status === "confirmed" || candidate.status === "rejected" || candidate.status === "auto_confirmed")
      ).length;
      return {
        user,
        importedRecords,
        duplicatePairsResolved,
        screened: countCurrentDecisions(decisions, project.id, user.id, "title_abstract"),
        uploadedPdf,
        fullTextReviews: countCurrentDecisions(decisions, project.id, user.id, "full_text"),
        extractions: extractionResponses.filter(
          (response) => response.projectId === project.id && response.userId === user.id && response.isSubmitted
        ).length
      };
    });
}

function countCurrentDecisions(decisions: Decision[], projectId: string, userId: string, stage: Decision["stage"]) {
  return decisions.filter(
    (decision) => decision.projectId === projectId && decision.userId === userId && decision.stage === stage && decision.isCurrent
  ).length;
}

function formatDecision(value: DecisionValue) {
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatStudySubtitle(study: Study) {
  const authors = study.authors.length > 0 ? formatAuthorList(study.authors) : "No authors parsed";
  const year = study.year > 0 ? study.year : "Year needs review";
  return `${authors} · ${study.journal || "Journal missing"} · ${year}`;
}

function countFilledExtractionFields(values: Record<string, ExtractionResponseValue>) {
  return Object.values(values).filter((value) => {
    if (Array.isArray(value)) {
      return value.length > 0;
    }
    return value.trim().length > 0;
  }).length;
}

function formatConflictStage(stage: WorkflowConflict["stage"]) {
  return stage === "full_text" ? "Full text" : "Title/abstract";
}

function formatConflictResolutionHint(requiredVotes: number) {
  return `A conflict remains only while Include and Exclude are tied or neither side has reached ${requiredVotes} required vote${requiredVotes === 1 ? "" : "s"}.`;
}

function formatAuditEntityLabel(
  event: WorkflowEvent,
  project: ReviewProject,
  studies: Study[],
  reports: Report[],
  candidates: DedupCandidate[] = []
) {
  const pair = candidates.find((candidate) => candidate.id === event.entity);
  if (pair) {
    return `Article #${pair.recordA.importItemId ?? pair.recordA.id} ↔ Article #${pair.recordB.importItemId ?? pair.recordB.id}`;
  }

  const study = studies.find((candidate) => candidate.id === event.entity);
  if (study) {
    return study.title;
  }

  const report = reports.find((candidate) => candidate.id === event.entity);
  if (report) {
    return report.title;
  }

  if (event.entity === project.id) {
    return project.title;
  }

  return event.entity;
}

function formatAuditTime(value: string) {
  const parsedTime = Date.parse(value);
  if (Number.isNaN(parsedTime)) {
    return value;
  }

  return new Date(parsedTime).toLocaleString();
}

function decisionTone(value: DecisionValue): "success" | "warning" | "danger" | "info" | "neutral" {
  if (value === "include") {
    return "success";
  }
  if (value === "exclude") {
    return "danger";
  }
  if (value === "maybe") {
    return "warning";
  }
  return "neutral";
}
