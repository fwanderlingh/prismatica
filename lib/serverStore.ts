import crypto from "crypto";
import { assertEmailConfigured, getEmailConfigurationStatus, sendAccountEmail, type AccountEmailPurpose } from "./transactionalEmail";
import { groupByKey } from "./collectionIndexes";
import type { LoadProgress } from "./loadProgress";
import { runPostgresStateIo } from "./postgresState";
import { getPostgresProjectAccess, getPostgresProjectReports } from "./postgresProjectAccess";
import fs from "fs";
import path from "path";
import { isDeepStrictEqual, promisify } from "util";
import { normalizeAuditHistoryLimit } from "./auditHistory";
import { defaultNotificationDurationSeconds, isNotificationDurationSeconds, normalizeNotificationDurationSeconds } from "./notificationPreferences";
import { restorePostgresEmailToken, updatePostgresEmailAccount, type EmailAccount } from "./postgresAccountEmail";
import type { AuthSessionPayload, AppAuthSettings, AppReviewSettings, AppMutationPayload, AppStatePayload, ProfileUpdatePayload, PublicAuthConfigPayload } from "./apiTypes";
import { readProfileCredentials, updatePostgresProfile, type ProfileChanges } from "./postgresProfile";
import { createPdfStorageAdapter } from "./pdfStorage";
import { acknowledgePdfDeletion, claimPdfDeletions, pdfDeletionJob, pdfDeletionTarget, type PdfDeletionJob } from "./pdfDeletionQueue";
import { fetchPublicPdf, RemotePdfSizeError } from "./remotePdf";
import { collectStorageInfo } from "./storageInfo";
import { getInfrastructureInfo } from "./infrastructure";
import { getLatestDatabaseBackup, openDatabaseBackup, startDatabaseBackup } from "./databaseBackup";
import { getActiveTitleAbstractStudies, getSequentialProjectStage } from "./workflowSelectors";
import { formatAuthorList } from "./reviewDisplay";
import {
  type AppUser,
  type Decision,
  type DedupCandidate,
  type ExtractionConsensus,
  type ExtractionFieldType,
  type ExtractionResponse,
  type ExtractionResponseValue,
  type ExtractionTemplate,
  type ExtractionTemplateField,
  type ImportBatch,
  type PaperComment,
  type ProjectWorkflowConflict,
  type Report,
  type ReviewProject,
  type Study,
  type WorkflowEvent,
  type WorkspaceUser,
  type WebsitePalette,
  reviewProjects
} from "./prismaData";
import { evaluateStage, type DecisionValue } from "./workflow";

type AccountEmailToken = { hash: string; expiresAt: number; passwordHash: string; issuedAt: number };

export type StoredEmailAuth = {
  verificationRequired?: boolean;
  verifiedAt?: string;
  sessionVersion?: string;
  verification?: AccountEmailToken;
  "password-reset"?: AccountEmailToken;
};

type StoredUser = AppUser & {
  emailAuth?: StoredEmailAuth;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
  updatedAt: string;
};

type PersistedState = {
  version: 1;
  authSettings: AppAuthSettings;
  reviewSettings: AppReviewSettings;
  users: StoredUser[];
  projects: ReviewProject[];
  imports: ImportBatch[];
  studies: Study[];
  reports: Report[];
  extractionTemplates: ExtractionTemplate[];
  extractionResponses: ExtractionResponse[];
  extractionConsensus: ExtractionConsensus[];
  decisions: Decision[];
  screeningCheckouts: ScreeningCheckout[];
  events: WorkflowEvent[];
  dedupCandidates: DedupCandidate[];
  pendingPdfDeletions?: PdfDeletionJob[];
};

type StorageSnapshot = Partial<PersistedState>;
const readOnlyWorkspaceStates = new WeakSet<PersistedState>();

type ScreeningCheckout = {
  projectId: string;
  stage: "title_abstract" | "full_text" | "extraction";
  checkoutId?: string;
  studyId?: string;
  reportId?: string;
  templateId?: string;
  userId: string;
  checkedOutAt: string;
  expiresAt: string;
};

type CaptchaPayload = {
  answer: number;
  expiresAt: number;
  nonce: string;
};

type WebsiteTheme = "light" | "dark" | "system";

const defaultScreeningCheckoutWindowMinutes = 60;
const defaultExtractionCheckoutWindowMinutes = 120;

type NewProjectInput = {
  title?: string;
  organization?: string;
  protocolId?: string;
  description?: string;
  searchStrategies?: string;
  dueDate?: string;
  blindMode?: boolean;
  abstractRequiredVotes?: number;
  fullTextRequiredVotes?: number;
  extractionRequiredVotes?: number;
  exclusionReasons?: string[];
  maybePolicy?: ReviewProject["maybePolicy"];
  requireSequentialPhases?: boolean;
  memberIds?: string[];
};

type UpdateProjectInput = Omit<NewProjectInput, "memberIds">;

type ExtractionTemplateInput = {
  title?: string;
  fields?: Array<{
    id?: string;
    title?: string;
    type?: string;
    options?: string[];
  }>;
};

type ExtractionResponseInput = {
  templateId?: string;
  reportId?: string;
  studyId?: string;
  values?: Record<string, unknown>;
};

type ExtractionConsensusInput = {
  templateId?: string;
  reportId?: string;
  studyId?: string;
  resolvedValues?: Record<string, unknown>;
};

type ParsedCitation = {
  title: string;
  abstract: string;
  authors: string[];
  journal: string;
  year: number;
  doi: string;
  keywords: string[];
  pdfUrl: string;
  rawCitation: string;
  warnings: string[];
};

const demoUserIds = new Set(["user-rivera", "user-chen", "user-patel", "user-okafor"]);
const adminUserId = "admin-root";
const captchaTtlMs = 10 * 60 * 1000;
const defaultPdfUploadMaxSizeMb = 50;
const pdfRetrievalTimeoutMs = 15_000;
const pdfRetrievalConcurrency = 3;

export class ApiError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function dataFilePath() {
  if (process.env.PRISMATICA_DATA_FILE) {
    return path.resolve(/*turbopackIgnore: true*/ process.env.PRISMATICA_DATA_FILE);
  }
  return path.join(process.cwd(), "data", "prismatica-state.json");
}

function usePostgresStateStore() {
  return (process.env.PRISMATICA_STORAGE_MODE ?? "").toLowerCase() === "postgres";
}

function readStateFromJsonFile(filePath: string): Partial<PersistedState> | null {
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as Partial<PersistedState>;
}

const pdfStorage = createPdfStorageAdapter({ dataFilePath });

function defaultAuthSettings(): AppAuthSettings {
  return {
    registrationEnabled: process.env.PRISMATICA_REGISTRATION_ENABLED?.toLowerCase() === "false" ? false : true,
    transactionalEmailEnabled: false,
  };
}

function defaultReviewSettings(): AppReviewSettings {
  return {
    notificationDurationSeconds: defaultNotificationDurationSeconds,
    screeningCheckoutWindowMinutes: defaultScreeningCheckoutWindowMinutes,
    extractionCheckoutWindowMinutes: defaultExtractionCheckoutWindowMinutes,
    pdfUploadMaxSizeMb: defaultPdfUploadMaxSizeMb,
    auditHistoryLimit: 100
  };
}

function normalizeAuthSettings(settings: Partial<AppAuthSettings> | undefined): AppAuthSettings {
  const defaults = defaultAuthSettings();
  return {
    ...defaults,
    registrationEnabled: typeof settings?.registrationEnabled === "boolean" ? settings.registrationEnabled : defaults.registrationEnabled,
    transactionalEmailEnabled: settings?.transactionalEmailEnabled === true
  };
}

function normalizeReviewSettings(settings: Partial<AppReviewSettings> | undefined): AppReviewSettings {
  const defaults = defaultReviewSettings();
  return {
    ...defaults,
    screeningCheckoutWindowMinutes: clampCheckoutWindowMinutes(
      settings?.screeningCheckoutWindowMinutes,
      defaults.screeningCheckoutWindowMinutes
    ),
    extractionCheckoutWindowMinutes: clampCheckoutWindowMinutes(
      settings?.extractionCheckoutWindowMinutes,
      defaults.extractionCheckoutWindowMinutes
    ),
    pdfUploadMaxSizeMb: clampPdfUploadMaxSizeMb(settings?.pdfUploadMaxSizeMb, defaults.pdfUploadMaxSizeMb),
    notificationDurationSeconds: normalizeNotificationDurationSeconds(settings?.notificationDurationSeconds),
    auditHistoryLimit: normalizeAuditHistoryLimit(settings?.auditHistoryLimit)
  };
}

function clampCheckoutWindowMinutes(value: unknown, fallback: number) {
  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.max(1, Math.min(600, Math.round(numericValue)));
}

function clampPdfUploadMaxSizeMb(value: unknown, fallback: number) {
  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.max(1, Math.min(500, Math.round(numericValue)));
}

function pdfUploadMaxSizeBytes(settings: AppReviewSettings) {
  return settings.pdfUploadMaxSizeMb * 1024 * 1024;
}

function normalizeExclusionReasons(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const uniqueReasons = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    uniqueReasons.add(trimmed);
  }
  return Array.from(uniqueReasons);
}

function normalizeWebsiteTheme(theme: unknown): WebsiteTheme {
  return theme === "light" || theme === "dark" ? theme : "system";
}

function normalizeWebsitePalette(palette: unknown): WebsitePalette {
  return palette === "coffee" ? "coffee" : "teal";
}

function normalizeWebsiteWidth(width: unknown): "full" | "limited" {
  return width === "limited" ? "limited" : "full";
}

function createSeedState(): PersistedState {
  return {
    version: 1,
    authSettings: defaultAuthSettings(),
    reviewSettings: defaultReviewSettings(),
    users: ensureAdminUser([], new Date().toISOString()),
    projects: [],
    imports: [],
    studies: [],
    reports: [],
    extractionTemplates: [],
    extractionResponses: [],
    extractionConsensus: [],
    decisions: [],
    screeningCheckouts: [],
    events: [],
    dedupCandidates: []
  };
}

function hasUnmaterializedLegacyImports(snapshot: Partial<PersistedState>) {
  return (snapshot.imports ?? []).some(
    (batch) => batch.records > 0 &&
      !(snapshot.studies ?? []).some((study) => study.projectId === batch.projectId && study.importBatchId === batch.id)
  );
}

async function readPostgresState(): Promise<PersistedState> {
  const snapshot = await runPostgresStateIo<StorageSnapshot | null>("read");
  if (!snapshot) {
    const fallbackState = readStateFromJsonFile(dataFilePath());
    const seededState = fallbackState ? normalizeState(fallbackState) : createSeedState();
    // A concurrent first request may have already initialized this database.
    const result = await runPostgresStateIo<{ updated: boolean }>("seed-if-empty", seededState);
    if (!result.updated) {
      const current = await runPostgresStateIo<StorageSnapshot | null>("read");
      if (current) return normalizeState(current, false);
      throw new ApiError("The workspace could not be initialized. Please try again.", 409);
    }
    return seededState;
  }

  return normalizeState(snapshot, false);
}

// Keep local read-modify-write operations synchronous until the file has been replaced.
function readFileState(): PersistedState {
  const filePath = dataFilePath();
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
    const seedState = createSeedState();
    writeJsonState(seedState);
    return seedState;
  }

  const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as Partial<PersistedState>;
  if (parsed.pendingPdfDeletions?.length) schedulePdfDeletionRetry();
  const normalized = normalizeState(parsed);
  if (JSON.stringify(parsed) !== JSON.stringify(normalized)) writeJsonState(normalized);
  return normalized;
}

// The local backend has one JSON file. Authentication needs only its account
// fields, so do not rebuild workflows or overwrite the unrelated review data.
function readFileAccounts() {
  const snapshot = readStateFromJsonFile(dataFilePath());
  if (!snapshot) {
    const seed = createSeedState();
    writeJsonState(seed);
    return seed;
  }
  const users = ensureAdminUser(normalizeUsers(snapshot), new Date().toISOString());
  const accounts = { ...snapshot, users, authSettings: normalizeAuthSettings(snapshot.authSettings) };
  if (!isDeepStrictEqual(snapshot.users, users)) writeJsonState(accounts);
  return accounts;
}

// A fresh database can seed its administrator without reading review tables.
// Only a pre-existing JSON or legacy blob store needs the one-time full import.
async function initializePostgresAuth() {
  const initialized = await runPostgresStateIo<{ importLegacy: boolean; snapshot?: StorageSnapshot }>("initialize-auth", {
    admin: ensureAdminUser([], new Date().toISOString())[0],
    authSettings: defaultAuthSettings(),
    excludedUserIds: [...demoUserIds],
    hasJsonFile: fs.existsSync(/*turbopackIgnore: true*/ dataFilePath())
  });
  if (!initialized.importLegacy) return;
  const legacy = initialized.snapshot ?? readStateFromJsonFile(dataFilePath());
  if (!legacy) throw new Error("The legacy account store is unavailable.");
  const result = await runPostgresStateIo<{ updated: boolean }>("seed-if-empty", normalizeState(legacy));
  if (!result.updated) {
    const current = await runPostgresStateIo<RegistrationState>("read-registration-state", { excludedUserIds: [...demoUserIds] });
    if (!current.ready) throw new ApiError("Account setup is still in progress. Please try again.", 503);
  }
}

type RegistrationState = AppAuthSettings & { ready: boolean; userCount: number };

async function readInitializedAccount<T extends { ready: boolean }>(read: () => Promise<T>): Promise<T> {
  let result = await read();
  if (!result.ready) {
    await initializePostgresAuth();
    result = await read();
  }
  if (!result.ready) throw new Error("Account initialization failed.");
  return result;
}

function readRegistrationState() {
  return readInitializedAccount(() => runPostgresStateIo<RegistrationState>("read-registration-state", { excludedUserIds: [...demoUserIds] }));
}

async function readWorkspaceState(userId: string, attempts = 3): Promise<PersistedState> {
  if (!usePostgresStateStore()) return readFileState();
  const result = await runPostgresStateIo("read-workspace-state", { userId, excludedUserIds: [...demoUserIds] }) as {
    ready: boolean;
    state: StorageSnapshot | null;
    formerContributorIds?: string[];
  };
  if (!result.ready) return readPostgresState();
  if (!result.state) throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  if (hasUnmaterializedLegacyImports(result.state)) {
    if (!attempts) throw new ApiError("Legacy imports changed during setup. Please try again.", 409);
    // Materialize each old batch under the same revision check as normal edits.
    // Always return the committed IDs, including when another request won.
    const { imports = [], studies = [] } = result.state;
    const pending = imports.filter(batch => batch.records > 0 &&
      !studies.some(study => study.projectId === batch.projectId && study.importBatchId === batch.id));
    for (const projectId of new Set(pending.map(batch => batch.projectId))) {
      const edit = await beginProjectEdit(userId, projectId);
      if (edit.legacy) await edit.commit();
    }
    return readWorkspaceState(userId, attempts - 1);
  }
  const state = normalizeState(result.state, false, { formerContributorIds: result.formerContributorIds });
  readOnlyWorkspaceStates.add(state);
  return state;
}

type ManagementRequest = {
  kind: "auth-settings" | "review-settings" | "create-user" | "reset-password" | "delete-user" |
    "create-project" | "delete-project" | "team";
  userId: string;
  projectId?: string;
  targetUserId?: string;
  memberIds?: string[];
  email?: string;
};

async function readManagement(request: ManagementRequest, authenticatedVersion?: string) {
  const snapshot = await runPostgresStateIo<{
    state: StorageSnapshot;
    expected: { users: Record<string, string>; projects: Record<string, string> };
    sessionVersion: string;
    userCount: number;
  }>("read-management-state", request);
  if (authenticatedVersion !== undefined && snapshot.sessionVersion !== authenticatedVersion) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }
  const state = normalizeState(snapshot.state, false, {});
  readOnlyWorkspaceStates.add(state);
  return { ...snapshot, state, request };
}

async function saveManagement(
  snapshot: Awaited<ReturnType<typeof readManagement>> | undefined,
  state: PersistedState,
  changes: {
    authSettings?: AppAuthSettings;
    reviewSettings?: AppReviewSettings;
    user?: StoredUser;
    project?: ReviewProject;
    projects?: ReviewProject[];
    deletedProjectIds?: string[];
  } = {}
) {
  if (!snapshot) {
    await writeState(state);
    return state;
  }
  const { request, expected, sessionVersion } = snapshot;
  const result = await runPostgresStateIo<{
    updated: boolean; status?: number; error?: string;
    workspace?: { state: StorageSnapshot; formerContributorIds: string[] };
  }>("write-management", {
    ...request, ...changes, expected, sessionVersion, excludedUserIds: [...demoUserIds], events: state.events.slice().reverse()
  });
  if (!result.updated) {
    throw new ApiError(result.error ?? "The account or review changed while saving. Refresh the page and try again.", result.status ?? 409);
  }
  // Management screens expect all accessible reviews, never the limited preflight data.
  if (result.workspace) {
    const { state: workspace, formerContributorIds } = result.workspace;
    return normalizeState(workspace, false, { formerContributorIds });
  }
  return readWorkspaceState(request.userId);
}

async function writeState(state: PersistedState, replacedPdf?: PdfDeletionJob) {
  if (readOnlyWorkspaceStates.has(state)) throw new Error("Cannot write a read-only workspace snapshot.");
  if (usePostgresStateStore()) throw new Error("PostgreSQL saves require an explicit transaction.");
  if (replacedPdf) (state.pendingPdfDeletions ??= []).push(replacedPdf);
  writeJsonState(state);
}

function writeJsonState(state: Partial<PersistedState>) {
  const filePath = dataFilePath();
  fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(/*turbopackIgnore: true*/ tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(/*turbopackIgnore: true*/ tempPath, filePath);
}

function changedReviewItems<T extends { id: string }>(before: T[], after: T[]) {
  const previous = new Map(before.map((item) => [item.id, item]));
  const nextIds = new Set(after.map((item) => item.id));
  return {
    upserts: after.filter((item) => !isDeepStrictEqual(previous.get(item.id), item)),
    deleteIds: before.filter((item) => !nextIds.has(item.id)).map((item) => item.id)
  };
}

// Routes pass the verified cookie version through to the project snapshot.
// Server-side callers that only have an account ID bind to the first read.
type ProjectActor = string | { id: string; version: string };

function projectIdentity(actor: ProjectActor) {
  return typeof actor === "string" ? { id: actor, version: undefined } : actor;
}

function readFileProjectState(actor: ProjectActor) {
  const state = readFileState();
  const { id, version } = projectIdentity(actor);
  if (version !== undefined && (getUser(state, id)?.emailAuth?.sessionVersion ?? "") !== version) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }
  return state;
}

// A project snapshot has a restricted team directory. Keep only the original
// collections that a command can change, and send the database just the delta.
async function beginProjectEdit(
  userId: string, projectId: string, mode: "screening" | "project" | "settings" = "project", sessionVersion?: string
) {
  const snapshot = await runPostgresStateIo("read-screening-state", {
    userId, projectId, sessionVersion, excludedUserIds: [...demoUserIds]
  }) as {
    state: StorageSnapshot | null;
    revision: string;
    sessionVersion?: string;
    formerContributorIds?: string[];
    status?: number;
    error?: string;
  };
  if (!snapshot.state) throw new ApiError(snapshot.error ?? "The review is no longer available. Refresh the page to continue.", snapshot.status ?? 404);
  // A project snapshot has a restricted team directory. Never synthesize a
  // missing administrator or use this snapshot for a full-state replacement.
  const state = normalizeState(snapshot.state, false, { formerContributorIds: snapshot.formerContributorIds });
  readOnlyWorkspaceStates.add(state);
  const user = getUser(state, userId);
  const currentVersion = snapshot.sessionVersion ?? user?.emailAuth?.sessionVersion ?? "";
  if (!user || (sessionVersion !== undefined && currentVersion !== sessionVersion)) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const legacy = hasUnmaterializedLegacyImports(snapshot.state);
  const rows = <T extends { projectId?: string }>(items: T[]) => items.filter(item => item.projectId === projectId);
  const pairs = () => state.dedupCandidates.filter(item => getDedupCandidateProjectId(item) === projectId);
  const before = structuredClone({
    project: getProject(state, projectId),
    studies: rows(state.studies),
    reports: rows(state.reports),
    decisions: rows(state.decisions),
    extractionConsensus: rows(state.extractionConsensus),
    screeningCheckouts: rows(state.screeningCheckouts),
    extra: mode === "screening" && !legacy ? undefined : {
      imports: rows(state.imports), dedupCandidates: pairs(),
      extractionTemplates: rows(state.extractionTemplates), extractionResponses: rows(state.extractionResponses)
    }
  });
  if (legacy) {
    // normalizeState creates placeholder studies for old count-only batches.
    // They were not in PostgreSQL yet, so include them in the insert set.
    const stored = new Set(snapshot.state.studies?.map(study => study.id));
    before.studies = before.studies.filter(study => stored.has(study.id));
    before.project = snapshot.state.projects?.find(project => project.id === projectId);
    syncDedupCandidatesForProject(state, projectId);
    resyncProjectWorkflowState(state, requireProjectMember(state, projectId, userId));
  }
  const oldEventIds = new Set(state.events.map(event => event.id));

  async function commit(replacedPdf?: PdfDeletionJob) {
    const project = getProject(state, projectId);
    const screeningCheckouts = rows(state.screeningCheckouts);
    const changes = {
      studies: changedReviewItems(before.studies, rows(state.studies)),
      reports: changedReviewItems(before.reports, rows(state.reports)),
      decisions: changedReviewItems(before.decisions, rows(state.decisions)),
      extractionConsensus: changedReviewItems(before.extractionConsensus, rows(state.extractionConsensus)),
      ...(before.extra && {
        imports: changedReviewItems(before.extra.imports, rows(state.imports)),
        dedupCandidates: changedReviewItems(before.extra.dedupCandidates, pairs()),
        extractionTemplates: changedReviewItems(before.extra.extractionTemplates, rows(state.extractionTemplates)),
        extractionResponses: changedReviewItems(before.extra.extractionResponses, rows(state.extractionResponses))
      })
    };
    const result = await runPostgresStateIo<{ updated: boolean; status?: number; error?: string }>("write-screening-patch", {
      userId, projectId, revision: snapshot.revision, sessionVersion: currentVersion,
      project: isDeepStrictEqual(before.project, project) ? undefined : project,
      updateSettings: mode === "settings",
      changes, screeningCheckouts, checkoutsChanged: !isDeepStrictEqual(before.screeningCheckouts, screeningCheckouts),
      events: state.events.filter(event => !oldEventIds.has(event.id)).reverse(),
      replacedPdf
    });
    if (result.status) throw new ApiError(result.error ?? "You no longer have access to this review.", result.status);
    return result.updated;
  }
  return { state, version: currentVersion, commit, legacy };
}

async function saveProjectEdit(edit: Awaited<ReturnType<typeof beginProjectEdit>> | undefined, state: PersistedState, replacedPdf?: PdfDeletionJob) {
  if (!edit) return writeState(state, replacedPdf);
  // An upload or export may have external side effects. Never repeat it on conflict.
  if (!await edit.commit(replacedPdf)) throw new ApiError("The review changed while saving. Refresh the page and try again.", 409);
}

function projectPayload(state: PersistedState, userId: string, projectId: string): AppMutationPayload {
  const payload = buildPayload(state, userId);
  return usePostgresStateStore() ? { ...payload, projectScopeId: projectId } : payload;
}

async function withReviewMutation(
  actor: ProjectActor,
  projectId: string,
  mutate: (state: PersistedState, userId: string) => AppMutationPayload
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  if (!usePostgresStateStore()) {
    const state = readFileProjectState(actor);
    const payload = mutate(state, userId);
    await writeState(state);
    return payload;
  }

  let sessionVersion = version;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // Recompute the decision and all derived workflow data after any conflict.
    const edit = await beginProjectEdit(userId, projectId, "screening", sessionVersion);
    sessionVersion ??= edit.version;
    const payload = mutate(edit.state, userId);
    if (await edit.commit()) return { ...payload, projectScopeId: projectId };
  }
  throw new ApiError("The review changed while saving. Please try your choice again.", 409);
}

async function persistImportBatchForUser(
  userId: string,
  projectId: string,
  prepared: { batch: ImportBatch; studies: Study[]; reports: Report[]; fileWarnings: string[] },
  sessionVersion?: string
): Promise<PersistedState> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snapshot = usePostgresStateStore()
      ? await runPostgresStateIo<{
          state: StorageSnapshot | null; revision: string; sessionVersion?: string;
          formerContributorIds?: string[]; status?: number; error?: string;
        }>("read-import-state", { projectId, userId, sessionVersion, excludedUserIds: [...demoUserIds] })
      : null;
    if (snapshot && !snapshot.state) {
      throw new ApiError(snapshot.error ?? "The review is no longer available. Refresh the page to continue.", snapshot.status ?? 409);
    }
    // File mode saves this fresh snapshot synchronously. PostgreSQL verifies its revision on commit.
    const state = snapshot?.state ? normalizeState(snapshot.state, false, { formerContributorIds: snapshot.formerContributorIds }) : readFileState();
    const currentUser = getUser(state, userId);
    if (!currentUser) {
      throw new ApiError("Your session is no longer valid. Sign in again.", 401);
    }
    const project = requireProjectMember(state, projectId, userId);
    const nextImportItemId = getNextImportItemId(state, projectId);
    const studies = prepared.studies.map((study, index) => ({ ...study, importItemId: nextImportItemId + index }));
    const parserWarningMessages = [...buildImportWarningMessages(studies), ...prepared.fileWarnings];
    const batch: ImportBatch = {
      ...prepared.batch,
      uploadedBy: currentUser.name,
      parserWarningMessages,
      parserWarnings: parserWarningMessages.length,
      status: parserWarningMessages.length > 0 ? "needs_review" : "parsed"
    };
    state.imports.unshift(batch);
    state.studies.unshift(...studies);
    state.reports.unshift(...prepared.reports);
    syncDedupCandidatesForProject(state, projectId);
    const updatedProject: ReviewProject = {
      ...project,
      status: project.status === "draft" ? "active" : project.status,
      stage: batch.records > 0 ? "screening" : project.stage === "setup" ? "import" : project.stage,
      recordsTotal: project.recordsTotal + batch.records,
      updatedAt: toEuToday(),
      lastEvent: `Imported ${batch.filename}`
    };
    state.projects = state.projects.map((candidate) => candidate.id === projectId ? updatedProject : candidate);
    const pdfSummary = (batch.pdfLinks ?? 0) > 0
      ? `; retrieved ${batch.pdfsRetrieved ?? 0} of ${batch.pdfLinks ?? 0} linked PDFs`
      : "";
    appendEvent(state, currentUser.name, `Imported ${batch.records} records from ${batch.filename}${pdfSummary}`, projectId, currentUser.id);

    if (!snapshot) {
      await writeState(state);
      return state;
    }
    const result = await runPostgresStateIo("write-import-batch", {
      userId,
      projectId,
      revision: snapshot.revision,
      sessionVersion: snapshot.sessionVersion ?? sessionVersion,
      project: updatedProject,
      batch,
      studies,
      reports: prepared.reports,
      dedupCandidates: state.dedupCandidates.filter((candidate) => isDedupCandidateForProject(candidate, projectId)),
      event: state.events[0]
    }) as { updated: boolean; status?: number; error?: string };
    if (result.updated) {
      return state;
    }
    if (result.status) {
      throw new ApiError(result.error ?? "You no longer have access to this review.", result.status);
    }
    // Another database writer changed this review before the transaction locked
    // it. Re-read and rebuild import IDs and dedup candidates before retrying.
  }
  throw new ApiError("The review changed while saving this import. Please try again.", 409);
}

function assignImportItemIds(studies: Study[]): Study[] {
  const countByProject = new Map<string, Map<number, number>>();

  for (const study of studies) {
    if (!study.projectId || !Number.isInteger(study.importItemId) || (study.importItemId ?? 0) <= 0) {
      continue;
    }
    const counts = countByProject.get(study.projectId) ?? new Map<number, number>();
    counts.set(study.importItemId as number, (counts.get(study.importItemId as number) ?? 0) + 1);
    countByProject.set(study.projectId, counts);
  }

  const consumedByProject = new Map<string, Set<number>>();
  const nextByProject = new Map<string, number>();

  for (const [projectId, counts] of countByProject.entries()) {
    const maxUsed = counts.size > 0 ? Math.max(...counts.keys()) : 0;
    nextByProject.set(projectId, maxUsed + 1);
  }

  return studies.map((study) => {
    if (!study.projectId) {
      return study;
    }

    const consumed = consumedByProject.get(study.projectId) ?? new Set<number>();
    consumedByProject.set(study.projectId, consumed);

    const currentImportItemId = Number.isInteger(study.importItemId) && (study.importItemId ?? 0) > 0 ? (study.importItemId as number) : 0;
    const counts = countByProject.get(study.projectId) ?? new Map<number, number>();
    let importItemId = currentImportItemId;

    const canKeepCurrent = importItemId > 0 && (counts.get(importItemId) ?? 0) > 0 && !consumed.has(importItemId);

    if (!canKeepCurrent) {
      let next = nextByProject.get(study.projectId) ?? 1;
      while (consumed.has(next) || counts.has(next)) {
        next += 1;
      }
      importItemId = next;
      nextByProject.set(study.projectId, next + 1);
    }

    consumed.add(importItemId);

    if (currentImportItemId === importItemId) {
      return study;
    }

    return {
      ...study,
      importItemId
    };
  });
}

function getNextImportItemId(state: PersistedState, projectId: string) {
  const maxId = state.studies
    .filter((study) => study.projectId === projectId)
    .reduce((maxValue, study) => Math.max(maxValue, Number.isInteger(study.importItemId) ? (study.importItemId as number) : 0), 0);
  return maxId + 1;
}

function migrateLegacyPaperComments(studies: Study[], decisions: Decision[], users: Array<Pick<AppUser, "id" | "name">>): Study[] {
  const decisionsByStudy = groupByKey(decisions, (decision) => decision.studyId);
  const usersById = new Map(users.map((user) => [user.id, user]));
  return studies.map((study) => {
    // An explicit empty array records that an author removed their migrated comment.
    if (Array.isArray(study.comments)) return study;

    const legacyNotes = (decisionsByStudy.get(study.id) ?? [])
      .filter((decision) => decision.projectId === study.projectId && typeof decision.note === "string" && decision.note.trim())
      .sort((left, right) => (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0));
    const commentsByUser = new Map<string, PaperComment & { notes: Set<string> }>();
    for (const decision of legacyNotes) {
      const text = decision.note!.trim();
      const existing = commentsByUser.get(decision.userId);
      if (existing) {
        if (!existing.notes.has(text)) {
          existing.text += `\n\n${text}`;
          existing.notes.add(text);
        }
        existing.updatedAt = decision.createdAt;
        continue;
      }
      commentsByUser.set(decision.userId, {
        userId: decision.userId,
        userName: usersById.get(decision.userId)?.name ?? decision.userName,
        text,
        createdAt: decision.createdAt,
        updatedAt: decision.createdAt,
        notes: new Set([text])
      });
    }
    return {
      ...study,
      // Keep the stored decisions unchanged; only their free-text notes become shared comments.
      comments: Array.from(commentsByUser.values(), ({ notes: _notes, ...comment }) => comment)
    };
  });
}

function normalizeUsers(state: Partial<PersistedState>) {
  const persistedUsers = Array.isArray(state.users) ? state.users.filter((user) => !demoUserIds.has(user.id)) : [];
  return persistedUsers.map((user) => ({
    ...user,
    isAdmin: Boolean(user.isAdmin),
    websiteTheme: normalizeWebsiteTheme(user.websiteTheme),
    websitePalette: normalizeWebsitePalette(user.websitePalette),
    websiteWidth: normalizeWebsiteWidth(user.websiteWidth)
  }));
}

function normalizeState(state: Partial<PersistedState>, rebuildDerivedState = true, scopedWorkspace?: { formerContributorIds?: string[] }): PersistedState {
  const now = new Date().toISOString();
  const authSettings = normalizeAuthSettings(state.authSettings);
  const reviewSettings = normalizeReviewSettings(state.reviewSettings);
  const normalizedUsers = normalizeUsers(state);
  // A scoped read can legitimately omit every administrator.
  const users = scopedWorkspace ? normalizedUsers : ensureAdminUser(normalizedUsers, now);
  const userIds = new Set(users.map((user) => user.id));
  const projects = Array.isArray(state.projects)
    ? state.projects
        .filter((project) => userIds.has(project.ownerId))
        .map((project) => ({
          ...project,
          searchStrategies: typeof project.searchStrategies === "string" ? project.searchStrategies : "",
          fullTextRequiredVotes: clampFullTextVoteCount(project.fullTextRequiredVotes),
          extractionRequiredVotes: clampVoteCount(project.extractionRequiredVotes),
          exclusionReasons: normalizeExclusionReasons(project.exclusionReasons),
          requireSequentialPhases:
            typeof project.requireSequentialPhases === "boolean" ? project.requireSequentialPhases : true,
          ownerIds: normalizeOwnerIds(project, userIds),
          memberIds: normalizeMemberIds(project, userIds)
        }))
    : [];
  const projectIds = new Set(projects.map((project) => project.id));
  // Former reviewers' work remains valid, but they are no longer team members.
  for (const id of scopedWorkspace?.formerContributorIds ?? []) {
    if (!demoUserIds.has(id)) userIds.add(id);
  }
  const imports = Array.isArray(state.imports)
    ? state.imports
        .filter((batch) => projectIds.has(batch.projectId))
        .map((batch) => ({
          ...batch,
          parserWarningMessages:
            Array.isArray(batch.parserWarningMessages) && batch.parserWarningMessages.length > 0
              ? batch.parserWarningMessages
              : batch.parserWarnings > 0
                ? [`${batch.parserWarnings} parser warnings were recorded for this legacy import, but detailed parser messages are unavailable.`]
                : [],
          pdfLinks: typeof batch.pdfLinks === "number" && Number.isFinite(batch.pdfLinks) ? batch.pdfLinks : 0,
          pdfsRetrieved: typeof batch.pdfsRetrieved === "number" && Number.isFinite(batch.pdfsRetrieved) ? batch.pdfsRetrieved : 0,
          pdfRetrievalFailures:
            typeof batch.pdfRetrievalFailures === "number" && Number.isFinite(batch.pdfRetrievalFailures)
              ? batch.pdfRetrievalFailures
              : 0
        }))
    : [];
  const importedStudies = Array.isArray(state.studies)
    ? state.studies.filter((study) => study.projectId && projectIds.has(study.projectId))
    : [];
  const studies = [
    ...importedStudies,
    ...imports.flatMap((batch) => {
      const hasBatchStudies = importedStudies.some((study) => study.projectId === batch.projectId && study.importBatchId === batch.id);
      if (hasBatchStudies || batch.records <= 0) {
        return [];
      }

      return Array.from({ length: batch.records }, (_, index): Study => ({
        id: createId("study-legacy"),
        projectId: batch.projectId,
        importBatchId: batch.id,
        title: `Imported record ${index + 1} from ${batch.filename}`,
        abstract: "This citation was imported before record-level parsing was stored. Review the original import file if more metadata is needed.",
        authors: [],
        journal: batch.sourceName,
        year: 0,
        doi: "",
        source: batch.sourceName,
        stage: "title_abstract",
        keywords: [],
        parserWarnings: ["Legacy import record reconstructed for screening."]
      }));
    })
  ];
  const studiesWithImportItemIds = migrateLegacyPaperComments(
    assignImportItemIds(studies),
    Array.isArray(state.decisions) ? state.decisions : [],
    users
  );
  const importsWithStudyWarnings: ImportBatch[] = imports.map((batch): ImportBatch => {
    if (batch.parserWarnings <= 0) {
      return batch;
    }
    const batchStudies = studiesWithImportItemIds.filter(
      (study) => study.projectId === batch.projectId && study.importBatchId === batch.id
    );
    if (batchStudies.length === 0) {
      return batch;
    }
    const parserWarningMessages = buildImportWarningMessages(batchStudies);
    return {
      ...batch,
      parserWarnings: parserWarningMessages.length,
      parserWarningMessages,
      status: parserWarningMessages.length > 0 ? "needs_review" : "parsed"
    };
  });
  const studyIds = new Set(studiesWithImportItemIds.map((study) => study.id));
  const reports = Array.isArray(state.reports)
    ? state.reports
        .filter((report) => projectIds.has(report.projectId) && studyIds.has(report.studyId))
        .map((report) => normalizeReport(report))
    : [];
  const reportIds = new Set(reports.map((report) => report.id));
  const extractionTemplates = Array.isArray(state.extractionTemplates)
    ? state.extractionTemplates
        .filter((template) => projectIds.has(template.projectId))
        .map((template) => normalizeExtractionTemplate(template))
    : [];
  const extractionTemplateIds = new Set(extractionTemplates.map((template) => template.id));
  const extractionResponses = Array.isArray(state.extractionResponses)
    ? state.extractionResponses
        .filter(
          (response) =>
            projectIds.has(response.projectId) &&
            studyIds.has(response.studyId) &&
            reportIds.has(response.reportId) &&
            extractionTemplateIds.has(response.templateId) &&
            userIds.has(response.userId)
        )
        .map((response) => normalizeExtractionResponse(response))
    : [];
  const extractionConsensus = Array.isArray(state.extractionConsensus)
    ? state.extractionConsensus
        .filter(
          (consensus) =>
            projectIds.has(consensus.projectId) &&
            studyIds.has(consensus.studyId) &&
            reportIds.has(consensus.reportId) &&
            extractionTemplateIds.has(consensus.templateId) &&
            (!consensus.finalizedByUserId || consensus.finalizedByUserId === "system" || userIds.has(consensus.finalizedByUserId))
        )
        .map((consensus) => normalizeExtractionConsensus(consensus))
    : [];
  const projectsWithImportState = projects.map((project) => {
    const importedRecordCount = imports
      .filter((batch) => batch.projectId === project.id)
      .reduce((total, batch) => total + batch.records, 0);
    const hasScreeningRecords = studiesWithImportItemIds.some((study) => study.projectId === project.id && study.stage === "title_abstract");
    if (!importedRecordCount || !hasScreeningRecords) {
      return project;
    }

    return {
      ...project,
      status: project.status === "draft" ? "active" : project.status,
      stage: project.stage === "setup" || project.stage === "import" ? "screening" : project.stage,
      recordsTotal: Math.max(project.recordsTotal, importedRecordCount)
    };
  });

  const dedupCandidateIds = new Set((Array.isArray(state.dedupCandidates) ? state.dedupCandidates : [])
    .filter((candidate) => projectIds.has(getDedupCandidateProjectId(candidate)))
    .map((candidate) => candidate.id));

  const normalizedState: PersistedState = {
    version: 1,
    pendingPdfDeletions: state.pendingPdfDeletions,
    authSettings,
    reviewSettings,
    users: users.map((user) => {
      if (user.passwordHash && user.passwordSalt) {
        return user as StoredUser;
      }
      return {
        ...user,
        ...hashPassword(crypto.randomBytes(18).toString("base64url")),
        createdAt: now,
        updatedAt: now
      } as StoredUser;
    }),
    projects: projectsWithImportState,
    imports: importsWithStudyWarnings,
    studies: studiesWithImportItemIds,
    reports,
    extractionTemplates,
    extractionResponses,
    extractionConsensus,
    decisions: Array.isArray(state.decisions)
      ? state.decisions.filter(
          (decision) =>
            projectIds.has(decision.projectId) &&
            studyIds.has(decision.studyId) &&
            userIds.has(decision.userId) &&
            (!decision.reportId || reportIds.has(decision.reportId))
        )
      : [],
    screeningCheckouts: Array.isArray(state.screeningCheckouts)
      ? getActiveScreeningCheckouts(state.screeningCheckouts)
          .map((checkout) => ({
            ...checkout,
            stage: getScreeningCheckoutStage(checkout)
          }))
          .filter((checkout) => {
            const targetExists = checkoutTargetExists(checkout, studyIds, reportIds, extractionTemplateIds);
            return projectIds.has(checkout.projectId) && userIds.has(checkout.userId) && targetExists;
          })
      : [],
    events: Array.isArray(state.events)
      ? state.events.filter((event) => projectIds.has(event.entity) || studyIds.has(event.entity) || reportIds.has(event.entity) || dedupCandidateIds.has(event.entity))
          .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
      : [],
    dedupCandidates: Array.isArray(state.dedupCandidates)
      ? state.dedupCandidates.filter((candidate) => projectIds.has(getDedupCandidateProjectId(candidate)))
      : []
  };
  normalizedState.events = capEventsPerProject(normalizedState, normalizedState.events, reviewSettings.auditHistoryLimit);
  if (rebuildDerivedState) {
    for (const project of normalizedState.projects) {
      syncDedupCandidatesForProject(normalizedState, project.id);
    }
    resyncAllProjectWorkflowState(normalizedState);
  }
  return normalizedState;
}

function hashPassword(password: string) {
  const passwordSalt = crypto.randomBytes(16).toString("hex");
  const passwordHash = crypto.scryptSync(password, passwordSalt, 64).toString("hex");
  return { passwordHash, passwordSalt };
}

function verifyPassword(password: string, user: Pick<StoredUser, "passwordHash" | "passwordSalt">) {
  const expected = Buffer.from(user.passwordHash, "hex");
  const actual = crypto.scryptSync(password, user.passwordSalt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function captchaSecret() {
  return process.env.PRISMATICA_CAPTCHA_SECRET ?? process.env.PRISMATICA_SESSION_SECRET ?? process.env.PRISMATICA_ADMIN_PASSWORD ?? "prismatica-local-captcha";
}

function signCaptchaPayload(encodedPayload: string) {
  return crypto.createHmac("sha256", captchaSecret()).update(encodedPayload).digest("base64url");
}

function createRegistrationCaptcha() {
  const left = crypto.randomInt(2, 10);
  const right = crypto.randomInt(2, 10);
  const payload: CaptchaPayload = {
    answer: left + right,
    expiresAt: Date.now() + captchaTtlMs,
    nonce: crypto.randomBytes(12).toString("base64url")
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return {
    question: `${left} + ${right} =`,
    token: `${encodedPayload}.${signCaptchaPayload(encodedPayload)}`
  };
}

function verifyRegistrationCaptcha(token: string | undefined, answer: string | undefined) {
  const [encodedPayload, signature] = (token ?? "").split(".");
  if (!encodedPayload || !signature) {
    throw new ApiError("Complete the captcha challenge to register.");
  }

  const expectedSignature = signCaptchaPayload(encodedPayload);
  const actualSignature = Buffer.from(signature);
  const expectedSignatureBuffer = Buffer.from(expectedSignature);
  if (actualSignature.length !== expectedSignatureBuffer.length || !crypto.timingSafeEqual(actualSignature, expectedSignatureBuffer)) {
    throw new ApiError("Captcha challenge expired. Try again.");
  }

  let payload: CaptchaPayload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as CaptchaPayload;
  } catch {
    throw new ApiError("Captcha challenge expired. Try again.");
  }

  if (payload.expiresAt < Date.now()) {
    throw new ApiError("Captcha challenge expired. Try again.");
  }

  if (Number(answer) !== payload.answer) {
    throw new ApiError("Captcha answer is incorrect.");
  }
}

function publicUser(user: AppUser): AppUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    isAdmin: user.isAdmin,
    initials: user.initials,
    organization: user.organization,
    title: user.title,
    timezone: user.timezone,
    avatarColor: user.avatarColor,
    websiteTheme: normalizeWebsiteTheme((user as { websiteTheme?: unknown }).websiteTheme),
    websitePalette: normalizeWebsitePalette(user.websitePalette),
    websiteWidth: normalizeWebsiteWidth(user.websiteWidth)
  };
}

function withReportWorkflowState(
  report: Report,
  project: ReviewProject | undefined,
  decisions: Decision[],
  extractionTemplates: ExtractionTemplate[],
  extractionResponses: ExtractionResponse[],
  screeningCheckouts: ScreeningCheckout[],
  currentUserId: string
): Report {
  if (!project) {
    return report;
  }

  const currentDecisions = getCurrentFullTextDecisions(decisions, project.id, report.id);
  const requiredVotes = report.fullTextRequiredVotes ?? project.fullTextRequiredVotes;
  const evaluation = evaluateStage(
    "full_text",
    currentDecisions.map((decision) => decision.decisionValue),
    requiredVotes,
    project.maybePolicy
  );
  const activeReportCheckouts = getEligibleReportCheckouts(
    project.id, report.id, decisions, screeningCheckouts,
    evaluation.state === "conflict" || evaluation.state === "needs_third_vote"
  );
  const currentUserCheckout = activeReportCheckouts.find((checkout) => checkout.userId === currentUserId);
  const activeExtractionTemplate = extractionTemplates.find((template) => template.projectId === project.id && template.isActive);
  const extractionSubmittedResponses = activeExtractionTemplate
    ? getCurrentExtractionResponses(extractionResponses, project.id, report.id, activeExtractionTemplate.id)
    : [];
  const activeExtractionCheckouts = activeExtractionTemplate
    ? getEligibleExtractionCheckouts(project.id, report.id, activeExtractionTemplate.id, extractionResponses, screeningCheckouts)
    : [];
  const currentUserExtractionCheckout = activeExtractionCheckouts.find((checkout) => checkout.userId === currentUserId);
  return {
    ...report,
    fullTextStatus: evaluation.state,
    fullTextStatusLabel: evaluation.label,
    fullTextExclusionReasonId: evaluation.state === "excluded_full_text"
      ? currentDecisions.find((decision) => decision.decisionValue === "exclude")?.exclusionReasonId ?? null
      : undefined,
    fullTextExclusionReasonNeedsCorrection: evaluation.state === "excluded_full_text" && currentDecisions.some(
      (decision) => decision.decisionValue === "exclude" &&
        (!decision.exclusionReasonId || !project.exclusionReasons.includes(decision.exclusionReasonId))
    ),
    fullTextVoteCount: currentDecisions.length,
    fullTextRequiredVotes: requiredVotes,
    fullTextActiveViewerCount: activeReportCheckouts.length,
    fullTextCheckedOutByCurrentUser: Boolean(currentUserCheckout),
    fullTextCheckoutExpiresAt: currentUserCheckout?.expiresAt,
    extractionTemplateId: activeExtractionTemplate?.id,
    extractionVoteCount: extractionSubmittedResponses.length,
    extractionRequiredVotes: project.extractionRequiredVotes,
    extractionActiveViewerCount: activeExtractionCheckouts.length,
    extractionCheckedOutByCurrentUser: Boolean(currentUserExtractionCheckout),
    extractionCheckoutExpiresAt: currentUserExtractionCheckout?.expiresAt
  };
}

function withStudyWorkflowState(
  study: Study,
  project: ReviewProject | undefined,
  decisions: Decision[],
  screeningCheckouts: ScreeningCheckout[],
  currentUserId: string
): Study {
  if (!project) {
    return study;
  }

  const currentDecisions = getCurrentTitleAbstractDecisions(decisions, project.id, study.id);
  const evaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );
  const activeStudyCheckouts = getEligibleStudyCheckouts(
    project.id, study.id, decisions, screeningCheckouts,
    evaluation.state === "conflict" || evaluation.state === "needs_third_vote"
  );
  const currentUserCheckout = activeStudyCheckouts.find((checkout) => checkout.userId === currentUserId);
  return {
    ...study,
    titleAbstractStatus: evaluation.state,
    titleAbstractStatusLabel: evaluation.label,
    titleAbstractVoteCount: currentDecisions.length,
    titleAbstractRequiredVotes: project.abstractRequiredVotes,
    titleAbstractActiveViewerCount: activeStudyCheckouts.length,
    titleAbstractCheckedOutByCurrentUser: Boolean(currentUserCheckout),
    titleAbstractCheckoutExpiresAt: currentUserCheckout?.expiresAt
  };
}

function getCurrentTitleAbstractDecisions(decisions: Decision[], projectId: string, studyId: string) {
  return decisions.filter(
    (decision) => decision.projectId === projectId && decision.studyId === studyId && decision.stage === "title_abstract" && decision.isCurrent
  );
}

function getCurrentFullTextDecisions(decisions: Decision[], projectId: string, reportId: string) {
  return decisions.filter(
    (decision) => decision.projectId === projectId && decision.reportId === reportId && decision.stage === "full_text" && decision.isCurrent
  );
}

function getCurrentExtractionResponses(
  extractionResponses: ExtractionResponse[],
  projectId: string,
  reportId: string,
  templateId: string
) {
  return extractionResponses.filter(
    (response) =>
      response.projectId === projectId &&
      response.reportId === reportId &&
      response.templateId === templateId &&
      response.isSubmitted
  );
}

function getScreeningCheckoutStage(checkout: Partial<ScreeningCheckout>): ScreeningCheckout["stage"] {
  if (checkout.stage === "extraction") {
    return "extraction";
  }
  return checkout.stage === "full_text" ? "full_text" : "title_abstract";
}

function checkoutTargetExists(
  checkout: ScreeningCheckout,
  studyIds: Set<string>,
  reportIds: Set<string>,
  extractionTemplateIds: Set<string>
) {
  if (checkout.stage === "extraction") {
    return Boolean(checkout.reportId && reportIds.has(checkout.reportId) && checkout.templateId && extractionTemplateIds.has(checkout.templateId));
  }
  if (checkout.stage === "full_text") {
    return Boolean(checkout.reportId && reportIds.has(checkout.reportId));
  }
  return Boolean(checkout.studyId && studyIds.has(checkout.studyId));
}

function getActiveScreeningCheckouts(checkouts: ScreeningCheckout[], now = Date.now()) {
  return checkouts.filter((checkout) => {
    const expiresAt = Date.parse(checkout.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt > now;
  });
}

function getEligibleStudyCheckouts(
  projectId: string, studyId: string, decisions: Decision[], checkouts: ScreeningCheckout[], includeVotedReviewers = false
) {
  const votedUserIds = new Set(getCurrentTitleAbstractDecisions(decisions, projectId, studyId).map((decision) => decision.userId));
  return getActiveScreeningCheckouts(checkouts).filter(
    (checkout) =>
      getScreeningCheckoutStage(checkout) === "title_abstract" &&
      checkout.projectId === projectId &&
      checkout.studyId === studyId &&
      (includeVotedReviewers || !votedUserIds.has(checkout.userId))
  );
}

function getEligibleReportCheckouts(
  projectId: string, reportId: string, decisions: Decision[], checkouts: ScreeningCheckout[], includeVotedReviewers = false
) {
  const votedUserIds = new Set(getCurrentFullTextDecisions(decisions, projectId, reportId).map((decision) => decision.userId));
  return getActiveScreeningCheckouts(checkouts).filter(
    (checkout) =>
      getScreeningCheckoutStage(checkout) === "full_text" &&
      checkout.projectId === projectId &&
      checkout.reportId === reportId &&
      (includeVotedReviewers || !votedUserIds.has(checkout.userId))
  );
}

function getEligibleExtractionCheckouts(
  projectId: string,
  reportId: string,
  templateId: string,
  extractionResponses: ExtractionResponse[],
  checkouts: ScreeningCheckout[]
) {
  const submittedUserIds = new Set(
    getCurrentExtractionResponses(extractionResponses, projectId, reportId, templateId).map((response) => response.userId)
  );
  return getActiveScreeningCheckouts(checkouts).filter(
    (checkout) =>
      getScreeningCheckoutStage(checkout) === "extraction" &&
      checkout.projectId === projectId &&
      checkout.reportId === reportId &&
      checkout.templateId === templateId &&
      !submittedUserIds.has(checkout.userId)
  );
}

function getTitleAbstractCheckoutCapacity(project: ReviewProject, studyId: string, decisions: Decision[]) {
  const currentDecisions = getCurrentTitleAbstractDecisions(decisions, project.id, studyId);
  const evaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );

  if (evaluation.state === "conflict" || evaluation.state === "needs_third_vote") {
    return 1;
  }
  return Math.max(project.abstractRequiredVotes - currentDecisions.length, 0);
}

function getFullTextCheckoutCapacity(project: ReviewProject, report: Report, decisions: Decision[]) {
  if (report.retrievalStatus === "not_retrieved") {
    return 0;
  }
  const currentDecisions = getCurrentFullTextDecisions(decisions, project.id, report.id);
  const requiredVotes = report.fullTextRequiredVotes ?? project.fullTextRequiredVotes;
  const evaluation = evaluateStage(
    "full_text",
    currentDecisions.map((decision) => decision.decisionValue),
    requiredVotes,
    project.maybePolicy
  );

  if (evaluation.state === "conflict" || evaluation.state === "needs_third_vote") {
    return 1;
  }
  return Math.max(requiredVotes - currentDecisions.length, 0);
}

function getExtractionCheckoutCapacity(
  project: ReviewProject,
  reportId: string,
  templateId: string,
  extractionResponses: ExtractionResponse[]
) {
  const submittedResponses = getCurrentExtractionResponses(extractionResponses, project.id, reportId, templateId);
  return Math.max(project.extractionRequiredVotes - submittedResponses.length, 0);
}

function getCheckoutTtlMs(stage: ScreeningCheckout["stage"], settings: AppReviewSettings) {
  const minutes = stage === "extraction" ? settings.extractionCheckoutWindowMinutes : settings.screeningCheckoutWindowMinutes;
  return clampCheckoutWindowMinutes(minutes, stage === "extraction" ? defaultExtractionCheckoutWindowMinutes : defaultScreeningCheckoutWindowMinutes) * 60 * 1000;
}

function getUser(state: PersistedState, userId: string) {
  return state.users.find((user) => user.id === userId);
}

function getProject(state: PersistedState, projectId: string) {
  return state.projects.find((project) => project.id === projectId);
}

function getProjectOwnerIds(project: ReviewProject) {
  return uniqueIds([project.ownerId, ...(Array.isArray(project.ownerIds) ? project.ownerIds : [])]);
}

function isProjectOwner(project: ReviewProject, userId: string) {
  return getProjectOwnerIds(project).includes(userId);
}

function isProjectMember(project: ReviewProject, userId: string) {
  return isProjectOwner(project, userId) || project.memberIds.includes(userId);
}

function requireProjectMember(state: PersistedState, projectId: string, userId: string) {
  const user = getUser(state, userId);
  if (user?.isAdmin) {
    const project = getProject(state, projectId);
    if (!project) {
      throw new ApiError("You do not have access to that project.", 403);
    }
    return project;
  }
  const project = getProject(state, projectId);
  if (!project || !isProjectMember(project, userId)) {
    throw new ApiError("You do not have access to that project.", 403);
  }
  return project;
}

function requireProjectOwner(state: PersistedState, projectId: string, userId: string) {
  const project = requireProjectMember(state, projectId, userId);
  if (!isProjectOwner(project, userId)) {
    throw new ApiError("Only project owners can change this project.", 403);
  }
  return project;
}

function accessibleProjects(state: PersistedState, userId: string) {
  const user = getUser(state, userId);
  if (user?.isAdmin) {
    return state.projects;
  }
  return state.projects.filter((project) => isProjectMember(project, userId));
}

function workspaceUserIds(state: PersistedState, viewer: StoredUser, projects = accessibleProjects(state, viewer.id)) {
  if (viewer.isAdmin) return new Set(state.users.map((user) => user.id));
  const ids = new Set([viewer.id]);
  for (const project of projects) {
    for (const id of getProjectOwnerIds(project)) ids.add(id);
    for (const id of project.memberIds) ids.add(id);
  }
  return ids;
}

function workspaceUser(user: StoredUser, viewer: StoredUser): WorkspaceUser {
  if (viewer.isAdmin || viewer.id === user.id) return publicUser(user);
  const { id, name, initials, title, avatarColor } = user;
  return { id, name, initials, title, avatarColor };
}

function checkTeamSelection(state: PersistedState, viewer: StoredUser, ids: string[]) {
  const available = workspaceUserIds(state, viewer);
  if (ids.some((id) => !available.has(id))) {
    throw new ApiError("Choose reviewers from your team or invite them by email.", 400);
  }
  return uniqueIds(ids);
}

function getWorkflowReportsForProject(state: PersistedState, projectId: string) {
  const activeStudyIds = new Set(
    state.studies
      .filter((study) => study.projectId === projectId && (study.stage === "full_text" || study.stage === "extraction"))
      .map((study) => study.id)
  );
  return state.reports.filter((report) => report.projectId === projectId && activeStudyIds.has(report.studyId));
}

function buildPayload(state: PersistedState, userId: string): AppStatePayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const projects = accessibleProjects(state, userId).map((project) => ({
    ...project,
    stage: getSequentialStageForProject(state, project),
    conflicts: countProjectWorkflowConflicts(state, project)
  }));
  const visibleUsers = workspaceUserIds(state, currentUser, projects);
  const projectIds = new Set(projects.map((project) => project.id));
  const studyIds = new Set(state.studies.filter((study) => study.projectId && projectIds.has(study.projectId)).map((study) => study.id));
  const reportIds = new Set(state.reports.filter((report) => projectIds.has(report.projectId)).map((report) => report.id));
  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts);
  const activeScreeningCheckouts = state.screeningCheckouts;
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const visibleDedupCandidates = state.dedupCandidates.filter((candidate) => projectIds.has(getDedupCandidateProjectId(candidate)));

  const decisionsByStudy = groupByKey(state.decisions, (decision) => decision.studyId);
  const decisionsByReport = groupByKey(state.decisions, (decision) => decision.reportId);
  const checkoutsByStudy = groupByKey(activeScreeningCheckouts, (checkout) => checkout.studyId);
  const checkoutsByReport = groupByKey(activeScreeningCheckouts, (checkout) => checkout.reportId);
  const templatesByProject = groupByKey(state.extractionTemplates, (template) => template.projectId);
  const responsesByReport = groupByKey(state.extractionResponses, (response) => response.reportId);

  return {
    currentUser: publicUser(currentUser),
    authSettings: state.authSettings,
    reviewSettings: state.reviewSettings,
    users: state.users.filter((user) => visibleUsers.has(user.id)).map((user) => workspaceUser(user, currentUser)),
    projects,
    imports: state.imports.filter((batch) => projectIds.has(batch.projectId)),
    studies: state.studies
      .filter((study) => study.projectId && projectIds.has(study.projectId))
      .map((study) =>
        withStudyWorkflowState(
          study,
          study.projectId ? projectById.get(study.projectId) : undefined,
          decisionsByStudy.get(study.id) ?? [],
          checkoutsByStudy.get(study.id) ?? [],
          userId
        )
      ),
    reports: state.reports
      .filter((report) => projectIds.has(report.projectId))
      .map((report) =>
        withReportWorkflowState(
          report,
          projectById.get(report.projectId),
          decisionsByReport.get(report.id) ?? [],
          templatesByProject.get(report.projectId) ?? [],
          responsesByReport.get(report.id) ?? [],
          checkoutsByReport.get(report.id) ?? [],
          userId
        )
      ),
    extractionTemplates: state.extractionTemplates.filter((template) => projectIds.has(template.projectId)),
    extractionResponses: state.extractionResponses.filter(
      (response) => projectIds.has(response.projectId) && studyIds.has(response.studyId) && reportIds.has(response.reportId)
    ),
    extractionConsensus: state.extractionConsensus.filter(
      (consensus) => projectIds.has(consensus.projectId) && studyIds.has(consensus.studyId) && reportIds.has(consensus.reportId)
    ),
    decisions: state.decisions.filter((decision) => {
      const project = projectById.get(decision.projectId);
      if (!project) {
        return false;
      }
      return !project.blindMode || decision.userId === userId;
    }),
    workflowConflicts: projects.flatMap((project) => buildProjectWorkflowConflicts(state, project, userId)),
    events: buildVisibleWorkflowEvents(state, projectById, currentUser),
    dedupCandidates: visibleDedupCandidates
  };
}

function buildVisibleWorkflowEvents(state: PersistedState, projectById: Map<string, ReviewProject>, currentUser: StoredUser) {
  const projectIdByEntity = getWorkflowEventProjectIds(state);
  return state.events.filter((event) => {
    // Older builds logged these automatic consequences of votes. Keep the stored
    // records, but show only the user actions that triggered them in the audit.
    if (
      event.action === "Advanced study to full-text review" ||
      event.action === "Created full-text report" ||
      event.action === "Returned study to title/abstract screening"
    ) return false;
    const projectId = projectIdByEntity.get(event.entity) ?? (projectById.has("demo-review") ? "demo-review" : "");
    const project = projectById.get(projectId);
    if (!project) return false;
    if (!project.blindMode || !isScreeningDecisionEvent(event.action)) return true;

    // Display names can change or be reused, so legacy names cannot establish
    // that a decision belongs to the viewer. Keep the full stored history.
    return event.actorId === currentUser.id;
  });
}

function isScreeningDecisionEvent(action: string) {
  return /^(?:Voted\b|Full[- ]text\b|Undid latest screening vote\b|Returned (?:citation|study) to title\/abstract\b|Returned report to full[- ]text queue\b|Advanced study to full[- ]text review\b|Created full[- ]text report\b|Resolved (?:title\/abstract|screening|full[- ]text) conflict\b)/i.test(action);
}

function buildProjectWorkflowConflicts(state: PersistedState, project: ReviewProject, userId: string): ProjectWorkflowConflict[] {
  const canSeeAllVotes = !project.blindMode;
  const visibleDecisions = (decisions: Decision[]) => (canSeeAllVotes ? decisions : decisions.filter((decision) => decision.userId === userId));
  const projectDecisions = state.decisions.filter((decision) => decision.projectId === project.id && decision.isCurrent);
  const decisionsByStudy = groupByKey(projectDecisions, (decision) => decision.studyId);
  const decisionsByReport = groupByKey(projectDecisions, (decision) => decision.reportId);
  const importBatchesById = new Map(state.imports.filter((batch) => batch.projectId === project.id).map((batch) => [batch.id, batch]));
  const projectStudies = state.studies.filter((study) => study.projectId === project.id);
  const titleAbstractConflicts = projectStudies.flatMap((study): ProjectWorkflowConflict[] => {
    const currentDecisions = (decisionsByStudy.get(study.id) ?? []).filter(
      (decision) => decision.projectId === project.id && decision.studyId === study.id && decision.stage === "title_abstract" && decision.isCurrent
    );
    const evaluation = evaluateStage(
      "title_abstract",
      currentDecisions.map((decision) => decision.decisionValue),
      project.abstractRequiredVotes,
      project.maybePolicy
    );

    if (evaluation.state !== "conflict" && evaluation.state !== "needs_third_vote") {
      return [];
    }

    const batch = study.importBatchId ? importBatchesById.get(study.importBatchId) : undefined;
    const sourceName = (batch?.sourceName || study.source)
      .replace(/^BibTeX upload$/i, "BibTeX Upload")
      .replace(/^RIS upload$/i, "RIS Upload");
    const filename = batch?.filename?.trim();
    const sourceLabel = filename ? `${sourceName}: ${filename}` : sourceName;

    return [
      {
        id: `title_abstract:${study.id}`,
        projectId: project.id,
        stage: "title_abstract",
        studyId: study.id,
        title: study.title,
        subtitle: `${sourceLabel} · ${study.year > 0 ? study.year : "Year needs review"}`,
        label: evaluation.label,
        decisions: visibleDecisions(currentDecisions)
      }
    ];
  });

  const fullTextConflicts = getWorkflowReportsForProject(state, project.id)
    .flatMap((report): ProjectWorkflowConflict[] => {
      const currentDecisions = (decisionsByReport.get(report.id) ?? []).filter(
        (decision) => decision.projectId === project.id && decision.reportId === report.id && decision.stage === "full_text" && decision.isCurrent
      );
      const evaluation = evaluateStage(
        "full_text",
        currentDecisions.map((decision) => decision.decisionValue),
        report.fullTextRequiredVotes ?? project.fullTextRequiredVotes,
        project.maybePolicy
      );

      if (evaluation.state !== "conflict" && evaluation.state !== "needs_third_vote") {
        return [];
      }

      return [
        {
          id: `full_text:${report.id}`,
          projectId: project.id,
          stage: "full_text",
          studyId: report.studyId,
          reportId: report.id,
          title: report.title,
          subtitle: report.citation,
          label: evaluation.label,
          decisions: visibleDecisions(currentDecisions)
        }
      ];
    });

  return [...titleAbstractConflicts, ...fullTextConflicts];
}

export async function getAppStateForUser(userId: string): Promise<AppStatePayload> {
  return buildPayload(await readWorkspaceState(userId), userId);
}

export async function canAccessProjectRoute(projectId: string, actor: ProjectActor | null) {
  if (!actor) return false;
  const { id: userId, version } = projectIdentity(actor);

  const isSeedProject = reviewProjects.some((seedProject) => seedProject.id === projectId);
  if (usePostgresStateStore()) {
    const { status } = await getPostgresProjectAccess(userId, projectId, [...demoUserIds], version);
    return status === 200 || (status === 404 && isSeedProject);
  }
  const state = readFileState();
  const user = getUser(state, userId);
  if (!user || (version !== undefined && (user.emailAuth?.sessionVersion ?? "") !== version)) return false;
  const project = getProject(state, projectId);
  return project ? Boolean(user.isAdmin || isProjectMember(project, userId)) : isSeedProject;
}

export async function deleteProjectForUser(actor: ProjectActor, projectId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "delete-project", userId, projectId }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const project = getProject(state, projectId);

  if (!project) {
    throw new ApiError("Review not found.", 404);
  }

  if (!currentUser.isAdmin && !isProjectOwner(project, userId)) {
    throw new ApiError("Only project owners can delete this review.", 403);
  }

  const removedStudyIds = new Set(state.studies.filter((study) => study.projectId === projectId).map((study) => study.id));
  const removedReportIds = new Set(state.reports.filter((report) => report.projectId === projectId).map((report) => report.id));

  state.screeningCheckouts = state.screeningCheckouts.filter(item => item.projectId !== projectId);
  state.projects = state.projects.filter((candidate) => candidate.id !== projectId);
  state.imports = state.imports.filter((batch) => batch.projectId !== projectId);
  state.studies = state.studies.filter((study) => study.projectId !== projectId);
  state.reports = state.reports.filter((report) => report.projectId !== projectId);
  state.extractionTemplates = state.extractionTemplates.filter((template) => template.projectId !== projectId);
  state.extractionResponses = state.extractionResponses.filter((response) => response.projectId !== projectId);
  state.extractionConsensus = state.extractionConsensus.filter((consensus) => consensus.projectId !== projectId);
  state.decisions = state.decisions.filter((decision) => decision.projectId !== projectId && !removedStudyIds.has(decision.studyId) && !removedReportIds.has(decision.reportId ?? ""));
  state.events = state.events.filter((event) => event.entity !== projectId && !removedStudyIds.has(event.entity) && !removedReportIds.has(event.entity));
  state.dedupCandidates = state.dedupCandidates.filter(
    (candidate) => candidate.recordA.projectId !== projectId && candidate.recordB.projectId !== projectId
  );

  appendEvent(state, currentUser.name, `Deleted review ${project.title}`, projectId);
  const saved = await saveManagement(snapshot, state);

  return {
    ...buildPayload(saved, currentUser.id),
    message: `Deleted review ${project.title}.`
  };
}

export async function getPublicAuthConfig(): Promise<PublicAuthConfigPayload> {
  const authSettings = usePostgresStateStore()
    ? normalizeAuthSettings(await runPostgresStateIo("read-auth-config") as Partial<AppAuthSettings>)
    : readFileAccounts().authSettings;
  return {
    authSettings,
    captcha: createRegistrationCaptcha()
  };
}

export async function updateAuthSettingsForUser(actor: ProjectActor, settings: Partial<AppAuthSettings>): Promise<AppMutationPayload> {
  const { id: adminUserIdInput, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "auth-settings", userId: adminUserIdInput }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const adminUser = requireAdminUser(state, adminUserIdInput);
  if (settings.transactionalEmailEnabled === true) {
    const status = getEmailConfigurationStatus();
    if (!status.configured) throw new ApiError(status.issues.join(" "));
  }
  const previousSettings = state.authSettings;
  state.authSettings = normalizeAuthSettings({
    ...state.authSettings,
    ...settings
  });
  if (previousSettings.registrationEnabled !== state.authSettings.registrationEnabled) {
    appendEvent(state, adminUser.name, state.authSettings.registrationEnabled ? "Enabled public registration" : "Disabled public registration", adminUser.id);
  }
  if (previousSettings.transactionalEmailEnabled !== state.authSettings.transactionalEmailEnabled) {
    appendEvent(state, adminUser.name, state.authSettings.transactionalEmailEnabled ? "Enabled transactional email" : "Disabled transactional email", adminUser.id);
  }
  const saved = await saveManagement(snapshot, state, { authSettings: state.authSettings });
  return { ...buildPayload(saved, adminUser.id), message: "Website authentication settings saved." };
}

export async function updateReviewSettingsForUser(
  actor: ProjectActor,
  settings: Partial<Omit<AppReviewSettings, "notificationDurationSeconds">> & { notificationDurationSeconds?: unknown }
): Promise<AppMutationPayload> {
  const { id: adminUserIdInput, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "review-settings", userId: adminUserIdInput }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const adminUser = requireAdminUser(state, adminUserIdInput);

  const { notificationDurationSeconds, ...otherSettings } = settings;
  if (notificationDurationSeconds !== undefined && !isNotificationDurationSeconds(notificationDurationSeconds)) {
    throw new ApiError("Choose a supported notification duration.");
  }
  const previousSettings = normalizeReviewSettings(state.reviewSettings);
  state.reviewSettings = normalizeReviewSettings({
    ...previousSettings,
    ...otherSettings,
    notificationDurationSeconds: notificationDurationSeconds ?? previousSettings.notificationDurationSeconds
  });

  const reviewSettingsChanged = !isDeepStrictEqual(previousSettings, state.reviewSettings);
  const eventMessage = reviewSettingsChanged ? "Updated global review settings" : "";

  if (eventMessage) {
    appendEvent(state, adminUser.name, eventMessage, adminUser.id);
  }
  const saved = await saveManagement(snapshot, state, { reviewSettings: state.reviewSettings });
  return {
    ...buildPayload(saved, adminUser.id),
    message: reviewSettingsChanged ? "Global review settings saved." : ""
  };
}

type AuthenticatedAccount = AuthSessionPayload & { sessionVersion: string };
type LoginAccount = AppUser & Pick<StoredUser, "passwordHash" | "passwordSalt" | "emailAuth">;
type AccountLookup<T> = { ready: boolean; transactionalEmailEnabled: boolean; account: T | null };

const derivePassword = promisify<string, string, number, Buffer>(crypto.scrypt);

function authenticatedAccount(user: AppUser & Pick<StoredUser, "emailAuth">): AuthenticatedAccount {
  return { currentUser: publicUser(user), sessionVersion: user.emailAuth?.sessionVersion ?? "" };
}

function requireVerifiedEmail(user: Pick<StoredUser, "emailAuth">, enabled: boolean) {
  if (enabled && user.emailAuth?.verificationRequired) {
    throw new ApiError("Confirm your email before signing in. You can request a new confirmation email below.", 403);
  }
}

export async function loginUser(email: string, password: string): Promise<AuthenticatedAccount> {
  const normalizedEmail = email.trim().toLowerCase();
  const invalid = () => new ApiError("Email or password is incorrect.", 401);
  if (!usePostgresStateStore()) {
    const { users, authSettings } = readFileAccounts();
    const user = users.find(candidate => candidate.email.toLowerCase() === normalizedEmail);
    if (!user || !password || !verifyPassword(password, user)) throw invalid();
    requireVerifiedEmail(user, authSettings.transactionalEmailEnabled);
    return authenticatedAccount(user);
  }

  const read = () => runPostgresStateIo<AccountLookup<LoginAccount>>("read-login-account", {
    email: normalizedEmail, excludedUserIds: [...demoUserIds]
  });
  const result = await readInitializedAccount(read);
  const account = result.account;
  if (!account?.passwordHash || !account.passwordSalt || !password) throw invalid();
  // Password derivation runs outside the event loop and holds no database connection.
  const actual = await derivePassword(password, account.passwordSalt, 64);
  const expected = Buffer.from(account.passwordHash, "hex");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) throw invalid();
  requireVerifiedEmail(account, result.transactionalEmailEnabled);

  // The account could have been reset, removed or had its role changed during verification.
  const latest = await read();
  const user = latest.account;
  if (!latest.ready || !user || user.id !== account.id || user.passwordHash !== account.passwordHash ||
      user.passwordSalt !== account.passwordSalt || user.emailAuth?.sessionVersion !== account.emailAuth?.sessionVersion) {
    throw invalid();
  }
  requireVerifiedEmail(user, latest.transactionalEmailEnabled);
  return authenticatedAccount(user);
}

export async function getUserSessionState(userId: string) {
  type SessionAccount = Pick<StoredUser, "isAdmin" | "emailAuth">;
  let user: SessionAccount | null | undefined;
  let requireVerification: boolean;
  if (usePostgresStateStore()) {
    const read = () => runPostgresStateIo<AccountLookup<SessionAccount>>("read-session-account", {
      userId, excludedUserIds: [...demoUserIds]
    });
    const result = await readInitializedAccount(read);
    user = result.account;
    requireVerification = result.transactionalEmailEnabled;
  } else {
    const file = readFileAccounts();
    user = file.users.find(candidate => candidate.id === userId);
    requireVerification = file.authSettings.transactionalEmailEnabled;
  }
  if (!user || (requireVerification && user.emailAuth?.verificationRequired)) return null;
  return { version: user.emailAuth?.sessionVersion ?? "", isAdmin: user.isAdmin };
}

export async function getEmailStatusForAdmin(userId: string) {
  const state = usePostgresStateStore() ? await readPostgresState() : readFileState();
  requireAdminUser(state, userId);
  return { enabled: state.authSettings.transactionalEmailEnabled, ...getEmailConfigurationStatus() };
}

export async function getStorageInfoForAdmin(userId: string) {
  const state = usePostgresStateStore() ? await readPostgresState() : readFileState();
  requireAdminUser(state, userId);
  return collectStorageInfo(state.projects, dataFilePath());
}

export async function getInfrastructureInfoForAdmin(userId: string) {
  requireAdminUser(usePostgresStateStore() ? await readPostgresState() : readFileState(), userId);
  return getInfrastructureInfo(dataFilePath());
}

export async function getDatabaseBackupForAdmin(userId: string) {
  requireAdminUser(usePostgresStateStore() ? await readPostgresState() : readFileState(), userId);
  return getLatestDatabaseBackup();
}

export async function createDatabaseBackupForAdmin(userId: string) {
  requireAdminUser(usePostgresStateStore() ? await readPostgresState() : readFileState(), userId);
  return startDatabaseBackup(dataFilePath());
}

export async function downloadDatabaseBackupForAdmin(userId: string, id: string) {
  requireAdminUser(usePostgresStateStore() ? await readPostgresState() : readFileState(), userId);
  return openDatabaseBackup(id);
}

function requireAccountEmail(enabled: boolean) {
  if (!enabled) throw new ApiError("Email recovery and confirmation are currently disabled. Contact an administrator.", 403);
}

export async function requestAccountEmail(email: string, purpose: AccountEmailPurpose) {
  function prepare(user: EmailAccount | undefined, enabled: boolean) {
    requireAccountEmail(enabled);
    assertEmailConfigured();
    if (!user || (purpose === "verification" && !user.emailAuth?.verificationRequired)) return;
    const previous = user.emailAuth?.[purpose];
    // Persistent per-account cooldown supplements the request/IP limiter.
    if (previous && previous.issuedAt > Date.now() - 60_000) return;
    const token = crypto.randomBytes(32).toString("base64url");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    user.emailAuth = { ...user.emailAuth, [purpose]: {
      hash, issuedAt: Date.now(), passwordHash: user.passwordHash,
      expiresAt: Date.now() + (purpose === "verification" ? 24 * 60 : 30) * 60_000
    } };
    return { userId: user.id, to: user.email, token, hash, previous };
  }

  const file = usePostgresStateStore() ? null : readFileAccounts();
  const message = file
    ? prepare(file.users.find(user => user.email.toLowerCase() === email.trim().toLowerCase()), file.authSettings.transactionalEmailEnabled)
    : await updatePostgresEmailAccount({ email }, [...demoUserIds], prepare, initializePostgresAuth);
  if (!message) return;
  if (file) writeJsonState(file);
  const { userId, to, token, hash, previous } = message;
  try {
    await sendAccountEmail({ enabled: true, to, purpose, token });
    return userId;
  } catch (error) {
    // Restore only this delivery's token, preserving changes made during the send.
    if (file) {
      const latest = readFileAccounts();
      const target = latest.users.find(user => user.id === userId);
      if (target?.emailAuth?.[purpose]?.hash === hash) {
        target.emailAuth[purpose] = previous;
        writeJsonState(latest);
      }
    } else {
      await restorePostgresEmailToken(userId, purpose, hash, previous);
    }
    throw error;
  }
}

export async function completeAccountEmail(purpose: AccountEmailPurpose, token: string, newPassword = "") {
  const validFormat = /^[A-Za-z0-9_-]{43}$/.test(token);
  const hash = validFormat ? crypto.createHash("sha256").update(token).digest("hex") : "";
  function consume(user: EmailAccount | undefined, enabled: boolean) {
    requireAccountEmail(enabled);
    const stored = user?.emailAuth?.[purpose];
    if (!validFormat || !user || !stored || stored.expiresAt <= Date.now() || stored.passwordHash !== user.passwordHash) {
      throw new ApiError("This link is invalid or expired. Request a new email.");
    }
    if (purpose === "password-reset") {
      if (newPassword.trim().length < 8 || newPassword.length > 1024) throw new ApiError("Use a password between 8 and 1024 characters.");
      Object.assign(user, hashPassword(newPassword.trim()));
    }
    // Either flow proves mailbox ownership. Reset also invalidates all existing sessions.
    user.emailAuth = {
      verificationRequired: false,
      verifiedAt: new Date().toISOString(),
      sessionVersion: purpose === "password-reset" ? crypto.randomUUID() : user.emailAuth?.sessionVersion
    };
    user.updatedAt = new Date().toISOString();
    return user.id;
  }

  if (usePostgresStateStore()) {
    return updatePostgresEmailAccount({ purpose, hash }, [...demoUserIds], consume, initializePostgresAuth);
  }
  const file = readFileAccounts();
  const id = consume(file.users.find(user => user.emailAuth?.[purpose]?.hash === hash), file.authSettings.transactionalEmailEnabled);
  writeJsonState(file);
  return id;
}

export async function registerUser(input: {
  name?: string;
  email?: string;
  organization?: string;
  title?: string;
  password?: string;
  captchaToken?: string;
  captchaAnswer?: string;
}): Promise<AuthenticatedAccount & { verificationRequired: boolean }> {
  const file = usePostgresStateStore() ? null : readFileAccounts();
  const settings = file ? { ...file.authSettings, userCount: file.users.length } : await readRegistrationState();
  const name = input.name?.trim() ?? "";
  const email = input.email?.trim().toLowerCase() ?? "";
  const organization = input.organization?.trim() ?? "";
  const rawPassword = input.password ?? "";
  const password = rawPassword.trim();

  if (!settings.registrationEnabled) {
    throw new ApiError("Public registration is disabled. Ask an administrator for an account.", 403);
  }

  if (settings.transactionalEmailEnabled) assertEmailConfigured();
  verifyRegistrationCaptcha(input.captchaToken, input.captchaAnswer);

  if (!name || !email || !organization || !password) {
    throw new ApiError("Complete name, email, organization, and password to register.");
  }

  if (password.length < 8 || rawPassword.length > 128) {
    throw new ApiError("Use a password between 8 and 128 characters.");
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError("Enter a valid email address.");
  }

  if (file?.users.some((user) => user.email.toLowerCase() === email)) {
    throw new ApiError("That email already has an account. Sign in instead.", 409);
  }

  const now = new Date().toISOString();
  const newUser: StoredUser = {
    id: createId("user"),
    name,
    email,
    isAdmin: false,
    initials: getInitials(name),
    organization,
    title: input.title?.trim() || "Reviewer",
    timezone: "Europe/Rome",
    avatarColor: pickAvatarColor(settings.userCount),
    websiteTheme: "system",
    websitePalette: "teal",
    websiteWidth: "limited",
    emailAuth: { verificationRequired: settings.transactionalEmailEnabled },
    ...hashPassword(password),
    createdAt: now,
    updatedAt: now
  };

  if (file) {
    file.users.push(newUser);
    writeJsonState(file);
  } else {
    const result = await runPostgresStateIo<{ status: "created" | "duplicate" | "settings-changed" }>("register-account", {
      user: newUser, excludedUserIds: [...demoUserIds]
    });
    if (result.status === "duplicate") throw new ApiError("That email already has an account. Sign in instead.", 409);
    if (result.status !== "created") throw new ApiError("Registration settings changed. Refresh the page and try again.", 409);
  }
  return { ...authenticatedAccount(newUser), verificationRequired: settings.transactionalEmailEnabled };
}

export async function updateCurrentUserForUser(
  userId: string,
  input: {
    name?: string;
    organization?: string;
    title?: string;
    currentPassword?: string;
    newPassword?: string;
    websiteTheme?: string;
    websitePalette?: string;
    websiteWidth?: string;
  }
): Promise<ProfileUpdatePayload> {
  const invalidSession = () => new ApiError("Your session is no longer valid. Sign in again.", 401);
  if (demoUserIds.has(userId)) throw invalidSession();

  const changes: ProfileChanges = {};
  if (input.name !== undefined) {
    changes.name = input.name.trim();
    changes.initials = getInitials(changes.name);
  }
  if (input.organization !== undefined) changes.organization = input.organization.trim();
  if (input.title !== undefined) changes.title = input.title.trim();
  if (changes.name === "" || changes.organization === "" || changes.title === "") {
    throw new ApiError("Name, organization, and role title are required.");
  }
  if (input.websiteTheme !== undefined) changes.websiteTheme = normalizeWebsiteTheme(input.websiteTheme);
  if (input.websitePalette !== undefined) changes.websitePalette = normalizeWebsitePalette(input.websitePalette);
  if (input.websiteWidth !== undefined) changes.websiteWidth = normalizeWebsiteWidth(input.websiteWidth);

  const state = usePostgresStateStore() ? null : readFileState();
  const user = state ? getUser(state, userId) : undefined;
  const newPassword = input.newPassword?.trim() ?? "";
  let passwordUpdate;
  if (newPassword) {
    const previous = state ? user : await readProfileCredentials(userId);
    if (!previous) throw invalidSession();
    const currentPassword = input.currentPassword?.trim() ?? "";
    if (!currentPassword || !verifyPassword(currentPassword, previous)) {
      throw new ApiError("Enter your current password to set a new password.", 403);
    }
    if (newPassword.length < 8) {
      throw new ApiError("New password must be at least 8 characters.");
    }
    passwordUpdate = { ...hashPassword(newPassword), previous, sessionVersion: crypto.randomUUID() };
  }

  if (!state) {
    const updated = await updatePostgresProfile(userId, changes, passwordUpdate);
    if (!updated) throw invalidSession();
    return { currentUser: publicUser(updated) };
  }

  if (!user) throw invalidSession();
  if (passwordUpdate) {
    user.passwordHash = passwordUpdate.passwordHash;
    user.passwordSalt = passwordUpdate.passwordSalt;
    user.emailAuth = { ...user.emailAuth, sessionVersion: passwordUpdate.sessionVersion };
    delete user.emailAuth["password-reset"];
    delete user.emailAuth.verification;
  }
  if (passwordUpdate || Object.keys(changes).length) {
    Object.assign(user, changes, { updatedAt: new Date().toISOString() });
    await writeState(state);
  }
  return { currentUser: publicUser(user) };
}

export async function adminResetPasswordForUser(actor: ProjectActor, targetUserId: string): Promise<AppMutationPayload> {
  const { id: adminUserIdInput, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "reset-password", userId: adminUserIdInput, targetUserId }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const adminUser = requireAdminUser(state, adminUserIdInput);
  const targetUser = getUser(state, targetUserId);

  if (!targetUser) {
    throw new ApiError("Account not found.", 404);
  }
  if (targetUser.id === adminUser.id) {
    throw new ApiError("Use the profile form to change the admin password.", 400);
  }
  if (targetUser.isAdmin) {
    throw new ApiError("Admin accounts cannot be reset here.", 400);
  }

  const temporaryPassword = crypto.randomBytes(12).toString("base64url").slice(0, 16);
  const passwordUpdate = hashPassword(temporaryPassword);
  state.users = state.users.map((candidate) =>
    candidate.id === targetUserId
      ? {
          ...candidate,
          ...passwordUpdate,
          emailAuth: { ...candidate.emailAuth, sessionVersion: crypto.randomUUID(), "password-reset": undefined, verification: undefined },
          updatedAt: new Date().toISOString()
        }
      : candidate
  );
  appendEvent(state, adminUser.name, `Reset password for ${targetUser.name}`, targetUserId);
  const saved = await saveManagement(snapshot, state, { user: getUser(state, targetUserId) });

  return {
    ...buildPayload(saved, adminUser.id),
    message: `Temporary password generated for ${targetUser.name}.`,
    temporaryPassword
  };
}

export async function adminDeleteUserForUser(actor: ProjectActor, targetUserId: string): Promise<AppMutationPayload> {
  const { id: adminUserIdInput, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "delete-user", userId: adminUserIdInput, targetUserId }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const adminUser = requireAdminUser(state, adminUserIdInput);
  const targetUser = getUser(state, targetUserId);

  if (!targetUser) {
    throw new ApiError("Account not found.", 404);
  }
  if (targetUser.id === adminUser.id) {
    throw new ApiError("The admin account cannot delete itself.", 400);
  }
  if (targetUser.isAdmin) {
    throw new ApiError("Admin accounts cannot be deleted here.", 400);
  }

  const solelyOwnedProjectIds = new Set(
    state.projects.filter((project) => isProjectOwner(project, targetUserId) && getProjectOwnerIds(project).length === 1).map((project) => project.id)
  );
  const removedStudyIds = new Set(
    state.studies
      .filter((study) => study.projectId && solelyOwnedProjectIds.has(study.projectId))
      .map((study) => study.id)
  );
  const affectedProjectIds = new Set<string>();
  const remainingProjects = state.projects
    .filter((project) => !solelyOwnedProjectIds.has(project.id))
    .map((project) => {
      if (!project.memberIds.includes(targetUserId) && !isProjectOwner(project, targetUserId)) {
        return project;
      }

      affectedProjectIds.add(project.id);
      const nextMemberIds = project.memberIds.filter((memberId) => memberId !== targetUserId);
      const nextOwnerIds = getProjectOwnerIds(project).filter((ownerId) => ownerId !== targetUserId);
      return {
        ...project,
        ownerId: nextOwnerIds[0] ?? project.ownerId,
        ownerIds: nextOwnerIds,
        memberIds: nextMemberIds,
        reviewers: nextMemberIds.length,
        updatedAt: toEuToday(),
        lastEvent: `Removed account ${targetUser.name}`
      };
    });

  state.users = state.users.filter((user) => user.id !== targetUserId);
  state.projects = remainingProjects;
  state.screeningCheckouts = state.screeningCheckouts.filter(item => item.userId !== targetUserId && !solelyOwnedProjectIds.has(item.projectId));
  state.imports = state.imports.filter((batch) => !solelyOwnedProjectIds.has(batch.projectId));
  state.studies = state.studies.filter((study) => !removedStudyIds.has(study.id));
  state.reports = state.reports.filter((report) => !solelyOwnedProjectIds.has(report.projectId) && !removedStudyIds.has(report.studyId));
  state.extractionTemplates = state.extractionTemplates.filter((template) => !solelyOwnedProjectIds.has(template.projectId));
  state.extractionResponses = state.extractionResponses.filter(
    (response) => response.userId !== targetUserId && !solelyOwnedProjectIds.has(response.projectId) && !removedStudyIds.has(response.studyId)
  );
  state.extractionConsensus = state.extractionConsensus.filter(
    (consensus) => !solelyOwnedProjectIds.has(consensus.projectId) && !removedStudyIds.has(consensus.studyId)
  );
  state.decisions = state.decisions.filter(
    (decision) => decision.userId !== targetUserId && !solelyOwnedProjectIds.has(decision.projectId) && !removedStudyIds.has(decision.studyId)
  );
  state.events = state.events.filter((event) => !solelyOwnedProjectIds.has(event.entity));
  state.dedupCandidates = state.dedupCandidates.filter(
    (candidate) => !solelyOwnedProjectIds.has(candidate.recordA.projectId ?? "") && !solelyOwnedProjectIds.has(candidate.recordB.projectId ?? "")
  );
  appendEvent(state, adminUser.name, `Deleted account ${targetUser.name}`, targetUserId);
  const saved = await saveManagement(snapshot, state, {
    deletedProjectIds: [...solelyOwnedProjectIds],
    projects: remainingProjects.filter(project => affectedProjectIds.has(project.id))
  });

  return {
    ...buildPayload(saved, adminUser.id),
    message: `Deleted account ${targetUser.name}.`
  };
}

export async function adminSetUserRoleForUser(adminUserIdInput: string, targetUserId: string, isAdmin: unknown): Promise<AppMutationPayload> {
  const state = usePostgresStateStore() ? await readPostgresState() : readFileState();
  const adminUser = requireAdminUser(state, adminUserIdInput);
  if (typeof isAdmin !== "boolean") throw new ApiError("Administrator access must be true or false.");
  const targetUser = getUser(state, targetUserId);
  if (!targetUser) throw new ApiError("Account not found.", 404);
  if (!isAdmin && targetUser.isAdmin && state.users.filter(user => user.isAdmin).length <= 1) {
    throw new ApiError("The last administrator cannot be removed.", 400);
  }
  if (!isAdmin && targetUserId === adminUser.id) {
    throw new ApiError("Ask another administrator to revoke your administrator access.", 400);
  }

  const sessionVersion = crypto.randomUUID();
  let changed = targetUser.isAdmin !== isAdmin;
  if (usePostgresStateStore()) {
    // Recheck authorization and the remaining administrators inside the database lock.
    const result = await runPostgresStateIo("write-user-role", {
      adminUserId: adminUser.id, targetUserId, isAdmin, sessionVersion
    }) as { changed?: boolean; error?: string; status?: number };
    if (result.error) throw new ApiError(result.error, result.status ?? 400);
    changed = Boolean(result.changed);
  } else if (changed) {
    targetUser.isAdmin = isAdmin;
    targetUser.emailAuth = { ...targetUser.emailAuth, sessionVersion };
    targetUser.updatedAt = new Date().toISOString();
    await writeState(state);
  }

  return {
    ...buildPayload(usePostgresStateStore() ? await readPostgresState() : state, adminUser.id),
    message: changed
      ? `${isAdmin ? "Granted" : "Revoked"} administrator access for ${targetUser.name}. They must sign in again.`
      : `Administrator access unchanged for ${targetUser.name}.`
  };
}

export async function adminCreateUserForUser(
  actor: ProjectActor,
  input: {
    name?: string;
    email?: string;
    organization?: string;
    title?: string;
    password?: string;
  }
): Promise<AppMutationPayload> {
  const { id: adminUserIdInput, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "create-user", userId: adminUserIdInput, email: input.email }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const adminUser = requireAdminUser(state, adminUserIdInput);

  const name = input.name?.trim() ?? "";
  const email = input.email?.trim().toLowerCase() ?? "";
  const organization = input.organization?.trim() ?? "";
  const title = input.title?.trim() || "Reviewer";

  if (!name || !email || !organization) {
    throw new ApiError("Enter name, email, and organization to create a user.");
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError("Enter a valid email address.");
  }

  if (state.users.some((user) => user.email.toLowerCase() === email)) {
    throw new ApiError("That email already has an account.", 409);
  }

  const temporaryPassword = input.password?.trim() || crypto.randomBytes(12).toString("base64url").slice(0, 16);
  if (temporaryPassword.length < 8) {
    throw new ApiError("Password must be at least 8 characters.");
  }

  const now = new Date().toISOString();
  const newUser: StoredUser = {
    id: createId("user"),
    name,
    email,
    isAdmin: false,
    initials: getInitials(name),
    organization,
    title,
    timezone: "Europe/Rome",
    avatarColor: pickAvatarColor(snapshot?.userCount ?? state.users.length),
    websiteTheme: "system",
    websitePalette: "teal",
    websiteWidth: "limited",
    ...hashPassword(temporaryPassword),
    createdAt: now,
    updatedAt: now
  };

  state.users.push(newUser);
  appendEvent(state, adminUser.name, `Created account ${newUser.name}`, newUser.id);
  const saved = await saveManagement(snapshot, state, { user: newUser });

  return {
    ...buildPayload(saved, adminUser.id),
    createdUserId: newUser.id,
    temporaryPassword,
    message: `Created account ${newUser.name}. Temporary password: ${temporaryPassword}`
  };
}

export async function createProjectForUser(actor: ProjectActor, input: NewProjectInput): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "create-project", userId, memberIds: input.memberIds }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const title = input.title?.trim() ?? "";
  const dueDate = input.dueDate?.trim() ?? "";
  if (!title || (dueDate.length > 0 && !isEuDate(dueDate))) {
    throw new ApiError("A project title is required. Due dates must use dd-mm-yyyy when provided.");
  }

  const memberIds = checkTeamSelection(state, currentUser, [userId, ...(input.memberIds ?? [])]);
  const today = toEuToday();
  const project: ReviewProject = {
    id: createId(slugify(title) || "project"),
    title,
    organization: input.organization?.trim() || currentUser.organization,
    protocolId: input.protocolId?.trim() || "Draft protocol",
    blindMode: Boolean(input.blindMode ?? true),
    abstractRequiredVotes: clampVoteCount(input.abstractRequiredVotes),
    fullTextRequiredVotes: clampFullTextVoteCount(input.fullTextRequiredVotes),
    extractionRequiredVotes: clampVoteCount(input.extractionRequiredVotes),
    exclusionReasons: normalizeExclusionReasons(input.exclusionReasons),
    maybePolicy: input.maybePolicy ?? "advance_to_full_text",
    requireSequentialPhases: typeof input.requireSequentialPhases === "boolean" ? input.requireSequentialPhases : true,
    reviewers: memberIds.length,
    lastEvent: "Project created just now",
    description: input.description?.trim() || "New systematic review project.",
    searchStrategies: input.searchStrategies?.trim() ?? "",
    status: "draft",
    stage: "setup",
    ownerId: userId,
    ownerIds: [userId],
    memberIds,
    createdAt: today,
    updatedAt: today,
    dueDate,
    recordsTotal: 0,
    recordsScreened: 0,
    conflicts: 0,
    studiesIncluded: 0
  };

  state.projects.unshift(project);
  appendEvent(state, currentUser.name, "Created review project", project.id);
  const saved = await saveManagement(snapshot, state, { project });

  return {
    ...buildPayload(saved, userId),
    selectedProjectId: project.id
  };
}

export async function updateProjectForUser(actor: ProjectActor, projectId: string, input: UpdateProjectInput): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "settings", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectOwner(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const title = input.title?.trim() ?? "";
  const dueDate = input.dueDate?.trim() ?? "";
  if (!title || (dueDate.length > 0 && !isEuDate(dueDate))) {
    throw new ApiError("A project title is required. Due dates must use dd-mm-yyyy when provided.");
  }

  const maybePolicy = input.maybePolicy ?? project.maybePolicy;
  const exclusionReasons = input.exclusionReasons ? normalizeExclusionReasons(input.exclusionReasons) : project.exclusionReasons;
  if (!["advance_to_full_text", "conflict", "third_vote"].includes(maybePolicy)) {
    throw new ApiError("Choose a valid maybe policy.");
  }

  state.projects = state.projects.map((candidate) =>
    candidate.id === projectId
      ? {
          ...candidate,
          title,
          organization: input.organization?.trim() || project.organization,
          protocolId: input.protocolId?.trim() || project.protocolId,
          description: input.description?.trim() || project.description,
          searchStrategies: input.searchStrategies?.trim() ?? "",
          dueDate,
          blindMode: Boolean(input.blindMode ?? project.blindMode),
          abstractRequiredVotes: clampVoteCount(input.abstractRequiredVotes ?? project.abstractRequiredVotes),
          fullTextRequiredVotes: clampFullTextVoteCount(input.fullTextRequiredVotes ?? project.fullTextRequiredVotes),
          extractionRequiredVotes: clampVoteCount(input.extractionRequiredVotes ?? project.extractionRequiredVotes),
          exclusionReasons,
          maybePolicy,
          requireSequentialPhases:
            typeof input.requireSequentialPhases === "boolean" ? input.requireSequentialPhases : project.requireSequentialPhases,
          updatedAt: toEuToday(),
          lastEvent: "Project settings updated"
        }
      : candidate
  );
  resyncProjectWorkflowState(state, requireProjectOwner(state, projectId, userId));
  appendEvent(state, currentUser.name, "Updated project settings", projectId);
  await saveProjectEdit(edit, state);

  return projectPayload(state, userId, projectId);
}

export async function updateProjectMembersForUser(
  actor: ProjectActor,
  projectId: string,
  memberIds: string[],
  ownerIds: string[],
  eventLabel: string
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "team", userId, projectId, memberIds: [...memberIds, ...ownerIds] }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectOwner(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const nextMemberIds = checkTeamSelection(state, currentUser, [...memberIds, ...ownerIds]);
  const requestedOwnerIds = uniqueIds(ownerIds).filter((id) => nextMemberIds.includes(id));
  if (!requestedOwnerIds.includes(userId)) {
    throw new ApiError("At least one current owner must remain an owner.", 400);
  }
  const nextOwnerIds = requestedOwnerIds.length > 0 ? requestedOwnerIds : [project.ownerId];

  state.projects = state.projects.map((candidate) =>
    candidate.id === projectId
      ? {
          ...candidate,
          ownerId: nextOwnerIds[0],
          ownerIds: nextOwnerIds,
          memberIds: nextMemberIds,
          reviewers: nextMemberIds.length,
          updatedAt: toEuToday(),
          lastEvent: eventLabel
        }
      : candidate
  );
  appendEvent(state, currentUser.name, eventLabel, projectId);
  const saved = await saveManagement(snapshot, state, { project: getProject(state, projectId) });

  return buildPayload(saved, userId);
}

export async function inviteUserToProjectForUser(
  actor: ProjectActor,
  projectId: string,
  input: { name?: string; email?: string; title?: string }
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "team", userId, projectId, email: input.email }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectOwner(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const name = input.name?.trim() ?? "";
  const email = input.email?.trim().toLowerCase() ?? "";
  if (!name || !email) {
    throw new ApiError("Enter a name and email address.");
  }

  let invitedUser = state.users.find((user) => user.email.toLowerCase() === email);
  let temporaryPassword: string | undefined;
  if (!invitedUser) {
    const now = new Date().toISOString();
    const passwordCharacters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    temporaryPassword = Array.from({ length: 8 }, () => passwordCharacters[crypto.randomInt(passwordCharacters.length)]).join("");
    invitedUser = {
      id: createId("user"),
      name,
      email,
      isAdmin: false,
      initials: getInitials(name),
      organization: project.organization,
      title: input.title?.trim() || "Reviewer",
      timezone: "Europe/Rome",
      avatarColor: pickAvatarColor(snapshot?.userCount ?? state.users.length),
      ...hashPassword(temporaryPassword),
      createdAt: now,
      updatedAt: now
    };
    state.users.push(invitedUser);
  }

  if (!project.memberIds.includes(invitedUser.id)) {
    const nextMemberIds = uniqueIds([...project.memberIds, invitedUser.id]);
    state.projects = state.projects.map((candidate) =>
      candidate.id === projectId
        ? {
            ...candidate,
            ownerIds: getProjectOwnerIds(project),
            memberIds: nextMemberIds,
            reviewers: nextMemberIds.length,
            updatedAt: toEuToday(),
            lastEvent: `Invited ${invitedUser.name} to project team`
          }
        : candidate
    );
    appendEvent(state, currentUser.name, `Invited ${invitedUser.name} to project team`, projectId);
  }

  const saved = await saveManagement(snapshot, state, { project: getProject(state, projectId), user: temporaryPassword ? invitedUser : undefined });
  return {
    ...buildPayload(saved, userId),
    createdUserId: temporaryPassword ? invitedUser.id : undefined,
    temporaryPassword,
    message: temporaryPassword
      ? `${invitedUser.name} invited. Temporary password: ${temporaryPassword}`
      : `${invitedUser.name} added to ${project.title}.`
  };
}

export async function removeProjectMemberForUser(actor: ProjectActor, projectId: string, memberId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const snapshot = usePostgresStateStore() ? await readManagement({ kind: "team", userId, projectId }, version) : undefined;
  const state = snapshot?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectOwner(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  if (!isProjectMember(project, memberId)) {
    throw new ApiError("That reviewer is not a member of this project.", 404);
  }
  const ownerIds = getProjectOwnerIds(project);
  if (ownerIds.includes(memberId) && ownerIds.length === 1) {
    throw new ApiError("The last project owner cannot be removed.");
  }

  const removedUser = getUser(state, memberId);
  const nextMemberIds = project.memberIds.filter((candidateId) => candidateId !== memberId);
  const nextOwnerIds = ownerIds.filter((ownerId) => ownerId !== memberId);
  state.projects = state.projects.map((candidate) =>
    candidate.id === projectId
      ? {
          ...candidate,
          ownerId: nextOwnerIds[0] ?? candidate.ownerId,
          ownerIds: nextOwnerIds,
          memberIds: nextMemberIds,
          reviewers: nextMemberIds.length,
          updatedAt: toEuToday(),
          lastEvent: `Removed ${removedUser?.name ?? "user"} from project team`
        }
      : candidate
  );
  appendEvent(state, currentUser.name, `Removed ${removedUser?.name ?? "user"} from project team`, projectId);
  const saved = await saveManagement(snapshot, state, { project: getProject(state, projectId) });

  return buildPayload(saved, userId);
}

export async function saveExtractionTemplateForUser(actor: ProjectActor, projectId: string, input: ExtractionTemplateInput): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectOwner(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const title = input.title?.trim() || "Data Template";
  const fields = sanitizeExtractionTemplateFields(input.fields ?? []);
  if (fields.length === 0) {
    throw new ApiError("Add at least one data extraction field.");
  }

  const now = new Date().toISOString();
  const existingTemplate =
    state.extractionTemplates.find((template) => template.projectId === projectId && template.isActive) ??
    state.extractionTemplates.find((template) => template.projectId === projectId);
  const fieldsChanged = existingTemplate ? !areExtractionTemplateFieldsCompatible(existingTemplate.fields, fields) : false;
  const template: ExtractionTemplate = existingTemplate
    ? {
        ...existingTemplate,
        title,
        fields,
        updatedAt: now,
        isActive: true
      }
    : {
        id: createId("template"),
        projectId,
        title,
        version: 1,
        fields,
        createdByUserId: currentUser.id,
        createdByUserName: currentUser.name,
        createdAt: now,
        updatedAt: now,
        isActive: true
      };

  state.extractionTemplates = [
    template,
    ...state.extractionTemplates.filter((candidate) => candidate.projectId !== projectId)
  ];
  if (fieldsChanged) {
    state.extractionResponses = state.extractionResponses.filter((response) => response.projectId !== projectId);
    state.extractionConsensus = state.extractionConsensus.filter((consensus) => consensus.projectId !== projectId);
    state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
      (checkout) => !(getScreeningCheckoutStage(checkout) === "extraction" && checkout.projectId === projectId)
    );
  } else {
    state.extractionResponses = state.extractionResponses.filter(
      (response) => response.projectId !== projectId || response.templateId === template.id
    );
    state.extractionConsensus = state.extractionConsensus.filter(
      (consensus) => consensus.projectId !== projectId || consensus.templateId === template.id
    );
    state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
      (checkout) =>
        !(
          getScreeningCheckoutStage(checkout) === "extraction" &&
          checkout.projectId === projectId &&
          checkout.templateId !== template.id
        )
    );
  }
  appendEvent(
    state,
    currentUser.name,
    existingTemplate
      ? fieldsChanged
        ? `Updated data extraction schema ${title} and reset extraction responses`
        : `Updated data extraction schema ${title}`
      : `Created data extraction schema ${title}`,
    projectId
  );
  refreshProjectWorkflowSummary(state, projectId);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function saveExtractionResponseForUser(actor: ProjectActor, projectId: string, input: ExtractionResponseInput): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const template = state.extractionTemplates.find(
    (candidate) => candidate.id === input.templateId && candidate.projectId === projectId && candidate.isActive
  );
  if (!template) {
    throw new ApiError("Create an active data template before extracting study data.", 404);
  }

  const report = state.reports.find((candidate) => candidate.id === input.reportId && candidate.projectId === projectId);
  const study = state.studies.find((candidate) => candidate.id === (input.studyId || report?.studyId) && candidate.projectId === projectId);
  if (!report || !study || report.studyId !== study.id) {
    throw new ApiError("Choose an included report before submitting extraction data.", 404);
  }
  if (study.stage !== "extraction") {
    throw new ApiError("Data extraction is available only after full-text inclusion.");
  }

  const values = validateExtractionValues(template, input.values ?? {});
  const now = new Date().toISOString();
  const existingResponse = state.extractionResponses.find(
    (response) =>
      response.projectId === projectId &&
      response.reportId === report.id &&
      response.templateId === template.id &&
      response.userId === userId
  );
  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts);
  if (!existingResponse) {
    const submittedResponses = getCurrentExtractionResponses(state.extractionResponses, projectId, report.id, template.id);
    if (submittedResponses.length >= project.extractionRequiredVotes) {
      throw new ApiError("This report already has the required independent extraction submissions.");
    }
    const hasActiveCheckout = state.screeningCheckouts.some(
      (checkout) =>
        getScreeningCheckoutStage(checkout) === "extraction" &&
        checkout.projectId === projectId &&
        checkout.reportId === report.id &&
        checkout.templateId === template.id &&
        checkout.userId === userId
    );
    if (!hasActiveCheckout) {
      const checkoutCapacity = getExtractionCheckoutCapacity(project, report.id, template.id, state.extractionResponses);
      const activeExtractionCheckouts = getEligibleExtractionCheckouts(
        projectId,
        report.id,
        template.id,
        state.extractionResponses,
        state.screeningCheckouts
      );
      if (checkoutCapacity <= 0 || activeExtractionCheckouts.length >= checkoutCapacity) {
        throw new ApiError("This report is no longer checked out to you. Open the next active extraction report to continue.");
      }

      // Re-acquire checkout atomically here so immediate submissions after page open do not fail on timing races.
      const checkoutTime = Date.now();
      state.screeningCheckouts.push({
        projectId,
        stage: "extraction",
        checkoutId: createId("checkout"),
        studyId: report.studyId,
        reportId: report.id,
        templateId: template.id,
        userId,
        checkedOutAt: new Date(checkoutTime).toISOString(),
        expiresAt: new Date(checkoutTime + getCheckoutTtlMs("extraction", state.reviewSettings)).toISOString()
      });
    }
  }
  const nextResponse: ExtractionResponse = {
    id: existingResponse?.id ?? createId("extraction"),
    projectId,
    studyId: study.id,
    reportId: report.id,
    templateId: template.id,
    userId,
    userName: currentUser.name,
    values,
    isSubmitted: true,
    createdAt: existingResponse?.createdAt ?? now,
    updatedAt: now,
    submittedAt: now
  };

  state.extractionResponses = [
    ...state.extractionResponses.filter((response) => response.id !== existingResponse?.id),
    nextResponse
  ];
  state.screeningCheckouts = state.screeningCheckouts.filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "extraction" &&
        checkout.projectId === projectId &&
        checkout.reportId === report.id &&
        checkout.templateId === template.id &&
        checkout.userId === userId
      )
  );
  appendEvent(state, currentUser.name, `Submitted data extraction for ${report.title}`, report.id);
  refreshProjectWorkflowSummary(state, projectId, [report.id]);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function saveExtractionConsensusForUser(actor: ProjectActor, projectId: string, input: ExtractionConsensusInput): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const report = state.reports.find((candidate) => candidate.id === input.reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Choose an included report before finalizing consensus.", 404);
  }

  const template = state.extractionTemplates.find(
    (candidate) => candidate.id === (input.templateId ?? "") && candidate.projectId === projectId && candidate.isActive
  );
  if (!template) {
    throw new ApiError("Create an active data template before resolving extraction conflicts.", 404);
  }

  const context = createProjectWorkflowContext(state, project);
  const draft = buildExtractionConsensusDraft(state, project, report.id, template, context);
  if (!draft) {
    throw new ApiError("Consensus is not ready yet. Collect all required independent extraction submissions first.", 400);
  }

  const mergedValues: Record<string, unknown> = { ...draft.autoResolvedValues };
  const incomingValues = input.resolvedValues ?? {};
  for (const fieldId of draft.flaggedFieldIds) {
    if (!(fieldId in incomingValues)) {
      const field = template.fields.find((candidate) => candidate.id === fieldId);
      throw new ApiError(`${field?.title ?? "A flagged field"} requires an arbitration decision before finalization.`);
    }
    mergedValues[fieldId] = incomingValues[fieldId];
  }

  const resolvedValues = validateExtractionValues(template, mergedValues);
  const now = new Date().toISOString();
  const existingConsensus = state.extractionConsensus.find(
    (consensus) =>
      consensus.projectId === projectId && consensus.reportId === report.id && consensus.templateId === template.id
  );

  const finalizedConsensus: ExtractionConsensus = {
    id: existingConsensus?.id ?? createId("consensus"),
    projectId,
    studyId: report.studyId,
    reportId: report.id,
    templateId: template.id,
    requiredVotes: project.extractionRequiredVotes,
    reviewerResponseIds: draft.reviewerResponseIds,
    sourceFingerprint: draft.sourceFingerprint,
    flaggedFieldIds: draft.flaggedFieldIds,
    resolvedValues,
    status: "finalized",
    createdAt: existingConsensus?.createdAt ?? now,
    updatedAt: now,
    finalizedAt: now,
    finalizedByUserId: currentUser.id,
    finalizedByUserName: currentUser.name
  };

  state.extractionConsensus = [
    ...state.extractionConsensus.filter((consensus) => consensus.id !== existingConsensus?.id),
    finalizedConsensus
  ];
  context.consensusByReportAndTemplate.set(extractionConsensusKey(report.id, template.id), finalizedConsensus);
  appendEvent(state, currentUser.name, `Finalized extraction consensus for ${report.title}`, report.id);
  syncProjectWorkflowCounts(state, projectId, context);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function createImportBatchForUser(
  actor: ProjectActor,
  projectId: string,
  input: {
    format?: ImportBatch["format"];
    filename?: string;
    byteSize?: number;
    content?: string;
  },
  onProgress?: (progress: LoadProgress) => void | Promise<void>
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  await onProgress?.({ label: "Loading review data", detail: "Preparing the review for this import." });
  const initial = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  if (initial?.legacy && !await initial.commit()) throw new ApiError("The review changed during setup. Please try again.", 409);
  const state = initial?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  if (!input.format || !["ris", "bib"].includes(input.format)) {
    throw new ApiError("Choose a RIS or BibTeX file to import.");
  }

  const filename = input.filename?.trim() || `${input.format}-import.${input.format === "bib" ? "bib" : "ris"}`;
  const content = input.content ?? "";
  await onProgress?.({ label: "Parsing citations", detail: `Reading citation entries in ${filename}.` });
  const parsedCitations = parseCitationFile(input.format, content);
  const records = parsedCitations.length;
  await onProgress?.({ label: "Preparing citations", detail: `${records} citation entries parsed. Checking metadata and PDF links.` });
  const importFileWarnings: string[] = [];
  if (!content.trim()) {
    importFileWarnings.push("Import file: File is empty or only contains whitespace.");
  }
  const sourceName = input.format === "bib" ? "BibTeX upload" : "RIS upload";
  const now = new Date();
  const pdfLinks = parsedCitations.filter((citation) => citation.pdfUrl).length;
  const batchId = createId("imp");
  const nextImportItemId = getNextImportItemId(state, projectId);
  const importedStudies: Study[] = parsedCitations.map((citation, index) => ({
    id: createId("study"),
    importItemId: nextImportItemId + index,
    projectId,
    importBatchId: batchId,
    title: citation.title,
    abstract: citation.abstract,
    authors: citation.authors,
    journal: citation.journal,
    year: citation.year,
    doi: citation.doi,
    source: sourceName,
    stage: "title_abstract",
    keywords: citation.keywords,
    comments: [],
    pdfUrl: citation.pdfUrl || undefined,
    rawCitation: citation.rawCitation,
    parserWarnings: citation.warnings
  }));
  const parserWarningMessages = [...buildImportWarningMessages(importedStudies), ...importFileWarnings];
  const parserWarnings = parserWarningMessages.length;
  const batch: ImportBatch = {
    id: batchId,
    projectId,
    sourceName,
    format: input.format,
    filename,
    status: parserWarnings > 0 ? "needs_review" : "parsed",
    records,
    parserWarnings,
    parserWarningMessages,
    pdfLinks,
    pdfsRetrieved: 0,
    pdfRetrievalFailures: 0,
    uploadedBy: currentUser.name,
    uploadedByUserId: currentUser.id,
    uploadedAt: now.toISOString().slice(0, 16).replace("T", " ")
  };
  const importedReports = importedStudies
    .filter((study) => study.pdfUrl)
    .map((study) => createReportForStudy(projectId, study, study.pdfUrl));

  state.imports.unshift(batch);
  state.studies.unshift(...importedStudies);
  state.reports.unshift(...importedReports);
  await onProgress?.({ label: "Checking duplicate candidates", detail: `Comparing ${records} imported citations with the review. Larger imports can take longer.` });
  if (importedReports.length > 0) {
    await retrieveImportedPdfReports(state, projectId, batch.id, importedReports, currentUser, onProgress);
  }
  await onProgress?.({ label: "Saving import", detail: "Saving citations, duplicate candidates, and retrieval results." });
  const importedStudyIds = new Set(importedStudies.map((study) => study.id));
  const savedState = await persistImportBatchForUser(userId, projectId, {
    batch: state.imports.find((candidate) => candidate.id === batch.id)!,
    studies: importedStudies,
    reports: state.reports.filter((report) => report.projectId === projectId && importedStudyIds.has(report.studyId)),
    fileWarnings: importFileWarnings
  }, initial?.version);
  await onProgress?.({ label: "Preparing updated review", detail: "The import is saved. Preparing the updated citation list." });
  const refreshedBatch = savedState.imports.find((candidate) => candidate.id === batch.id);

  return {
    ...projectPayload(savedState, userId, projectId),
    message:
      refreshedBatch && (refreshedBatch.pdfLinks ?? 0) > 0
        ? `${filename} imported with ${refreshedBatch.pdfsRetrieved ?? 0} of ${refreshedBatch.pdfLinks ?? 0} linked PDFs retrieved.`
        : `${filename} imported and stored on the server.`
  };
}

export async function markImportBatchReviewedForUser(
  actor: ProjectActor,
  projectId: string,
  importId: string,
  input: { sourceName?: string; filename?: string } = {}
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const sourceName = input.sourceName?.trim();
  const filename = input.filename?.trim();
  if ((input.sourceName !== undefined && !sourceName) || (input.filename !== undefined && !filename)) {
    throw new ApiError("Source and filename are required.");
  }

  let reviewedFilename = importId;
  let found = false;
  state.imports = state.imports.map((batch) => {
    if (batch.id !== importId || batch.projectId !== projectId) {
      return batch;
    }
    found = true;
    reviewedFilename = filename || batch.filename;
    return {
      ...batch,
      sourceName: sourceName || batch.sourceName,
      filename: filename || batch.filename,
      status: "parsed",
      parserWarnings: 0,
      parserWarningMessages: []
    };
  });

  if (!found) {
    throw new ApiError("Import batch not found.", 404);
  }

  state.studies = state.studies.map((study) =>
    study.projectId === projectId && study.importBatchId === importId ? { ...study, parserWarnings: [] } : study
  );
  syncProjectAfterImportChange(state, projectId, `Reviewed parser warnings for ${reviewedFilename}`);
  appendEvent(state, currentUser.name, `Reviewed parser warnings for ${reviewedFilename}`, projectId);
  await saveProjectEdit(edit, state);
  return {
    ...projectPayload(state, userId, projectId),
    message: `Saved details and marked ${reviewedFilename} reviewed.`
  };
}

export async function updateImportBatchForUser(
  actor: ProjectActor,
  projectId: string,
  importId: string,
  input: { sourceName?: string; filename?: string }
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const sourceName = input.sourceName?.trim() ?? "";
  const filename = input.filename?.trim() ?? "";
  if (!sourceName || !filename) {
    throw new ApiError("Source and filename are required.");
  }

  let found = false;
  state.imports = state.imports.map((batch) => {
    if (batch.id !== importId || batch.projectId !== projectId) {
      return batch;
    }
    found = true;
    return {
      ...batch,
      sourceName,
      filename
    };
  });

  if (!found) {
    throw new ApiError("Import batch not found.", 404);
  }

  syncProjectAfterImportChange(state, projectId, `Updated import ${filename}`);
  appendEvent(state, currentUser.name, `Updated import ${filename}`, projectId);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function deleteImportBatchForUser(actor: ProjectActor, projectId: string, importId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const batch = state.imports.find((candidate) => candidate.id === importId && candidate.projectId === projectId);
  if (!batch) {
    throw new ApiError("Import batch not found.", 404);
  }

  const removedStudyIds = new Set(
    state.studies
      .filter((study) => study.projectId === projectId && study.importBatchId === importId)
      .map((study) => study.id)
  );
  state.imports = state.imports.filter((candidate) => candidate.id !== importId || candidate.projectId !== projectId);
  state.studies = state.studies.filter((study) => study.projectId !== projectId || study.importBatchId !== importId);
  state.reports = state.reports.filter((report) => !removedStudyIds.has(report.studyId));
  state.extractionResponses = state.extractionResponses.filter(response => !removedStudyIds.has(response.studyId));
  state.extractionConsensus = state.extractionConsensus.filter(consensus => !removedStudyIds.has(consensus.studyId));
  state.screeningCheckouts = state.screeningCheckouts.filter(checkout => !removedStudyIds.has(checkout.studyId ?? ""));
  state.decisions = state.decisions.filter((decision) => !removedStudyIds.has(decision.studyId));
  state.dedupCandidates = state.dedupCandidates.filter(
    (candidate) => !removedStudyIds.has(candidate.recordA.id) && !removedStudyIds.has(candidate.recordB.id)
  );

  syncProjectAfterImportChange(state, projectId, `Deleted import ${batch.filename}`);
  appendEvent(state, currentUser.name, `Deleted import ${batch.filename}`, projectId);
  await saveProjectEdit(edit, state);
  return {
    ...projectPayload(state, userId, projectId),
    message: `Deleted ${batch.filename} and ${removedStudyIds.size} citation ${removedStudyIds.size === 1 ? "entry" : "entries"}.`
  };
}

export async function updateStudyCommentForUser(
  actor: ProjectActor,
  projectId: string,
  studyId: string,
  input: { comment: string }
): Promise<AppMutationPayload> {
  if (typeof input.comment !== "string") {
    throw new ApiError("Paper comment must be text.");
  }
  const text = input.comment.trim();
  if (text.length > 10_000) {
    throw new ApiError("Paper comment must be 10,000 characters or fewer.");
  }

  return withReviewMutation(actor, projectId, (state, userId) => {
    const currentUser = getUser(state, userId);
    if (!currentUser) {
      throw new ApiError("Your session is no longer valid. Sign in again.", 401);
    }
    requireProjectMember(state, projectId, userId);
    const study = state.studies.find((item) => item.id === studyId && item.projectId === projectId);
    if (!study) {
      throw new ApiError("Paper not found in this project.", 404);
    }

    const comments = study.comments ?? [];
    const existing = comments.find((comment) => comment.userId === userId);
    const now = new Date().toISOString();
    study.comments = comments.filter((comment) => comment.userId !== userId);
    if (text) {
      const comment: PaperComment = {
        userId: currentUser.id,
        userName: currentUser.name,
        text,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      study.comments.push(comment);
    }
    if ((existing?.text ?? "") !== text) {
      appendEvent(state, currentUser.name, text ? "Updated paper comment" : "Removed paper comment", studyId, currentUser.id);
    }
    return buildPayload(state, userId);
  });
}

export async function updateImportStudyForUser(
  actor: ProjectActor,
  projectId: string,
  importId: string,
  studyId: string,
  input: {
    title?: string;
    abstract?: string;
    authors?: string | string[];
    journal?: string;
    year?: string | number;
    doi?: string;
    keywords?: string | string[];
  }
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const batch = state.imports.find((candidate) => candidate.id === importId && candidate.projectId === projectId);
  if (!batch) {
    throw new ApiError("Import batch not found.", 404);
  }

  const title = input.title?.trim() ?? "";
  const abstract = input.abstract?.trim() || "No abstract was provided by the imported record.";
  const journal = input.journal?.trim() || "Unspecified source";
  const year = typeof input.year === "number" ? input.year : parseYear(String(input.year ?? ""));
  if (!title) {
    throw new ApiError("Citation title is required.");
  }

  let found = false;
  let updatedStudy: Study | undefined;
  state.studies = state.studies.map((study) => {
    if (study.id !== studyId || study.projectId !== projectId || study.importBatchId !== importId) {
      return study;
    }
    found = true;
    updatedStudy = {
      ...study,
      title,
      abstract,
      authors: normalizeListInput(input.authors),
      journal,
      year,
      doi: normalizeDoi(input.doi ?? ""),
      keywords: normalizeListInput(input.keywords, true),
      parserWarnings: collectCitationWarnings(title, year)
    };
    return updatedStudy;
  });

  if (!found) {
    throw new ApiError("Citation entry not found.", 404);
  }
  const studyForReport = updatedStudy;
  if (studyForReport) {
    state.reports = state.reports.map((report) =>
      report.studyId === studyId && report.projectId === projectId
        ? {
            ...report,
            title: studyForReport.title,
            citation: formatStudyCitation(studyForReport)
          }
        : report
    );
  }

  syncImportBatchAfterStudyChange(state, projectId, importId, true);
  syncDedupCandidatesForProject(state, projectId);
  syncProjectAfterImportChange(state, projectId, `Updated imported citation in ${batch.filename}`);
  appendEvent(state, currentUser.name, `Updated imported citation in ${batch.filename}`, studyId);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function deleteImportStudyForUser(actor: ProjectActor, projectId: string, importId: string, studyId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const batch = state.imports.find((candidate) => candidate.id === importId && candidate.projectId === projectId);
  const study = state.studies.find((candidate) => candidate.id === studyId && candidate.projectId === projectId && candidate.importBatchId === importId);
  if (!batch || !study) {
    throw new ApiError("Citation entry not found.", 404);
  }

  state.studies = state.studies.filter((candidate) => candidate.id !== studyId);
  state.reports = state.reports.filter((report) => report.studyId !== studyId);
  state.extractionResponses = state.extractionResponses.filter((response) => response.studyId !== studyId);
  state.extractionConsensus = state.extractionConsensus.filter((consensus) => consensus.studyId !== studyId);
  state.screeningCheckouts = state.screeningCheckouts.filter(checkout => checkout.studyId !== studyId);
  state.decisions = state.decisions.filter((decision) => decision.studyId !== studyId);
  state.dedupCandidates = state.dedupCandidates.filter((candidate) => candidate.recordA.id !== studyId && candidate.recordB.id !== studyId);
  syncImportBatchAfterStudyChange(state, projectId, importId, batch.parserWarnings > 0 || batch.status === "needs_review");
  syncDedupCandidatesForProject(state, projectId);
  syncProjectAfterImportChange(state, projectId, `Deleted imported citation from ${batch.filename}`);
  appendEvent(state, currentUser.name, `Deleted imported citation from ${batch.filename}`, studyId);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function markImportStudyReviewedForUser(actor: ProjectActor, projectId: string, importId: string, studyId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const batch = state.imports.find((candidate) => candidate.id === importId && candidate.projectId === projectId);
  const study = state.studies.find((candidate) => candidate.id === studyId && candidate.projectId === projectId && candidate.importBatchId === importId);
  if (!batch || !study) {
    throw new ApiError("Citation entry not found.", 404);
  }

  state.studies = state.studies.map((candidate) =>
    candidate.id === studyId && candidate.projectId === projectId && candidate.importBatchId === importId
      ? { ...candidate, parserWarnings: [] }
      : candidate
  );
  syncImportBatchAfterStudyChange(state, projectId, importId, true);
  syncProjectAfterImportChange(state, projectId, `Reviewed imported citation in ${batch.filename}`);
  appendEvent(state, currentUser.name, `Reviewed imported citation in ${batch.filename}`, studyId);
  await saveProjectEdit(edit, state);
  return {
    ...projectPayload(state, userId, projectId),
    message: `Marked "${study.title}" reviewed.`
  };
}

export async function addScreeningDecisionForUser(
  actor: ProjectActor,
  input: {
    projectId?: string;
    studyId?: string;
    decisionValue?: DecisionValue;
    note?: string;
  }
): Promise<AppMutationPayload> {
  return withReviewMutation(actor, input.projectId ?? "", (state, userId) => addScreeningDecisionInState(state, userId, input));
}

function addScreeningDecisionInState(state: PersistedState, userId: string, input: Parameters<typeof addScreeningDecisionForUser>[1]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const projectId = input.projectId ?? "";
  const studyId = input.studyId ?? "";
  const project = requireProjectMember(state, projectId, userId);

  if (!studyId || !["include", "exclude", "maybe"].includes(input.decisionValue ?? "")) {
    throw new ApiError("A title/abstract decision must be include, exclude, or maybe.");
  }
  if (!state.studies.some(study => study.id === studyId && study.projectId === projectId)) {
    throw new ApiError("Citation entry not found.", 404);
  }
  if (getConfirmedDuplicateStudyIds(state, projectId).has(studyId)) {
    throw new ApiError("This citation has been excluded as a duplicate and is no longer in the screening queue.");
  }

  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts);
  const previousDecision = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.studyId === studyId &&
      decision.userId === userId &&
      decision.stage === "title_abstract" &&
      decision.isCurrent
  );
  const currentDecisions = getCurrentTitleAbstractDecisions(state.decisions, projectId, studyId);
  const currentEvaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );
  const canAcceptAdditionalVote = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
  if (!previousDecision && currentDecisions.length >= project.abstractRequiredVotes && !canAcceptAdditionalVote) {
    throw new ApiError("This citation already has the required independent votes.");
  }
  const activeStudyCheckouts = getEligibleStudyCheckouts(
    projectId, studyId, state.decisions, state.screeningCheckouts, canAcceptAdditionalVote
  );
  if (canAcceptAdditionalVote && activeStudyCheckouts.some((checkout) => checkout.userId !== userId)) {
    throw new ApiError("Another reviewer is resolving this citation's conflict. Open the next active citation to continue.", 409);
  }
  let hasActiveCheckout = state.screeningCheckouts.some(
    (checkout) =>
      getScreeningCheckoutStage(checkout) === "title_abstract" &&
      checkout.projectId === projectId &&
      checkout.studyId === studyId &&
      checkout.userId === userId
  );
  if ((!previousDecision || canAcceptAdditionalVote) && !hasActiveCheckout) {
    hasActiveCheckout = acquireTitleAbstractCheckoutForUser(state, project, studyId, userId);
  }
  if ((!previousDecision || canAcceptAdditionalVote) && !hasActiveCheckout) {
    throw new ApiError("This citation is no longer checked out to you. Open the next active citation to continue.");
  }

  const nextDecision: Decision = {
    id: createId("dec"),
    projectId,
    studyId,
    stage: "title_abstract",
    userId,
    userName: currentUser.name,
    decisionValue: input.decisionValue as Exclude<DecisionValue, "not_retrieved">,
    note: input.note?.trim() || undefined,
    isCurrent: true,
    supersedesDecisionId: previousDecision?.id,
    createdAt: new Date().toISOString()
  };

  state.decisions = [
    ...state.decisions.map((decision) =>
      previousDecision && decision.id === previousDecision.id ? { ...decision, isCurrent: false } : decision
    ),
    nextDecision
  ];
  state.screeningCheckouts = state.screeningCheckouts.filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "title_abstract" &&
        checkout.projectId === projectId &&
        checkout.studyId === studyId &&
        checkout.userId === userId
      )
  );
  appendEvent(state, currentUser.name, `Voted ${formatDecision(nextDecision.decisionValue)}`, studyId, currentUser.id);
  const context = createProjectWorkflowContext(state, project);
  syncStudyAfterTitleAbstractDecision(state, project, studyId, context);
  refreshWorkflowAfterStudyDecision(state, project, studyId, context);
  acquireNextTitleAbstractCheckoutForUser(state, project, userId, studyId);

  return {
    ...buildPayload(state, userId),
    decisionAction: {
      studyId,
      previousDecisionId: previousDecision?.id
    }
  };
}

function acquireTitleAbstractCheckoutForUser(state: PersistedState, project: ReviewProject, studyId: string, userId: string) {
  const projectId = project.id;
  const study = state.studies.find((candidate) => candidate.id === studyId && candidate.projectId === projectId);
  if (!study || study.stage !== "title_abstract" || getConfirmedDuplicateStudyIds(state, projectId).has(studyId)) {
    return false;
  }

  const previousDecision = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.studyId === studyId &&
      decision.userId === userId &&
      decision.stage === "title_abstract" &&
      decision.isCurrent
  );
  const currentDecisions = getCurrentTitleAbstractDecisions(state.decisions, projectId, studyId);
  const currentEvaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );
  const isConflictCheckout = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
  if (previousDecision && !isConflictCheckout) {
    return false;
  }

  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "title_abstract" &&
        checkout.projectId === projectId &&
        checkout.userId === userId
      )
  );

  const capacity = getTitleAbstractCheckoutCapacity(project, studyId, state.decisions);
  const activeStudyCheckouts = getEligibleStudyCheckouts(
    projectId, studyId, state.decisions, state.screeningCheckouts, isConflictCheckout
  );
  if (capacity <= 0 || activeStudyCheckouts.length >= capacity) {
    return false;
  }

  const now = Date.now();
  state.screeningCheckouts.push({
    projectId,
    stage: "title_abstract",
    checkoutId: createId("checkout"),
    studyId,
    userId,
    checkedOutAt: new Date(now).toISOString(),
    expiresAt: new Date(now + getCheckoutTtlMs("title_abstract", state.reviewSettings)).toISOString()
  });
  return true;
}

function acquireNextTitleAbstractCheckoutForUser(state: PersistedState, project: ReviewProject, userId: string, previousStudyId?: string) {
  const projectStudies = state.studies
    .filter((study) => study.projectId === project.id && study.stage === "title_abstract")
    .slice()
    .sort(compareStudiesByImportItemId);
  const activeStudies = getActiveTitleAbstractStudies(project, projectStudies, state.decisions, userId);
  const orderedCandidates = [
    ...activeStudies.filter((study) => study.id !== previousStudyId),
    ...activeStudies.filter((study) => study.id === previousStudyId)
  ];

  for (const study of orderedCandidates) {
    if (acquireTitleAbstractCheckoutForUser(state, project, study.id, userId)) {
      return study.id;
    }
  }
  return null;
}

export async function updateScreeningCheckoutForUser(
  actor: ProjectActor,
  input: {
    projectId?: string;
    studyId?: string;
    reportId?: string;
    templateId?: string;
    checkoutId?: string;
    stage?: string;
    action?: string;
  }
): Promise<AppMutationPayload> {
  return withReviewMutation(actor, input.projectId ?? "", (state, userId) => updateScreeningCheckoutInState(state, userId, input));
}

function updateScreeningCheckoutInState(state: PersistedState, userId: string, input: Parameters<typeof updateScreeningCheckoutForUser>[1]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const projectId = input.projectId ?? "";
  const stage = input.stage === "extraction" ? "extraction" : input.stage === "full_text" ? "full_text" : "title_abstract";
  const action = input.action === "release" ? "release" : "acquire";
  const checkoutId = input.checkoutId?.trim() || "";
  const project = requireProjectMember(state, projectId, userId);

  if (stage === "extraction") {
    const reportId = input.reportId ?? "";
    const templateId = input.templateId ?? "";
    const template = state.extractionTemplates.find(
      (candidate) => candidate.id === templateId && candidate.projectId === projectId && candidate.isActive
    );
    if (!template) {
      throw new ApiError("Create an active data template before extracting study data.", 404);
    }

    const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
    const study = state.studies.find((candidate) => candidate.id === report?.studyId && candidate.projectId === projectId);
    if (!report || !study) {
      throw new ApiError("Choose an included report before extracting study data.", 404);
    }
    if (study.stage !== "extraction") {
      throw new ApiError("Data extraction is available only after full-text inclusion.");
    }

    state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
      (checkout) =>
        !(
          getScreeningCheckoutStage(checkout) === "extraction" &&
          checkout.projectId === projectId &&
          checkout.userId === userId &&
          // Acquiring replaces every checkout the user holds in this stage, so skipped studies never linger.
          (action !== "release" || (
            checkout.reportId === reportId &&
            checkout.templateId === template.id &&
            (!checkoutId || checkout.checkoutId === checkoutId)
          ))
        )
    );

    if (action === "release") {
      return buildPayload(state, userId);
    }

    const existingResponse = state.extractionResponses.find(
      (response) =>
        response.projectId === projectId &&
        response.reportId === reportId &&
        response.templateId === template.id &&
        response.userId === userId &&
        response.isSubmitted
    );
    if (existingResponse) {
      return {
        ...buildPayload(state, userId),
        message: "You have already submitted extraction data for this report."
      };
    }

    const capacity = getExtractionCheckoutCapacity(project, reportId, template.id, state.extractionResponses);
    const activeExtractionCheckouts = getEligibleExtractionCheckouts(
      projectId,
      reportId,
      template.id,
      state.extractionResponses,
      state.screeningCheckouts
    );
    if (capacity <= 0 || activeExtractionCheckouts.length >= capacity) {
      return {
        ...buildPayload(state, userId),
        message: "This report is already checked out by enough extraction reviewers."
      };
    }

    const now = Date.now();
    state.screeningCheckouts.push({
      projectId,
      stage: "extraction",
      checkoutId: checkoutId || createId("checkout"),
      studyId: report.studyId,
      reportId,
      templateId: template.id,
      userId,
      checkedOutAt: new Date(now).toISOString(),
      expiresAt: new Date(now + getCheckoutTtlMs("extraction", state.reviewSettings)).toISOString()
    });
    return buildPayload(state, userId);
  }

  if (stage === "full_text") {
    const reportId = input.reportId ?? "";
    const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
    if (!report) {
      throw new ApiError("Report not found.", 404);
    }

    state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
      (checkout) =>
        !(
          getScreeningCheckoutStage(checkout) === "full_text" &&
          checkout.projectId === projectId &&
          checkout.userId === userId &&
          (action !== "release" || (
            checkout.reportId === reportId &&
            (!checkoutId || checkout.checkoutId === checkoutId)
          ))
        )
    );

    if (action === "release") {
      return buildPayload(state, userId);
    }

    const previousDecision = state.decisions.find(
      (decision) =>
        decision.projectId === projectId &&
        decision.reportId === reportId &&
        decision.userId === userId &&
        decision.stage === "full_text" &&
        decision.isCurrent
    );
    const currentDecisions = getCurrentFullTextDecisions(state.decisions, projectId, reportId);
    const requiredVotes = report.fullTextRequiredVotes ?? project.fullTextRequiredVotes;
    const currentEvaluation = evaluateStage(
      "full_text",
      currentDecisions.map((decision) => decision.decisionValue),
      requiredVotes,
      project.maybePolicy
    );
    const isConflictCheckout = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
    if (previousDecision && !isConflictCheckout) {
      return {
        ...buildPayload(state, userId),
        message: "You have already voted on this report."
      };
    }

    const capacity = getFullTextCheckoutCapacity(project, report, state.decisions);
    const activeReportCheckouts = getEligibleReportCheckouts(
      projectId, reportId, state.decisions, state.screeningCheckouts, isConflictCheckout
    );
    if (capacity <= 0 || activeReportCheckouts.length >= capacity) {
      return {
        ...buildPayload(state, userId),
        message: "This report is already checked out by enough reviewers."
      };
    }

    const now = Date.now();
    state.screeningCheckouts.push({
      projectId,
      stage: "full_text",
      checkoutId: checkoutId || createId("checkout"),
      studyId: report.studyId,
      reportId,
      userId,
      checkedOutAt: new Date(now).toISOString(),
      expiresAt: new Date(now + getCheckoutTtlMs("full_text", state.reviewSettings)).toISOString()
    });
    return buildPayload(state, userId);
  }

  const studyId = input.studyId ?? "";
  const study = state.studies.find((candidate) => candidate.id === studyId && candidate.projectId === projectId);
  if (!study) {
    throw new ApiError("Citation entry not found.", 404);
  }
  if (getConfirmedDuplicateStudyIds(state, projectId).has(studyId)) {
    return {
      ...buildPayload(state, userId),
      message: "This citation has been excluded as a duplicate."
    };
  }

  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
    (checkout) =>
      !(
          getScreeningCheckoutStage(checkout) === "title_abstract" &&
          checkout.projectId === projectId &&
          checkout.userId === userId &&
          (action !== "release" || (
            checkout.studyId === studyId &&
            (!checkoutId || checkout.checkoutId === checkoutId)
          ))
        )
    );

  if (action === "release") {
    return buildPayload(state, userId);
  }

  const previousDecision = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.studyId === studyId &&
      decision.userId === userId &&
      decision.stage === "title_abstract" &&
      decision.isCurrent
  );
  const currentDecisions = getCurrentTitleAbstractDecisions(state.decisions, projectId, studyId);
  const currentEvaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );
  const isConflictCheckout = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
  if (previousDecision && !isConflictCheckout) {
    return {
      ...buildPayload(state, userId),
      message: "You have already voted on this citation."
    };
  }

  const capacity = getTitleAbstractCheckoutCapacity(project, studyId, state.decisions);
  const activeStudyCheckouts = getEligibleStudyCheckouts(
    projectId, studyId, state.decisions, state.screeningCheckouts, isConflictCheckout
  );
  if (capacity <= 0 || activeStudyCheckouts.length >= capacity) {
    return {
      ...buildPayload(state, userId),
      message: "This citation is already checked out by enough reviewers."
    };
  }

  const now = Date.now();
  state.screeningCheckouts.push({
    projectId,
    stage: "title_abstract",
    checkoutId: checkoutId || createId("checkout"),
    studyId,
    userId,
    checkedOutAt: new Date(now).toISOString(),
    expiresAt: new Date(now + getCheckoutTtlMs("title_abstract", state.reviewSettings)).toISOString()
  });
  return buildPayload(state, userId);
}

export async function getReportsForProjectForUser(actor: ProjectActor, projectId: string, reportId?: string) {
  const { id: userId, version } = projectIdentity(actor);
  if (usePostgresStateStore()) {
    const { status, reports } = await getPostgresProjectReports(userId, projectId, [...demoUserIds], reportId, version);
    if (status === 401) throw new ApiError("Your session is no longer valid. Sign in again.", 401);
    if (status !== 200) throw new ApiError("You do not have access to that project.", 403);
    return reports.map(normalizeReport);
  }
  const state = readFileProjectState(actor);
  requireProjectMember(state, projectId, userId);
  return state.reports.filter((report) => report.projectId === projectId && (reportId === undefined || report.id === reportId));
}

export async function getConsensusExtractionCsvForUser(actor: ProjectActor, projectId: string) {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  const project = requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const template = state.extractionTemplates.find((candidate) => candidate.projectId === projectId && candidate.isActive);
  if (!template) {
    throw new ApiError("Create and activate an extraction template before exporting CSV.", 404);
  }

  const includedStudies = state.studies.filter((study) => study.projectId === projectId && study.stage === "extraction");
  if (includedStudies.length === 0) {
    throw new ApiError("No included studies are ready for extraction export.", 400);
  }

  const includedStudyIds = new Set(includedStudies.map((study) => study.id));
  const includedReports = state.reports.filter((report) => report.projectId === projectId && includedStudyIds.has(report.studyId));
  if (includedReports.length === 0) {
    throw new ApiError("No included reports are ready for extraction export.", 400);
  }

  const fieldsWithHeaders = buildConsensusFieldHeaders(template.fields);
  const metadataHeaders = ["study_id", "report_id", "import_item_id", "study_title", "journal", "year", "doi"];
  const headers = [...metadataHeaders, ...fieldsWithHeaders.map((field) => field.header)];
  const rows: string[][] = [];
  let unresolvedReports = 0;
  const context = createProjectWorkflowContext(state, project);

  for (const report of includedReports) {
    const study = context.studiesById.get(report.studyId);
    if (!study) {
      continue;
    }

    const draft = buildExtractionConsensusDraft(state, project, report.id, template, context);
    if (!draft) {
      unresolvedReports += 1;
      continue;
    }

    const consensus = context.consensusByReportAndTemplate.get(extractionConsensusKey(report.id, template.id));
    const finalizedConsensus = consensus?.status === "finalized" ? consensus : undefined;
    const finalizedAt = Date.parse(finalizedConsensus?.finalizedAt ?? "");
    const consensusIsCurrent = Boolean(finalizedConsensus && Number.isFinite(finalizedAt) && finalizedAt >= draft.latestSubmittedAt);
    if (!consensusIsCurrent || !finalizedConsensus) {
      unresolvedReports += 1;
      continue;
    }

    const consensusValues = fieldsWithHeaders.map((field) => formatNormalizedExtractionValue(normalizeExtractionResponseValue(finalizedConsensus.resolvedValues[field.id])));

    rows.push([
      study.id,
      report.id,
      Number.isInteger(study.importItemId) ? String(study.importItemId) : "",
      study.title,
      study.journal,
      study.year > 0 ? String(study.year) : "",
      study.doi,
      ...consensusValues
    ]);
  }

  if (rows.length === 0) {
    throw new ApiError(
      "No consensus extraction records are exportable yet. Resolve extraction discrepancies and ensure required votes are submitted.",
      400
    );
  }

  const csv = toCsv([headers, ...rows]);
  const fileName = `${slugify(project.title) || project.id}-consensus-extraction-${new Date().toISOString().slice(0, 10)}.csv`;
  appendEvent(state, currentUser.name, `Exported consensus extraction CSV (${rows.length} studies)`, projectId);
  await saveProjectEdit(edit, state);

  return {
    fileName,
    csv,
    exportedRows: rows.length,
    unresolvedReports
  };
}

export async function updateReportForUser(
  actor: ProjectActor,
  projectId: string,
  reportId: string,
  input: {
    retrievalStatus?: Report["retrievalStatus"];
    decisionValue?: DecisionValue;
    exclusionReasonId?: string;
    note?: string;
  }
): Promise<AppMutationPayload> {
  return withReviewMutation(actor, projectId, (state, userId) => updateReportInState(state, userId, projectId, reportId, input));
}

function updateReportInState(state: PersistedState, userId: string, projectId: Parameters<typeof updateReportForUser>[1], reportId: Parameters<typeof updateReportForUser>[2], input: Parameters<typeof updateReportForUser>[3]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  const project = requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Report not found.", 404);
  }

  if (input.retrievalStatus !== undefined && !isRetrievalStatus(input.retrievalStatus)) {
    throw new ApiError("Choose a valid retrieval status.");
  }
  const nextRetrievalStatus = input.retrievalStatus ?? report.retrievalStatus;
  const hasStoredPdf = Boolean(report.storagePath || report.fileName);
  const hasFullTextVotes = getCurrentFullTextDecisions(state.decisions, projectId, reportId).length > 0;
  if (input.retrievalStatus && nextRetrievalStatus !== "retrieved" && (hasStoredPdf || hasFullTextVotes)) {
    throw new ApiError("A report with a stored PDF or current full-text votes must remain retrieved.");
  }
  const decisionValue = input.decisionValue;
  if (decisionValue && nextRetrievalStatus !== "retrieved") {
    throw new ApiError("Confirm that the full text is retrieved before recording an eligibility decision. PDF upload is optional.");
  }
  if (decisionValue && !["include", "exclude"].includes(decisionValue)) {
    throw new ApiError("A full-text decision must be include or exclude.");
  }
  if (decisionValue === "exclude" && !input.exclusionReasonId?.trim()) {
    throw new ApiError("Choose an exclusion reason for a full-text exclusion.");
  }
  if (decisionValue === "exclude" && project.exclusionReasons.length === 0) {
    throw new ApiError("No exclusion reasons set for this project.");
  }
  if (decisionValue === "exclude" && input.exclusionReasonId && !project.exclusionReasons.includes(input.exclusionReasonId.trim())) {
    throw new ApiError("Choose a valid project exclusion reason.");
  }

  let previousFullTextDecision: Decision | undefined;
  if (decisionValue) {
    state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts);
    previousFullTextDecision = state.decisions.find(
      (decision) =>
        decision.projectId === projectId &&
        decision.reportId === reportId &&
        decision.userId === userId &&
        decision.stage === "full_text" &&
        decision.isCurrent
    );
    const currentDecisions = getCurrentFullTextDecisions(state.decisions, projectId, reportId);
    const requiredVotes = report.fullTextRequiredVotes ?? project.fullTextRequiredVotes;
    const currentEvaluation = evaluateStage(
      "full_text",
      currentDecisions.map((decision) => decision.decisionValue),
      requiredVotes,
      project.maybePolicy
    );
    const canAcceptAdditionalVote = currentEvaluation.state === "conflict" || currentEvaluation.state === "needs_third_vote";
    if (!previousFullTextDecision && currentDecisions.length >= requiredVotes && !canAcceptAdditionalVote) {
      throw new ApiError("This report already has the required independent full-text votes.");
    }
    const activeReportCheckouts = getEligibleReportCheckouts(
      projectId, reportId, state.decisions, state.screeningCheckouts, canAcceptAdditionalVote
    );
    if (canAcceptAdditionalVote && activeReportCheckouts.some((checkout) => checkout.userId !== userId)) {
      throw new ApiError("Another reviewer is resolving this report's conflict. Open the next active report to continue.", 409);
    }
    const hasActiveCheckout = state.screeningCheckouts.some(
      (checkout) =>
        getScreeningCheckoutStage(checkout) === "full_text" &&
        checkout.projectId === projectId &&
        checkout.reportId === reportId &&
        checkout.userId === userId
    );
    if ((!previousFullTextDecision || canAcceptAdditionalVote) && !hasActiveCheckout) {
      const checkoutCapacity = getFullTextCheckoutCapacity(project, report, state.decisions);
      if (checkoutCapacity <= 0 || activeReportCheckouts.length >= checkoutCapacity) {
        throw new ApiError("This report is no longer checked out to you. Open the next active report to continue.");
      }

      // Re-acquire checkout atomically here so immediate votes after page open do not fail on timing races.
      const now = Date.now();
      state.screeningCheckouts.push({
        projectId,
        stage: "full_text",
        studyId: report.studyId,
        reportId,
        userId,
        checkedOutAt: new Date(now).toISOString(),
        expiresAt: new Date(now + getCheckoutTtlMs("full_text", state.reviewSettings)).toISOString()
      });
    }
  }

  state.reports = state.reports.map((candidate) =>
    candidate.id === reportId && candidate.projectId === projectId
      ? {
          ...candidate,
          retrievalStatus: nextRetrievalStatus
        }
      : candidate
  );

  let workflowContext: ProjectWorkflowContext | undefined;
  if (decisionValue) {
    const nextDecision: Decision = {
      id: createId("dec"),
      projectId,
      studyId: report.studyId,
      reportId,
      stage: "full_text",
      userId,
      userName: currentUser.name,
      decisionValue,
      exclusionReasonId: decisionValue === "exclude" ? input.exclusionReasonId?.trim() : undefined,
      note: input.note?.trim() || undefined,
      isCurrent: true,
      supersedesDecisionId: previousFullTextDecision?.id,
      createdAt: new Date().toISOString()
    };
    state.decisions = [
      ...state.decisions.map((decision) =>
        previousFullTextDecision && decision.id === previousFullTextDecision.id ? { ...decision, isCurrent: false } : decision
      ),
      nextDecision
    ];
    state.screeningCheckouts = state.screeningCheckouts.filter(
      (checkout) =>
        !(
          getScreeningCheckoutStage(checkout) === "full_text" &&
          checkout.projectId === projectId &&
          checkout.reportId === reportId &&
          checkout.userId === userId
        )
    );
    appendEvent(state, currentUser.name, `Full-text ${formatDecision(decisionValue)}`, reportId, currentUser.id);
    workflowContext = createProjectWorkflowContext(state, project);
    syncStudyAfterFullTextDecision(state, project, reportId, workflowContext);
  } else if (input.retrievalStatus && isRetrievalStatus(input.retrievalStatus)) {
    if (nextRetrievalStatus === "not_retrieved") {
      state.screeningCheckouts = state.screeningCheckouts.filter(
        (checkout) => !(getScreeningCheckoutStage(checkout) === "full_text" && checkout.projectId === projectId && checkout.reportId === reportId)
      );
    }
    appendEvent(state, currentUser.name, `Updated retrieval status to ${formatRetrievalStatus(nextRetrievalStatus)}`, reportId);
  }

  refreshProjectWorkflowSummary(state, projectId, [reportId], workflowContext);
  return buildPayload(state, userId);
}

export async function uploadReportPdfForUser(
  actor: ProjectActor,
  projectId: string,
  reportId: string,
  input: { fileName?: string; mimeType?: string; size?: number; contentBase64?: string }
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Report not found.", 404);
  }

  const fileName = input.fileName?.trim() ?? "";
  const mimeType = input.mimeType?.trim() ?? "";
  if (!fileName || mimeType !== "application/pdf") {
    throw new ApiError("Upload a PDF file.");
  }

  assertPdfInputWithinSizeLimit(input.contentBase64 ?? "", state.reviewSettings, input.size);
  const buffer = Buffer.from(input.contentBase64 ?? "", "base64");
  const fileVersion = usePostgresStateStore() ? undefined : fs.statSync(/*turbopackIgnore: true*/ dataFilePath(), { bigint: true });
  await storeReportPdfBuffer(state, projectId, reportId, {
    buffer,
    declaredSize: input.size,
    fileName,
    mimeType,
    uploadedByUserId: currentUser.id,
    uploadedByUserName: currentUser.name,
    successNote: "PDF uploaded."
  });

  appendEvent(state, currentUser.name, `Uploaded PDF ${fileName}`, reportId);
  syncProjectWorkflowCounts(state, projectId);
  // A concurrent delete during the upload must not be undone by this snapshot.
  if (fileVersion) {
    const latest = fs.statSync(/*turbopackIgnore: true*/ dataFilePath(), { bigint: true });
    if (latest.ino !== fileVersion.ino || latest.mtimeNs !== fileVersion.mtimeNs) {
      throw new ApiError("The workspace changed while uploading. Refresh the page and try again.", 409);
    }
  }
  const replaced = pdfDeletionJob(report, pdfDeletionTarget(pdfStorage, dataFilePath()));
  await saveProjectEdit(edit, state, replaced);
  if (replaced) await finishPdfDeletion(replaced);
  return projectPayload(state, userId, projectId);
}

async function finishPdfDeletion(job: PdfDeletionJob) {
  try {
    if (job.target !== pdfDeletionTarget(pdfStorage, dataFilePath())) return false;
    await pdfStorage.deletePdf(job);
    if (usePostgresStateStore()) {
      await acknowledgePdfDeletion(job);
    } else {
      // Another request may have edited the workspace while storage was busy.
      const latest = readStateFromJsonFile(dataFilePath());
      if (latest?.pendingPdfDeletions?.some(item => item.id === job.id)) {
        latest.pendingPdfDeletions = latest.pendingPdfDeletions.filter(item => item.id !== job.id);
        writeJsonState(latest);
      }
    }
    return true;
  } catch {
    // The detach has committed. Retain the job, including on an uncertain
    // acknowledgement, and never reconstruct the old attachment from memory.
    console.warn(`PDF cleanup is pending for job ${job.id}.`);
    schedulePdfDeletionRetry();
    return false;
  }
}

export async function retryPendingPdfDeletions(scheduled = false) {
  const target = pdfDeletionTarget(pdfStorage, dataFilePath());
  const jobs = usePostgresStateStore()
    ? await claimPdfDeletions(target, scheduled)
    : (readStateFromJsonFile(dataFilePath())?.pendingPdfDeletions ?? []).filter(job => job.target === target);
  for (const job of jobs) await finishPdfDeletion(job);
}

const cleanupWorker = globalThis as typeof globalThis & { __prismaticaPdfRetry?: NodeJS.Timeout };

export function schedulePdfDeletionRetry() {
  if (cleanupWorker.__prismaticaPdfRetry) return;
  cleanupWorker.__prismaticaPdfRetry = setTimeout(async () => {
    delete cleanupWorker.__prismaticaPdfRetry;
    try {
      await retryPendingPdfDeletions(true);
    } catch {
      console.warn("Could not check the PDF cleanup queue. Retrying in one minute.");
      schedulePdfDeletionRetry();
    }
    if (usePostgresStateStore()) schedulePdfDeletionRetry();
  }, 60_000);
  cleanupWorker.__prismaticaPdfRetry.unref();
}

export async function deleteReportPdfForUser(
  userId: string, projectId: string, reportId: string, expectedChecksum?: string, expectedStoragePath?: string
): Promise<AppMutationPayload> {
  const state = usePostgresStateStore() ? await readWorkspaceState(userId) : readFileState();
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) throw new ApiError("Report not found.", 404);
  if ((expectedChecksum !== undefined && (report.checksum ?? "") !== expectedChecksum) ||
      (expectedStoragePath !== undefined && (report.storagePath ?? "") !== expectedStoragePath)) {
    throw new ApiError("This PDF has been replaced. Refresh the page before deleting it.", 409);
  }
  const job = pdfDeletionJob(report, pdfDeletionTarget(pdfStorage, dataFilePath()));
  if (!job) return { ...buildPayload(state, userId), message: "No PDF is attached." };
  const fileName = report.fileName || report.pdfName || "report.pdf";
  state.reports = state.reports.map((candidate) => candidate.id === reportId && candidate.projectId === projectId
    ? { ...candidate, fileName: undefined, pdfName: undefined, mimeType: undefined, size: undefined,
        checksum: undefined, storagePath: undefined, uploadedByUserId: undefined, uploadedByUserName: undefined,
        isPdfValidated: false, validationNotes: [] }
    : candidate);
  appendEvent(state, currentUser.name, `Deleted PDF ${fileName}`, reportId, userId);
  if (usePostgresStateStore()) {
    const result = await runPostgresStateIo<{ updated: boolean; error?: string; status?: number }>("detach-report-pdf", { userId, job, event: state.events[0] });
    if (!result.updated) throw new ApiError(result.error ?? "The PDF has changed.", result.status ?? 409);
  } else {
    await writeState(state, job);
  }
  const removed = await finishPdfDeletion(job);
  return {
    ...buildPayload(state, userId),
    message: removed ? "PDF deleted." : "PDF detached. Storage cleanup is pending and will retry automatically."
  };
}

export async function getReportPdfForUser(actor: ProjectActor, projectId: string, reportId: string) {
  const [report] = await getReportsForProjectForUser(actor, projectId, reportId);
  if (!report || report.id !== reportId || report.projectId !== projectId) {
    throw new ApiError("Report not found.", 404);
  }
  const storedPdf = await pdfStorage.readPdf({ report, projectId, reportId });
  if (!storedPdf) {
    throw new ApiError("PDF file is not available for this report.", 404);
  }

  return {
    buffer: storedPdf.buffer,
    fileName: report.fileName || report.pdfName || "report.pdf",
    mimeType: report.mimeType || "application/pdf"
  };
}

export async function validateReportPdfForUser(actor: ProjectActor, projectId: string, reportId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  requireProjectMember(state, projectId, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Report not found.", 404);
  }

  if (!report.fileName) {
    throw new ApiError("Upload a PDF before accepting it.");
  }

  const duplicate = report.checksum ? findDuplicateReportChecksum(state, projectId, reportId, report.checksum) : undefined;

  state.reports = state.reports.map((candidate) =>
    candidate.id === reportId && candidate.projectId === projectId
      ? {
          ...candidate,
          isPdfValidated: true,
          validationNotes: duplicate ? [`Duplicate PDF checksum also appears on ${duplicate.title}.`] : ["PDF uploaded."]
        }
      : candidate
  );

  appendEvent(state, currentUser.name, "Accepted uploaded PDF", reportId);
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

export async function undoScreeningDecisionForUser(
  actor: ProjectActor,
  input: { projectId?: string; studyId?: string; previousDecisionId?: string }
): Promise<AppMutationPayload> {
  return withReviewMutation(actor, input.projectId ?? "", (state, userId) => undoScreeningDecisionInState(state, userId, input));
}

function undoScreeningDecisionInState(state: PersistedState, userId: string, input: Parameters<typeof undoScreeningDecisionForUser>[1]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const projectId = input.projectId ?? "";
  const studyId = input.studyId ?? "";
  requireProjectMember(state, projectId, userId);

  const current = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.studyId === studyId &&
      decision.userId === userId &&
      decision.stage === "title_abstract" &&
      decision.isCurrent
  );
  const previous = input.previousDecisionId
    ? state.decisions.find((decision) => decision.id === input.previousDecisionId)
    : undefined;

  if (input.previousDecisionId) {
    if (!previous || previous.projectId !== projectId || previous.studyId !== studyId ||
        previous.userId !== userId || previous.stage !== "title_abstract" || previous.isCurrent) {
      throw new ApiError("Choose a previous screening decision for this citation.");
    }
    if (current?.supersedesDecisionId !== previous.id) {
      throw new ApiError("The latest screening decision changed. Refresh the page before undoing.", 409);
    }
  }

  state.decisions = state.decisions.map((decision) =>
    current && decision.id === current.id ? { ...decision, isCurrent: false } : decision
  );

  if (previous) {
    state.decisions.push({
      ...previous,
      id: createId("dec"),
      isCurrent: true,
      supersedesDecisionId: current?.id,
      createdAt: new Date().toISOString()
    });
  }

  appendEvent(state, currentUser.name, "Undid latest screening vote", studyId, currentUser.id);
  const project = requireProjectMember(state, projectId, userId);
  const context = createProjectWorkflowContext(state, project);
  syncStudyAfterTitleAbstractDecision(state, project, studyId, context);
  refreshWorkflowAfterStudyDecision(state, project, studyId, context);
  return buildPayload(state, userId);
}

export async function reopenTitleAbstractDecisionForUser(actor: ProjectActor, projectId: string, studyId: string): Promise<AppMutationPayload> {
  return withReviewMutation(actor, projectId, (state, userId) => reopenTitleAbstractDecisionInState(state, userId, projectId, studyId));
}

function reopenTitleAbstractDecisionInState(state: PersistedState, userId: string, projectId: Parameters<typeof reopenTitleAbstractDecisionForUser>[1], studyId: Parameters<typeof reopenTitleAbstractDecisionForUser>[2]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const project = requireProjectMember(state, projectId, userId);
  const study = state.studies.find((candidate) => candidate.id === studyId && candidate.projectId === projectId);
  if (!study) {
    throw new ApiError("Citation entry not found.", 404);
  }

  const currentDecision = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.studyId === studyId &&
      decision.userId === userId &&
      decision.stage === "title_abstract" &&
      decision.isCurrent
  );
  if (!currentDecision) {
    throw new ApiError("No current screening decision was found for this citation.");
  }

  state.decisions = state.decisions.map((decision) =>
    decision.id === currentDecision.id ? { ...decision, isCurrent: false } : decision
  );
  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "title_abstract" &&
        checkout.projectId === projectId &&
        checkout.studyId === studyId &&
        checkout.userId === userId
      )
  );

  appendEvent(state, currentUser.name, "Returned citation to title/abstract queue", studyId, currentUser.id);
  const context = createProjectWorkflowContext(state, project);
  syncStudyAfterTitleAbstractDecision(state, project, studyId, context);
  refreshWorkflowAfterStudyDecision(state, project, studyId, context);
  return {
    ...buildPayload(state, userId),
    message: "Citation returned to the title/abstract queue."
  };
}

export async function correctFullTextExclusionReasonForUser(
  actor: ProjectActor,
  projectId: string,
  reportId: string,
  exclusionReasonId: string
): Promise<AppMutationPayload> {
  return withReviewMutation(actor, projectId, (state, userId) => {
    const currentUser = getUser(state, userId);
    if (!currentUser) {
      throw new ApiError("Your session is no longer valid. Sign in again.", 401);
    }
    const project = requireProjectMember(state, projectId, userId);
    if (!currentUser.isAdmin && !isProjectOwner(project, userId)) {
      throw new ApiError("Only project owners or administrators can correct exclusion reasons.", 403);
    }
    const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
    if (!report) {
      throw new ApiError("Report not found.", 404);
    }
    const reason = exclusionReasonId.trim();
    if (!reason || !project.exclusionReasons.includes(reason)) {
      throw new ApiError("Choose a valid project exclusion reason.");
    }

    const currentDecisions = getCurrentFullTextDecisions(state.decisions, projectId, reportId);
    const evaluation = evaluateStage(
      "full_text", currentDecisions.map((decision) => decision.decisionValue),
      report.fullTextRequiredVotes ?? project.fullTextRequiredVotes, project.maybePolicy
    );
    if (evaluation.state !== "excluded_full_text") {
      throw new ApiError("Exclusion reasons can only be corrected for a report excluded at full text.");
    }

    const invalidExclusions = currentDecisions.filter((decision) => decision.decisionValue === "exclude" &&
      (!decision.exclusionReasonId || !project.exclusionReasons.includes(decision.exclusionReasonId)));
    if (invalidExclusions.length === 0) {
      return { ...buildPayload(state, userId), message: "This report already has valid exclusion reasons." };
    }

    // Amend the reason metadata without reopening the report or adding a vote.
    // Preserve each original reviewer's identity and retain the prior reason in
    // its superseded decision; the audit event identifies the correcting owner.
    const replacedIds = new Set(invalidExclusions.map((decision) => decision.id));
    const now = new Date().toISOString();
    state.decisions = [
      ...state.decisions.map((decision) => replacedIds.has(decision.id) ? { ...decision, isCurrent: false } : decision),
      ...invalidExclusions.map((decision): Decision => ({
        ...decision,
        id: createId("dec"),
        exclusionReasonId: reason,
        supersedesDecisionId: decision.id,
        createdAt: now
      }))
    ];
    appendEvent(
      state, currentUser.name,
      `Corrected full-text exclusion reason to "${reason}" (superseded ${invalidExclusions.map((decision) => decision.id).join(", ")})`,
      reportId, currentUser.id
    );
    return {
      ...buildPayload(state, userId),
      message: "Exclusion reason corrected. The report remains excluded and its review history is preserved."
    };
  });
}

export async function reopenFullTextDecisionForUser(actor: ProjectActor, projectId: string, reportId: string): Promise<AppMutationPayload> {
  return withReviewMutation(actor, projectId, (state, userId) => reopenFullTextDecisionInState(state, userId, projectId, reportId));
}

function reopenFullTextDecisionInState(state: PersistedState, userId: string, projectId: Parameters<typeof reopenFullTextDecisionForUser>[1], reportId: Parameters<typeof reopenFullTextDecisionForUser>[2]): AppMutationPayload {
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const project = requireProjectMember(state, projectId, userId);
  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Report not found.", 404);
  }

  const currentDecision = state.decisions.find(
    (decision) =>
      decision.projectId === projectId &&
      decision.reportId === reportId &&
      decision.userId === userId &&
      decision.stage === "full_text" &&
      decision.isCurrent
  );
  if (!currentDecision && report.retrievalStatus !== "not_retrieved") {
    throw new ApiError("No current full-text decision was found for this report.");
  }

  if (report.retrievalStatus === "not_retrieved") {
    report.retrievalStatus = "sought";
  }

  state.decisions = state.decisions.map((decision) =>
    decision.id === currentDecision?.id ? { ...decision, isCurrent: false } : decision
  );
  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "full_text" &&
        checkout.projectId === projectId &&
        checkout.reportId === reportId &&
        checkout.userId === userId
      )
  );

  appendEvent(state, currentUser.name, "Returned report to full-text queue", reportId, currentUser.id);
  const context = createProjectWorkflowContext(state, project);
  syncStudyAfterFullTextDecision(state, project, reportId, context);
  refreshProjectWorkflowSummary(state, projectId, [reportId], context);
  return {
    ...buildPayload(state, userId),
    message: "Report returned to the full-text queue."
  };
}

export async function reopenExtractionResponseForUser(actor: ProjectActor, projectId: string, reportId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  requireProjectMember(state, projectId, userId);
  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    throw new ApiError("Report not found.", 404);
  }

  const template = state.extractionTemplates.find((candidate) => candidate.projectId === projectId && candidate.isActive);
  if (!template) {
    throw new ApiError("No active data extraction template was found for this project.", 404);
  }

  const currentResponse = state.extractionResponses.find(
    (response) =>
      response.projectId === projectId &&
      response.reportId === reportId &&
      response.templateId === template.id &&
      response.userId === userId &&
      response.isSubmitted
  );
  if (!currentResponse) {
    throw new ApiError("No submitted extraction response was found for this report.");
  }

  const now = new Date().toISOString();
  state.extractionResponses = state.extractionResponses.map((response) =>
    response.id === currentResponse.id
      ? {
          ...response,
          isSubmitted: false,
          updatedAt: now,
          submittedAt: undefined
        }
      : response
  );
  state.screeningCheckouts = getActiveScreeningCheckouts(state.screeningCheckouts).filter(
    (checkout) =>
      !(
        getScreeningCheckoutStage(checkout) === "extraction" &&
        checkout.projectId === projectId &&
        checkout.reportId === reportId &&
        checkout.templateId === template.id &&
        checkout.userId === userId
      )
  );

  appendEvent(state, currentUser.name, "Returned extraction to queue", reportId);
  refreshProjectWorkflowSummary(state, projectId, [reportId]);
  await saveProjectEdit(edit, state);
  return {
    ...projectPayload(state, userId, projectId),
    message: "Extraction returned to the queue."
  };
}

export async function updateDedupCandidateForUser(
  actor: ProjectActor,
  candidateId: string,
  status: DedupCandidate["status"],
  excludedStudyId?: string
): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const candidateProjectId = usePostgresStateStore()
    ? await runPostgresStateIo<string | null>("read-candidate-project", { candidateId })
    : undefined;
  if (candidateProjectId === null) throw new ApiError("Duplicate candidate not found.", 404);
  const edit = candidateProjectId !== undefined ? await beginProjectEdit(userId, candidateProjectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  if (!["pending", "confirmed", "rejected", "auto_confirmed"].includes(status)) {
    throw new ApiError("Unknown duplicate candidate status.");
  }

  const existingCandidate = state.dedupCandidates.find((candidate) => candidate.id === candidateId);
  if (!existingCandidate) {
    throw new ApiError("Duplicate candidate not found.", 404);
  }
  const projectId = getDedupCandidateProjectId(existingCandidate);
  const project = requireProjectMember(state, projectId, userId);
  const selectedExcludedStudyId = excludedStudyId ?? existingCandidate.recordB.id;
  if (
    (status === "confirmed" || status === "auto_confirmed") &&
    selectedExcludedStudyId !== existingCandidate.recordA.id &&
    selectedExcludedStudyId !== existingCandidate.recordB.id
  ) {
    throw new ApiError("The excluded citation must belong to this duplicate pair.");
  }
  state.dedupCandidates = state.dedupCandidates.map((candidate) => {
    if (candidate.id !== candidateId) {
      return candidate;
    }
    return {
      ...candidate,
      projectId,
      status,
      reopened: status === "pending" ? true : undefined,
      excludedStudyId: status === "confirmed" || status === "auto_confirmed" ? selectedExcludedStudyId : undefined,
      resolvedByUserId: status === "pending" ? undefined : currentUser.id
    };
  });

  if (status === "confirmed" || status === "auto_confirmed") {
    state.screeningCheckouts = state.screeningCheckouts.filter((checkout) => checkout.studyId !== selectedExcludedStudyId);
  }
  syncProjectWorkflowCounts(state, project.id);

  appendEvent(
    state,
    currentUser.name,
    getDedupCandidateStatusEventLabel(status),
    candidateId,
    currentUser.id
  );
  await saveProjectEdit(edit, state);
  return projectPayload(state, userId, projectId);
}

function getDedupCandidateStatusEventLabel(status: DedupCandidate["status"]) {
  if (status === "confirmed" || status === "auto_confirmed") {
    return "Excluded duplicate citation";
  }
  if (status === "rejected") {
    return "Included both duplicate candidates";
  }
  return "Reopened duplicate candidate";
}

export async function rejectPendingDedupCandidatesForUser(actor: ProjectActor, projectId: string): Promise<AppMutationPayload> {
  const { id: userId, version } = projectIdentity(actor);
  const edit = usePostgresStateStore() ? await beginProjectEdit(userId, projectId, "project", version) : undefined;
  const state = edit?.state ?? readFileProjectState(actor);
  const currentUser = getUser(state, userId);
  if (!currentUser) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }

  const project = requireProjectMember(state, projectId, userId);
  const pendingCandidates = state.dedupCandidates.filter(
    (candidate) => isDedupCandidateForProject(candidate, projectId) && candidate.status === "pending"
  );

  if (pendingCandidates.length === 0) {
    return {
      ...projectPayload(state, userId, projectId),
      message: "No pending duplicate pairs to include."
    };
  }

  const pendingCandidateIds = new Set(pendingCandidates.map((candidate) => candidate.id));
  state.dedupCandidates = state.dedupCandidates.map((candidate) =>
    pendingCandidateIds.has(candidate.id)
      ? { ...candidate, projectId, status: "rejected", reopened: undefined, excludedStudyId: undefined, resolvedByUserId: currentUser.id }
      : candidate
  );
  syncProjectWorkflowCounts(state, project.id);
  appendEvent(
    state,
    currentUser.name,
    `Included both citations for ${pendingCandidates.length} duplicate ${pendingCandidates.length === 1 ? "pair" : "pairs"}`,
    projectId,
    currentUser.id
  );
  await saveProjectEdit(edit, state);
  return {
    ...projectPayload(state, userId, projectId),
    message: `Included both citations for ${pendingCandidates.length} duplicate ${pendingCandidates.length === 1 ? "pair" : "pairs"}.`
  };
}

type ExtractionConsensusDraft = {
  report: Report;
  study: Study;
  template: ExtractionTemplate;
  reviewerResponseIds: string[];
  sourceFingerprint: string;
  flaggedFieldIds: string[];
  autoResolvedValues: Record<string, ExtractionResponseValue>;
  latestSubmittedAt: number;
};

function createProjectDecisionContext(state: PersistedState, project: ReviewProject) {
  const studies = state.studies.filter((study) => study.projectId === project.id);
  const reports = state.reports.filter((report) => report.projectId === project.id);
  const decisions = state.decisions.filter((decision) => decision.projectId === project.id);
  const currentDecisions = decisions.filter((decision) => decision.isCurrent);
  return {
    project,
    studiesById: new Map(studies.map((study) => [study.id, study])),
    reportsById: new Map(reports.map((report) => [report.id, report])),
    reportsByStudyId: groupByKey(reports, (report) => report.studyId),
    titleDecisionsByStudyId: groupByKey(currentDecisions.filter((decision) => decision.stage === "title_abstract"), (decision) => decision.studyId),
    fullTextDecisionsByReportId: groupByKey(currentDecisions.filter((decision) => decision.stage === "full_text"), (decision) => decision.reportId),
    fullTextWorkReportIds: new Set(decisions.filter((decision) => decision.stage === "full_text").map((decision) => decision.reportId))
  };
}

// These indexes and drafts live only for one synchronous workflow operation.
// A later submission must always be evaluated again, even if its values match.
function createProjectWorkflowContext(state: PersistedState, project: ReviewProject) {
  const responses = state.extractionResponses.filter((response) => response.projectId === project.id && response.isSubmitted);
  return {
    ...createProjectDecisionContext(state, project),
    responsesByReportAndTemplate: groupByKey(responses, (response) => extractionConsensusKey(response.reportId, response.templateId)),
    consensusByReportAndTemplate: new Map(state.extractionConsensus
      .filter((consensus) => consensus.projectId === project.id)
      .map((consensus) => [extractionConsensusKey(consensus.reportId, consensus.templateId), consensus])),
    consensusUpdates: new Map<string, ExtractionConsensus | undefined>(),
    drafts: new Map<string, ExtractionConsensusDraft | undefined>()
  };
}

type ProjectWorkflowContext = ReturnType<typeof createProjectWorkflowContext>;

function extractionConsensusKey(reportId: string, templateId: string) {
  return JSON.stringify([reportId, templateId]);
}

function applyExtractionConsensusUpdates(state: PersistedState, context: ProjectWorkflowContext) {
  if (context.consensusUpdates.size === 0) {
    return;
  }
  const remaining = new Map(context.consensusUpdates);
  state.extractionConsensus = state.extractionConsensus.flatMap((consensus) => {
    const key = extractionConsensusKey(consensus.reportId, consensus.templateId);
    if (consensus.projectId !== context.project.id || !context.consensusUpdates.has(key)) {
      return [consensus];
    }
    const updated = remaining.get(key);
    remaining.delete(key);
    return updated ? [updated] : [];
  });
  for (const consensus of remaining.values()) {
    if (consensus) state.extractionConsensus.push(consensus);
  }
  context.consensusUpdates.clear();
}

function syncStudyAfterTitleAbstractDecision(
  state: PersistedState, project: ReviewProject, studyId: string,
  context = createProjectWorkflowContext(state, project)
) {
  const currentDecisions = context.titleDecisionsByStudyId.get(studyId) ?? [];
  const evaluation = evaluateStage(
    "title_abstract",
    currentDecisions.map((decision) => decision.decisionValue),
    project.abstractRequiredVotes,
    project.maybePolicy
  );

  if (evaluation.state === "advance_full_text") {
    const advancedStudy = context.studiesById.get(studyId);
    // Only transition from title/abstract; never downgrade extraction during resync.
    const transitionedToFullText = advancedStudy?.stage === "title_abstract";
    if (advancedStudy) {
      if (transitionedToFullText) advancedStudy.stage = "full_text";
      upsertReportForStudy(state, project.id, advancedStudy, context);
    }
  } else {
    const existingReport = context.reportsByStudyId.get(studyId)?.[0];
    const hasFullTextWork = existingReport && context.fullTextWorkReportIds.has(existingReport.id);
    if (existingReport && !hasFullTextWork) {
      const shouldKeepImportedPdf = Boolean(existingReport.sourcePdfUrl || existingReport.fileName);
      if (!shouldKeepImportedPdf) {
        state.reports = state.reports.filter((report) => report.id !== existingReport.id);
        context.reportsById.delete(existingReport.id);
        context.reportsByStudyId.set(studyId, (context.reportsByStudyId.get(studyId) ?? []).filter((report) => report.id !== existingReport.id));
      }
      const study = context.studiesById.get(studyId);
      if (study?.stage === "full_text") {
        study.stage = "title_abstract";
      }
    }
  }
}

function buildConsensusFieldHeaders(fields: ExtractionTemplateField[]) {
  const seenHeaders = new Set<string>();
  return fields.map((field, index) => {
    const base = slugify(field.title) || `field_${index + 1}`;
    let header = base;
    let suffix = 2;
    while (seenHeaders.has(header)) {
      header = `${base}_${suffix}`;
      suffix += 1;
    }
    seenHeaders.add(header);
    return {
      ...field,
      header
    };
  });
}

function buildExtractionConsensusDraft(
  state: PersistedState, project: ReviewProject, reportId: string, template: ExtractionTemplate,
  context = createProjectWorkflowContext(state, project)
): ExtractionConsensusDraft | undefined {
  const report = context.reportsById.get(reportId);
  if (!report) {
    return undefined;
  }

  const study = context.studiesById.get(report.studyId);
  if (!study || study.stage !== "extraction") {
    return undefined;
  }

  const submittedResponses = [...(context.responsesByReportAndTemplate.get(extractionConsensusKey(report.id, template.id)) ?? [])]
    .sort((left, right) => left.userId.localeCompare(right.userId));

  if (submittedResponses.length < project.extractionRequiredVotes) {
    return undefined;
  }

  const latestSubmittedAt = getLatestExtractionSubmissionTime(submittedResponses);

  const autoResolvedValues: Record<string, ExtractionResponseValue> = {};
  const flaggedFieldIds: string[] = [];

  for (const field of template.fields) {
    const normalizedValues = submittedResponses.map((response) => normalizeExtractionResponseValue(response.values[field.id]));
    const firstValue = normalizedValues[0];
    const firstSerialized = serializeNormalizedExtractionValue(firstValue);
    const isConsensus = normalizedValues.every((value) => serializeNormalizedExtractionValue(value) === firstSerialized);
    autoResolvedValues[field.id] = firstValue;
    if (!isConsensus) {
      flaggedFieldIds.push(field.id);
    }
  }

  const sourceFingerprint = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        reportId,
        templateId: template.id,
        reviewerPayload: submittedResponses.map((response) => ({
          id: response.id,
          userId: response.userId,
          values: Object.fromEntries(
            template.fields.map((field) => [field.id, normalizeExtractionResponseValue(response.values[field.id])])
          )
        }))
      })
    )
    .digest("hex");

  return {
    report,
    study,
    template,
    reviewerResponseIds: submittedResponses.map((response) => response.id),
    sourceFingerprint,
    flaggedFieldIds,
    autoResolvedValues,
    latestSubmittedAt
  };
}

function getLatestExtractionSubmissionTime(responses: ExtractionResponse[]) {
  return responses.reduce((latest, response) => {
    const candidateTime = Date.parse(response.submittedAt ?? response.updatedAt ?? "");
    return Number.isFinite(candidateTime) ? Math.max(latest, candidateTime) : latest;
  }, 0);
}

function syncExtractionConsensusForReport(
  state: PersistedState, projectId: string, reportId: string, templateId: string,
  context?: ProjectWorkflowContext
) {
  const project = context?.project ?? state.projects.find((candidate) => candidate.id === projectId);
  const template = state.extractionTemplates.find(
    (candidate) => candidate.projectId === projectId && candidate.id === templateId && candidate.isActive
  );
  if (!project || !template) {
    state.extractionConsensus = state.extractionConsensus.filter(
      (consensus) => !(consensus.projectId === projectId && consensus.reportId === reportId && consensus.templateId === templateId)
    );
    return;
  }

  const calculations = context ?? createProjectWorkflowContext(state, project);
  const key = extractionConsensusKey(reportId, template.id);
  if (!calculations.drafts.has(key)) {
    calculations.drafts.set(key, buildExtractionConsensusDraft(state, project, reportId, template, calculations));
  }
  const draft = calculations.drafts.get(key);
  const existing = calculations.consensusByReportAndTemplate.get(key);

  if (!draft) {
    if (existing) {
      calculations.consensusByReportAndTemplate.delete(key);
      calculations.consensusUpdates.set(key, undefined);
      if (!context) applyExtractionConsensusUpdates(state, calculations);
    }
    return;
  }

  const now = new Date().toISOString();
  const hasConflicts = draft.flaggedFieldIds.length > 0;
  const existingFinalizedAt = Date.parse(existing?.finalizedAt ?? "");
  const canKeepExistingFinalization = Boolean(
    existing &&
      existing.status === "finalized" &&
      Number.isFinite(existingFinalizedAt) &&
      existingFinalizedAt >= draft.latestSubmittedAt
  );
  const status: ExtractionConsensus["status"] = hasConflicts
    ? canKeepExistingFinalization
      ? "finalized"
      : "pending"
    : "finalized";

  const mergedValues = {
    ...draft.autoResolvedValues,
    ...(existing?.resolvedValues ?? {})
  };
  let resolvedValues: Record<string, ExtractionResponseValue>;
  try {
    resolvedValues = validateExtractionValues(template, mergedValues);
  } catch {
    resolvedValues = validateExtractionValues(template, draft.autoResolvedValues);
  }

  const finalizedBySystem = !hasConflicts;
  const nextConsensus: ExtractionConsensus = {
    id: existing?.id ?? createId("consensus"),
    projectId,
    studyId: draft.study.id,
    reportId,
    templateId: template.id,
    requiredVotes: project.extractionRequiredVotes,
    reviewerResponseIds: draft.reviewerResponseIds,
    sourceFingerprint: draft.sourceFingerprint,
    flaggedFieldIds: draft.flaggedFieldIds,
    resolvedValues,
    status,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    finalizedAt: status === "finalized" ? (canKeepExistingFinalization ? existing?.finalizedAt ?? now : now) : undefined,
    finalizedByUserId:
      status === "finalized"
        ? canKeepExistingFinalization
          ? existing?.finalizedByUserId
          : finalizedBySystem
            ? "system"
            : existing?.finalizedByUserId
        : undefined,
    finalizedByUserName:
      status === "finalized"
        ? canKeepExistingFinalization
          ? existing?.finalizedByUserName
          : finalizedBySystem
            ? "System"
            : existing?.finalizedByUserName
        : undefined
  };

  // Preserve timestamps and array order when reconciliation finds no change.
  if (existing && (Object.keys(nextConsensus) as Array<keyof ExtractionConsensus>)
    .every((field) => field === "updatedAt" || isDeepStrictEqual(existing[field], nextConsensus[field]))) {
    return;
  }
  calculations.consensusByReportAndTemplate.set(key, nextConsensus);
  calculations.consensusUpdates.set(key, nextConsensus);
  if (!context) applyExtractionConsensusUpdates(state, calculations);
}

function normalizeExtractionResponseValue(value: ExtractionResponseValue | undefined) {
  if (Array.isArray(value)) {
    return uniqueIds(value.map((entry) => entry.trim()).filter(Boolean)).sort((left, right) => left.localeCompare(right));
  }
  return (value ?? "").trim();
}

function serializeNormalizedExtractionValue(value: string | string[]) {
  return Array.isArray(value) ? JSON.stringify(value) : value;
}

function formatNormalizedExtractionValue(value: string | string[]) {
  return Array.isArray(value) ? value.join(" | ") : value;
}

function toCsv(rows: string[][]) {
  return `${rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(",")).join("\n")}\n`;
}

function escapeCsvCell(value: string) {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/[",\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function syncStudyAfterFullTextDecision(
  state: PersistedState, project: ReviewProject, reportId: string,
  context = createProjectWorkflowContext(state, project)
) {
  const report = context.reportsById.get(reportId);
  if (!report) {
    return;
  }

  const currentDecisions = context.fullTextDecisionsByReportId.get(reportId) ?? [];
  const evaluation = evaluateStage(
    "full_text",
    currentDecisions.map((decision) => decision.decisionValue),
    project.fullTextRequiredVotes,
    project.maybePolicy
  );

  if (evaluation.state === "advance_extraction") {
    const study = context.studiesById.get(report.studyId);
    if (study) study.stage = "extraction";
    return;
  }

  const study = context.studiesById.get(report.studyId);
  if (study?.stage === "extraction") study.stage = "full_text";
}

function createReportForStudy(projectId: string, study: Study, sourcePdfUrl?: string): Report {
  const pdfUrl = sourcePdfUrl?.trim() || "";
  const inferredPdfName = pdfUrl ? inferPdfFileName(pdfUrl, "", study.title) : "No PDF uploaded";
  return {
    id: createId("report"),
    projectId,
    studyId: study.id,
    title: study.title,
    citation: formatStudyCitation(study),
    retrievalStatus: pdfUrl ? "sought" : "not_sought",
    pdfName: inferredPdfName,
    fileName: "",
    mimeType: "",
    size: 0,
    checksum: "",
    storagePath: "",
    sourcePdfUrl: pdfUrl || undefined,
    isPdfValidated: false,
    validationNotes: pdfUrl ? ["PDF link found in imported citation; retrieval is pending."] : ["PDF has not been uploaded."],
    notes: 0
  };
}

function upsertReportForStudy(
  state: PersistedState, projectId: string, study: Study,
  context?: ProjectWorkflowContext
) {
  const existing = context
    ? context.reportsByStudyId.get(study.id)?.[0]
    : state.reports.find((report) => report.projectId === projectId && report.studyId === study.id);
  if (existing) {
    if (study.pdfUrl && !existing.sourcePdfUrl) {
      existing.sourcePdfUrl = study.pdfUrl;
    }
    return existing;
  }

  const report = createReportForStudy(projectId, study, study.pdfUrl);
  state.reports.unshift(report);
  context?.reportsById.set(report.id, report);
  context?.reportsByStudyId.set(study.id, [report]);
  return report;
}

async function retrieveImportedPdfReports(
  state: PersistedState,
  projectId: string,
  importId: string,
  reports: Report[],
  user: Pick<AppUser, "id" | "name">,
  onProgress?: (progress: LoadProgress) => void | Promise<void>
) {
  const linkedReports = reports.filter((report) => report.sourcePdfUrl);
  let completed = 0;
  let successful = 0;
  const reportProgress = () => onProgress?.({
    label: "Retrieving linked PDFs",
    detail: `${completed} of ${linkedReports.length} links checked · ${successful} retrieved · ${completed - successful} unavailable.`,
    percent: linkedReports.length ? Math.round(completed / linkedReports.length * 100) : 100
  });
  await reportProgress();
  const results = await mapWithConcurrency(
    linkedReports,
    pdfRetrievalConcurrency,
    async (report) => {
      const result = await retrievePdfForReportFromUrl(state, projectId, report.id, report.sourcePdfUrl ?? "", user);
      completed += 1;
      if (result) successful += 1;
      await reportProgress();
      return result;
    }
  );
  const retrieved = results.filter(Boolean).length;
  const failed = results.length - retrieved;

  state.imports = state.imports.map((batch) =>
    batch.id === importId && batch.projectId === projectId
      ? {
          ...batch,
          pdfsRetrieved: retrieved,
          pdfRetrievalFailures: failed
        }
      : batch
  );
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, task: (item: T) => Promise<R>) {
  const results: R[] = [];
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(concurrency, 1), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await task(items[currentIndex]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function retrievePdfForReportFromUrl(
  state: PersistedState,
  projectId: string,
  reportId: string,
  pdfUrl: string,
  user: Pick<AppUser, "id" | "name">
) {
  const report = state.reports.find((candidate) => candidate.id === reportId && candidate.projectId === projectId);
  if (!report) {
    return false;
  }

  try {
    const remotePdf = await fetchRemotePdf(pdfUrl, report.title, state.reviewSettings);
    await storeReportPdfBuffer(state, projectId, reportId, {
      buffer: remotePdf.buffer,
      fileName: remotePdf.fileName,
      mimeType: remotePdf.mimeType,
      uploadedByUserId: user.id,
      uploadedByUserName: user.name,
      successNote: "PDF retrieved from imported citation link."
    });
    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "PDF retrieval failed.";
    state.reports = state.reports.map((candidate) =>
      candidate.id === reportId && candidate.projectId === projectId
        ? {
            ...candidate,
            retrievalStatus: "sought",
            sourcePdfUrl: pdfUrl,
            isPdfValidated: false,
            validationNotes: [`PDF retrieval failed: ${errorMessage}`, `Source: ${pdfUrl}`]
          }
        : candidate
    );
    return false;
  }
}

async function storeReportPdfBuffer(
  state: PersistedState,
  projectId: string,
  reportId: string,
  input: {
    buffer: Buffer;
    declaredSize?: number;
    fileName: string;
    mimeType: string;
    uploadedByUserId: string;
    uploadedByUserName: string;
    successNote: string;
  }
) {
  const fileName = sanitizePdfFileName(input.fileName);
  const mimeType = input.mimeType || "application/pdf";
  validatePdfBuffer(input.buffer, state.reviewSettings, input.declaredSize);
  const checksum = crypto.createHash("sha256").update(input.buffer).digest("hex");
  const storagePath = pdfStorage.buildStoragePath({ projectId, reportId, checksum, fileName });
  await pdfStorage.writePdf(storagePath, input.buffer, { checksum, fileName, projectId, reportId });

  const duplicate = findDuplicateReportChecksum(state, projectId, reportId, checksum);
  state.reports = state.reports.map((candidate) =>
    candidate.id === reportId && candidate.projectId === projectId
      ? {
          ...candidate,
          retrievalStatus: "retrieved",
          pdfName: fileName,
          fileName,
          mimeType,
          size: input.buffer.length,
          checksum,
          storagePath,
          uploadedByUserId: input.uploadedByUserId,
          uploadedByUserName: input.uploadedByUserName,
          isPdfValidated: true,
          validationNotes: duplicate ? [`Duplicate PDF checksum also appears on ${duplicate.title}.`] : [input.successNote]
        }
      : candidate
  );
}

function getSequentialStageForProject(state: PersistedState, project: ReviewProject) {
  if (!project.requireSequentialPhases || project.stage === "setup" || project.stage === "import" || project.stage === "screening") {
    return project.stage;
  }
  const duplicateIds = getConfirmedDuplicateStudyIds(state, project.id);
  return getSequentialProjectStage({
    project,
    studies: state.studies.filter((study) => study.projectId === project.id && !duplicateIds.has(study.id)),
    reports: getWorkflowReportsForProject(state, project.id).filter((report) => !duplicateIds.has(report.studyId)),
    decisions: state.decisions,
    dedupCandidates: state.dedupCandidates.filter((candidate) => getDedupCandidateProjectId(candidate) === project.id),
    recordsIdentified: project.recordsTotal,
    studiesIncluded: project.studiesIncluded,
    // Stored summaries may be stale; derive completion from all current votes.
    useAggregateStatuses: false
  });
}

function syncProjectWorkflowCounts(
  state: PersistedState, projectId: string,
  context?: ProjectWorkflowContext
) {
  const project = context?.project ?? state.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const calculations = context ?? createProjectWorkflowContext(state, project);
  const confirmedDuplicateStudyIds = getConfirmedDuplicateStudyIds(state, projectId);
  const studies = [...calculations.studiesById.values()];
  const reports = [...calculations.reportsById.values()].filter((report) => {
    const study = calculations.studiesById.get(report.studyId);
    return study && (study.stage === "full_text" || study.stage === "extraction") && !confirmedDuplicateStudyIds.has(study.id);
  });
  const screenedStudyIds = new Set([...calculations.titleDecisionsByStudyId.keys()]
    .filter((studyId) => !confirmedDuplicateStudyIds.has(studyId)));
  const includedStudyIds = new Set(studies
    .filter((study) => study.stage === "extraction" && !confirmedDuplicateStudyIds.has(study.id))
    .map((study) => study.id));
  const includedStudies = includedStudyIds.size;
  const includedReports = reports.filter((report) => includedStudyIds.has(report.studyId));
  const activeExtractionTemplate = state.extractionTemplates.find(
    (template) => template.projectId === projectId && template.isActive
  );

  // Consensus is reconciled explicitly by the mutation that changes its inputs.
  // Completion needs only submission freshness, not another field comparison.
  const extractionReadyForCompletion = includedStudies > 0 && Boolean(activeExtractionTemplate) &&
    includedReports.every((report) => {
      if (!activeExtractionTemplate) return false;
      const key = extractionConsensusKey(report.id, activeExtractionTemplate.id);
      const responses = calculations.responsesByReportAndTemplate.get(key) ?? [];
      if (responses.length < project.extractionRequiredVotes) return false;
      const consensus = calculations.consensusByReportAndTemplate.get(key);
      const finalizedAt = Date.parse(consensus?.finalizedAt ?? "");
      return consensus?.status === "finalized" && Number.isFinite(finalizedAt) &&
        finalizedAt >= getLatestExtractionSubmissionTime(responses);
    });

  const updatedProject: ReviewProject = {
    ...project,
    status: project.status === "archived" ? "archived" : reports.length > 0 || screenedStudyIds.size > 0 || project.recordsTotal > 0 ? "active" : "draft",
    stage: extractionReadyForCompletion
      ? "complete"
      : includedStudies > 0
        ? "extraction"
        : reports.length > 0
          ? "full_text"
          : project.recordsTotal > 0
            ? "screening"
            : "import",
    recordsScreened: Math.min(Math.max(project.recordsScreened, screenedStudyIds.size), project.recordsTotal),
    conflicts: countProjectWorkflowConflicts(state, project, calculations),
    studiesIncluded: includedStudies
  };
  updatedProject.stage = getSequentialStageForProject(state, updatedProject);
  if ((Object.keys(updatedProject) as Array<keyof ReviewProject>)
    .every((field) => isDeepStrictEqual(project[field], updatedProject[field]))) {
    return;
  }
  updatedProject.updatedAt = toEuToday();
  state.projects = state.projects.map((candidate) => candidate.id === projectId ? updatedProject : candidate);
}

function refreshProjectWorkflowSummary(
  state: PersistedState, projectId: string, reportIds?: string[],
  context?: ProjectWorkflowContext
) {
  const project = context?.project ?? state.projects.find((candidate) => candidate.id === projectId);
  if (!project) return;
  const calculations = context ?? createProjectWorkflowContext(state, project);
  const template = state.extractionTemplates.find((candidate) => candidate.projectId === projectId && candidate.isActive);
  if (template) {
    // Include removed reports so their old consensus is cleaned up as well.
    const affectedReportIds = new Set(reportIds ?? [
      ...calculations.reportsById.keys(),
      ...[...calculations.consensusByReportAndTemplate.values()].map((consensus) => consensus.reportId)
    ]);
    for (const reportId of affectedReportIds) {
      syncExtractionConsensusForReport(state, projectId, reportId, template.id, calculations);
    }
    applyExtractionConsensusUpdates(state, calculations);
  } else {
    state.extractionConsensus = state.extractionConsensus.filter((consensus) => consensus.projectId !== projectId);
    calculations.consensusByReportAndTemplate.clear();
  }
  syncProjectWorkflowCounts(state, projectId, calculations);
}

function refreshWorkflowAfterStudyDecision(
  state: PersistedState, project: ReviewProject, studyId: string,
  context: ProjectWorkflowContext
) {
  const affectedReportIds = new Set([
    ...(context.reportsByStudyId.get(studyId) ?? []).map((report) => report.id),
    ...[...context.consensusByReportAndTemplate.values()].filter((consensus) => consensus.studyId === studyId).map((consensus) => consensus.reportId)
  ]);
  refreshProjectWorkflowSummary(state, project.id, [...affectedReportIds], context);
}

function resyncProjectWorkflowState(state: PersistedState, project: ReviewProject) {
  const context = createProjectWorkflowContext(state, project);
  for (const study of context.studiesById.values()) {
    syncStudyAfterTitleAbstractDecision(state, project, study.id, context);
  }
  for (const report of context.reportsById.values()) {
    syncStudyAfterFullTextDecision(state, project, report.id, context);
  }
  refreshProjectWorkflowSummary(state, project.id, undefined, context);
}

function resyncAllProjectWorkflowState(state: PersistedState) {
  for (const project of state.projects) {
    resyncProjectWorkflowState(state, project);
  }
}

function countProjectWorkflowConflicts(
  state: PersistedState, project: ReviewProject,
  context = createProjectDecisionContext(state, project)
) {
  const decisionsByStudy = context.titleDecisionsByStudyId;
  const decisionsByReport = context.fullTextDecisionsByReportId;
  const projectStudies = [...context.studiesById.values()];
  const titleAbstractConflicts = projectStudies.filter((study) => {
    const currentDecisions = (decisionsByStudy.get(study.id) ?? []).filter(
      (decision) => decision.projectId === project.id && decision.studyId === study.id && decision.stage === "title_abstract" && decision.isCurrent
    );
    const evaluation = evaluateStage(
      "title_abstract",
      currentDecisions.map((decision) => decision.decisionValue),
      project.abstractRequiredVotes,
      project.maybePolicy
    );
    return evaluation.state === "conflict" || evaluation.state === "needs_third_vote";
  }).length;

  const fullTextConflicts = getWorkflowReportsForProject(state, project.id).filter((report) => {
    if (report.projectId !== project.id) {
      return false;
    }
    const currentDecisions = (decisionsByReport.get(report.id) ?? []).filter(
      (decision) => decision.projectId === project.id && decision.reportId === report.id && decision.stage === "full_text" && decision.isCurrent
    );
    const evaluation = evaluateStage(
      "full_text",
      currentDecisions.map((decision) => decision.decisionValue),
      project.fullTextRequiredVotes,
      project.maybePolicy
    );
    return evaluation.state === "conflict" || evaluation.state === "needs_third_vote";
  }).length;

  return titleAbstractConflicts + fullTextConflicts;
}

const dedupStopWords = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with"
]);

function buildImportWarningMessages(studies: Study[]) {
  return studies
    .slice()
    .sort(compareStudiesByImportItemId)
    .flatMap((study, index) => {
      const recordNumber = study.importItemId ?? index + 1;
      return (study.parserWarnings ?? []).map((warning) => `Record ${recordNumber}: ${warning}`);
    });
}

function compareStudiesByImportItemId(left: Study, right: Study) {
  const leftOrder = left.importItemId ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.importItemId ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return left.id.localeCompare(right.id);
}

function getDedupCandidateProjectId(candidate: DedupCandidate) {
  return candidate.projectId ?? candidate.recordA.projectId ?? candidate.recordB.projectId ?? "demo-review";
}

function isDedupCandidateForProject(candidate: DedupCandidate, projectId: string) {
  return getDedupCandidateProjectId(candidate) === projectId;
}

function getConfirmedDuplicateStudyIds(state: PersistedState, projectId: string) {
  return new Set(
    state.dedupCandidates
      .filter(
        (candidate) =>
          isDedupCandidateForProject(candidate, projectId) &&
          (candidate.status === "confirmed" || candidate.status === "auto_confirmed")
      )
      .map((candidate) => candidate.excludedStudyId ?? candidate.recordB.id)
  );
}

function shouldRetainDedupCandidate(candidate: DedupCandidate | undefined) {
  return candidate !== undefined && (candidate.status !== "pending" || candidate.reopened === true);
}

function syncDedupCandidatesForProject(state: PersistedState, projectId: string) {
  const projectStudies = state.studies
    .filter((study) => study.projectId === projectId)
    .slice()
    .sort(compareStudiesByImportItemId);
  const existingByPair = new Map(
    state.dedupCandidates
      .filter((candidate) => isDedupCandidateForProject(candidate, projectId))
      .map((candidate) => [dedupPairKey(candidate.recordA.id, candidate.recordB.id), candidate])
  );
  const studiesById = new Map<string, Study>();
  for (const study of projectStudies) {
    if (!studiesById.has(study.id)) studiesById.set(study.id, study);
  }
  const pairKeys = collectDedupPairKeys(projectStudies);
  // The shortlist changes as the review grows. Always revisit reviewed pairs
  // using the current citations, even when discovery would now skip them.
  for (const [pairKey, candidate] of existingByPair) {
    if (shouldRetainDedupCandidate(candidate)) pairKeys.add(pairKey);
  }
  const generatedCandidates = Array.from(pairKeys)
    .map((pairKey) => {
      const [leftId, rightId] = pairKey.split("|");
      const left = studiesById.get(leftId);
      const right = studiesById.get(rightId);
      if (!left || !right) {
        return null;
      }
      return buildDedupCandidate(projectId, left, right, existingByPair.get(pairKey));
    })
    .filter((candidate): candidate is DedupCandidate => Boolean(candidate));

  state.dedupCandidates = [
    ...state.dedupCandidates.filter((candidate) => !isDedupCandidateForProject(candidate, projectId)),
    ...generatedCandidates
  ];
}

function collectDedupPairKeys(studies: Study[]) {
  const pairKeys = new Set<string>();
  const addGroupPairs = (group: Study[]) => {
    for (let leftIndex = 0; leftIndex < group.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < group.length; rightIndex += 1) {
        pairKeys.add(dedupPairKey(group[leftIndex].id, group[rightIndex].id));
      }
    }
  };

  const doiGroups = new Map<string, Study[]>();
  const exactTitleGroups = new Map<string, Study[]>();
  const authorYearGroups = new Map<string, Study[]>();
  for (const study of studies) {
    const doi = normalizeDoi(study.doi);
    if (doi) {
      doiGroups.set(doi, [...(doiGroups.get(doi) ?? []), study]);
    }
    const titleKey = normalizeTitleTokens(study.title).join(" ");
    if (titleKey) {
      exactTitleGroups.set(titleKey, [...(exactTitleGroups.get(titleKey) ?? []), study]);
    }
    const authorYearKey = `${normalizeFirstAuthor(study)}:${study.year > 0 ? study.year : "unknown"}`;
    if (authorYearKey.length > 9) {
      authorYearGroups.set(authorYearKey, [...(authorYearGroups.get(authorYearKey) ?? []), study]);
    }
  }

  for (const group of doiGroups.values()) {
    addGroupPairs(group);
  }
  for (const group of exactTitleGroups.values()) {
    addGroupPairs(group);
  }

  if (studies.length <= 1200) {
    addGroupPairs(studies);
  } else {
    for (const group of authorYearGroups.values()) {
      if (group.length <= 120) {
        addGroupPairs(group);
      }
    }
  }

  return pairKeys;
}

function buildDedupCandidate(projectId: string, left: Study, right: Study, existingCandidate?: DedupCandidate): DedupCandidate | null {
  const [recordA, recordB] = orderDedupRecords(left, right);
  const doiA = normalizeDoi(recordA.doi);
  const doiB = normalizeDoi(recordB.doi);
  const titleScore = similarityFromTokens(normalizeTitleTokens(recordA.title), normalizeTitleTokens(recordB.title));
  const authorScore = similarityFromTokens(normalizeAuthorTokens(recordA), normalizeAuthorTokens(recordB));
  const yearScore = recordA.year > 0 && recordA.year === recordB.year ? 1 : 0;
  const doiMatch = Boolean(doiA && doiB && doiA === doiB);
  const exactMetadataMatch = doiMatch && titleScore === 1 && authorScore === 1 && yearScore === 1;
  const weightedScore = doiMatch
    ? exactMetadataMatch
      ? 1
      : Math.max(0.94, Math.min(0.995, 0.82 + titleScore * 0.1 + authorScore * 0.05 + yearScore * 0.025))
    : titleScore * 0.7 + authorScore * 0.2 + yearScore * 0.1;

  const meetsThreshold = doiMatch || (weightedScore >= 0.82 && titleScore >= 0.68);
  if (!meetsThreshold && !shouldRetainDedupCandidate(existingCandidate)) {
    return null;
  }

  const notes = [
    !meetsThreshold ? "Previously reviewed pair. The current citation details fall below the matching threshold." : "",
    doiMatch ? "Normalized DOI match" : "",
    authorScore >= 0.95 ? "Same first author" : authorScore >= 0.55 ? "Similar first author" : "",
    yearScore === 1 ? "Same year" : "",
    titleScore === 1 ? "Exact title" : titleScore >= 0.95 ? "Near-identical title" : titleScore >= 0.68 ? "Similar title" : ""
  ].filter(Boolean);

  return {
    id: existingCandidate?.id ?? createDedupCandidateId(projectId, recordA.id, recordB.id),
    projectId,
    recordA: cloneStudyForDedup(recordA),
    recordB: cloneStudyForDedup(recordB),
    score: Math.round(weightedScore * 1000) / 1000,
    method: exactMetadataMatch ? "Exact DOI + citation metadata" : doiMatch ? "Normalized DOI + citation metadata" : "Fuzzy title + first author + year",
    status: existingCandidate?.status ?? "pending",
    reopened: existingCandidate?.reopened,
    // Older decisions implicitly excluded the original record B, even if
    // repairing import item numbers changes the display order of the pair.
    excludedStudyId: existingCandidate?.status === "confirmed" || existingCandidate?.status === "auto_confirmed"
      ? existingCandidate.excludedStudyId ?? existingCandidate.recordB.id
      : undefined,
    resolvedByUserId: existingCandidate?.resolvedByUserId,
    explanation: {
      title: Math.round(titleScore * 100) / 100,
      author: Math.round(authorScore * 100) / 100,
      year: yearScore,
      doi: doiMatch ? "Normalized DOI match" : doiA || doiB ? "Different DOI values" : "No DOI on candidate records",
      notes: notes.length > 0 ? notes : ["Metadata similarity exceeded duplicate-review threshold"]
    }
  };
}

function orderDedupRecords(left: Study, right: Study): [Study, Study] {
  return compareStudiesByImportItemId(left, right) <= 0 ? [left, right] : [right, left];
}

function dedupPairKey(leftId: string, rightId: string) {
  return [leftId, rightId].sort((left, right) => left.localeCompare(right)).join("|");
}

function createDedupCandidateId(projectId: string, leftId: string, rightId: string) {
  const hash = crypto.createHash("sha1").update(`${projectId}:${dedupPairKey(leftId, rightId)}`).digest("hex").slice(0, 12);
  return `dup-${hash}`;
}

function cloneStudyForDedup(study: Study): Study {
  return {
    ...study,
    authors: [...study.authors],
    keywords: [...study.keywords],
    parserWarnings: study.parserWarnings ? [...study.parserWarnings] : undefined
  };
}

function normalizeTitleTokens(title: string) {
  return title
    .toLowerCase()
    .replace(/['']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !dedupStopWords.has(token));
}

function normalizeFirstAuthor(study: Study) {
  return (study.authors[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeAuthorTokens(study: Study) {
  return normalizeFirstAuthor(study).split(/\s+/).filter(Boolean);
}

function similarityFromTokens(leftTokens: string[], rightTokens: string[]) {
  if (leftTokens.length === 0 || rightTokens.length === 0) {
    return 0;
  }
  const rightTokenCounts = new Map<string, number>();
  for (const token of rightTokens) {
    rightTokenCounts.set(token, (rightTokenCounts.get(token) ?? 0) + 1);
  }
  let overlap = 0;
  for (const token of leftTokens) {
    const count = rightTokenCounts.get(token) ?? 0;
    if (count > 0) {
      overlap += 1;
      rightTokenCounts.set(token, count - 1);
    }
  }
  return (2 * overlap) / (leftTokens.length + rightTokens.length);
}

function syncImportBatchAfterStudyChange(state: PersistedState, projectId: string, importId: string, refreshWarnings: boolean) {
  const batchStudies = state.studies.filter((study) => study.projectId === projectId && study.importBatchId === importId);
  state.imports = state.imports.map((batch) => {
    if (batch.id !== importId || batch.projectId !== projectId) {
      return batch;
    }

    const parserWarningMessages = refreshWarnings ? buildImportWarningMessages(batchStudies) : batch.parserWarningMessages ?? [];
    const parserWarnings = parserWarningMessages.length;
    const batchStudyIds = new Set(batchStudies.map((study) => study.id));
    const linkedReports = state.reports.filter((report) => report.projectId === projectId && batchStudyIds.has(report.studyId) && report.sourcePdfUrl);
    const pdfLinks = batchStudies.filter((study) => study.pdfUrl).length;
    const pdfsRetrieved = linkedReports.filter((report) => report.fileName && report.checksum).length;
    return {
      ...batch,
      records: batchStudies.length,
      parserWarnings,
      parserWarningMessages,
      pdfLinks,
      pdfsRetrieved,
      pdfRetrievalFailures: Math.max(pdfLinks - pdfsRetrieved, 0),
      status: parserWarnings > 0 ? "needs_review" : "parsed"
    };
  });
}

function syncProjectAfterImportChange(state: PersistedState, projectId: string, lastEvent: string) {
  const recordCount = state.imports
    .filter((batch) => batch.projectId === projectId)
    .reduce((total, batch) => total + batch.records, 0);

  state.projects = state.projects.map((project) => {
    if (project.id !== projectId) {
      return project;
    }

    if (recordCount === 0) {
      return {
        ...project,
        status: project.status === "archived" ? "archived" : "draft",
        stage: "import",
        recordsTotal: 0,
        recordsScreened: 0,
        conflicts: 0,
        studiesIncluded: 0,
        updatedAt: toEuToday(),
        lastEvent
      };
    }

    return {
      ...project,
      status: project.status === "draft" ? "active" : project.status,
      stage: project.stage === "setup" || project.stage === "import" ? "screening" : project.stage,
      recordsTotal: recordCount,
      recordsScreened: Math.min(project.recordsScreened, recordCount),
      updatedAt: toEuToday(),
      lastEvent
    };
  });
}

function appendEvent(state: PersistedState, actor: string, action: string, entity: string, actorId?: string) {
  const nextEvent: WorkflowEvent = {
    id: createId("evt"),
    actor,
    actorId,
    action,
    entity,
    time: new Date().toISOString()
  };
  state.events = capEventsPerProject(state, [nextEvent, ...state.events], state.reviewSettings.auditHistoryLimit);
}

function getWorkflowEventProjectIds(state: Pick<PersistedState, "projects" | "studies" | "reports" | "dedupCandidates">) {
  const projectIdByEntity = new Map<string, string>();
  for (const project of state.projects) projectIdByEntity.set(project.id, project.id);
  for (const study of state.studies) projectIdByEntity.set(study.id, study.projectId ?? "");
  for (const report of state.reports) projectIdByEntity.set(report.id, report.projectId);
  for (const candidate of state.dedupCandidates ?? []) projectIdByEntity.set(candidate.id, getDedupCandidateProjectId(candidate) ?? "");
  return projectIdByEntity;
}

// Keeps the newest `limit` events for each project so busy projects cannot evict others' history.
function capEventsPerProject(
  state: Pick<PersistedState, "projects" | "studies" | "reports" | "dedupCandidates">,
  events: WorkflowEvent[],
  limit: number
) {
  const ownerByEntity = getWorkflowEventProjectIds(state);
  const counts = new Map<string, number>();
  return events.filter((event) => {
    const owner = ownerByEntity.get(event.entity) ?? "";
    const count = (counts.get(owner) ?? 0) + 1;
    counts.set(owner, count);
    return count <= limit;
  });
}

function requireAdminUser(state: PersistedState, userId: string) {
  const user = getUser(state, userId);
  if (!user) {
    throw new ApiError("Your session is no longer valid. Sign in again.", 401);
  }
  if (!user.isAdmin) {
    throw new ApiError("Administrator access is required.", 403);
  }
  return user;
}

function ensureAdminUser(users: StoredUser[], now: string): StoredUser[] {
  const adminEmail = (process.env.PRISMATICA_ADMIN_EMAIL ?? "admin@prismatica.local").trim().toLowerCase();
  const adminPassword = process.env.PRISMATICA_ADMIN_PASSWORD ?? "change-me-admin";
  const existingAdmin = users.find((user) => user.isAdmin);
  if (existingAdmin) {
    return users.map((user) =>
      user.id === existingAdmin.id
        ? {
            ...user,
            isAdmin: true,
            email: user.email || adminEmail,
            name: user.name || "Prismatica Admin",
            initials: user.initials || "PA",
            organization: user.organization || "Prismatica",
            title: user.title || "Administrator",
            timezone: user.timezone || "Europe/Rome",
            avatarColor: user.avatarColor || "#42656d",
            websiteTheme: normalizeWebsiteTheme((user as { websiteTheme?: unknown }).websiteTheme),
            websitePalette: normalizeWebsitePalette(user.websitePalette),
            websiteWidth: normalizeWebsiteWidth(user.websiteWidth)
          }
        : user
    );
  }

  // Bootstrap recovery must not duplicate an existing account or change its ID.
  const bootstrapUser = users.find(user => user.id === adminUserId);
  if (bootstrapUser) {
    return users.map(user => user.id === bootstrapUser.id ? { ...user, isAdmin: true, updatedAt: now } : user);
  }

  return [
    {
      id: adminUserId,
      name: "Prismatica Admin",
      email: adminEmail,
      isAdmin: true,
      initials: "PA",
      organization: "Prismatica",
      title: "Administrator",
      timezone: "Europe/Rome",
      avatarColor: "#42656d",
      websiteTheme: "system",
      websitePalette: "teal",
      websiteWidth: "limited",
      ...hashPassword(adminPassword),
      createdAt: now,
      updatedAt: now
    },
    ...users
  ];
}

function normalizeOwnerIds(project: ReviewProject, userIds: Set<string>) {
  const nextOwnerIds = uniqueIds([project.ownerId, ...(Array.isArray(project.ownerIds) ? project.ownerIds : [])]).filter((ownerId) => userIds.has(ownerId));
  return nextOwnerIds.length > 0 ? nextOwnerIds : [project.ownerId];
}

function normalizeMemberIds(project: ReviewProject, userIds: Set<string>) {
  const ownerIds = normalizeOwnerIds(project, userIds);
  return uniqueIds([...(Array.isArray(project.memberIds) ? project.memberIds : []), ...ownerIds]).filter((memberId) => userIds.has(memberId));
}

function normalizeReport(report: Partial<Report>): Report {
  return {
    id: report.id || createId("report"),
    projectId: report.projectId || "",
    studyId: report.studyId || "",
    title: report.title || "Untitled report",
    citation: report.citation || "Citation unavailable.",
    retrievalStatus: isRetrievalStatus(report.retrievalStatus) ? report.retrievalStatus : "not_sought",
    pdfName: report.pdfName ?? report.fileName ?? "No PDF uploaded",
    fileName: report.fileName ?? report.pdfName ?? "",
    mimeType: report.mimeType ?? "",
    size: typeof report.size === "number" && Number.isFinite(report.size) ? report.size : 0,
    checksum: report.checksum ?? "",
    storagePath: report.storagePath ?? "",
    sourcePdfUrl: report.sourcePdfUrl ?? "",
    uploadedByUserId: report.uploadedByUserId ?? "",
    uploadedByUserName: report.uploadedByUserName ?? "",
    isPdfValidated: Boolean(report.isPdfValidated),
    validationNotes: Array.isArray(report.validationNotes) ? report.validationNotes : [],
    notes: typeof report.notes === "number" && Number.isFinite(report.notes) ? report.notes : 0
  };
}

function normalizeExtractionTemplate(template: Partial<ExtractionTemplate>): ExtractionTemplate {
  return {
    id: template.id || createId("template"),
    projectId: template.projectId || "",
    title: template.title?.trim() || "Data Template",
    version: typeof template.version === "number" && Number.isFinite(template.version) ? template.version : 1,
    fields: normalizeExtractionFields(template.fields),
    createdByUserId: template.createdByUserId || "",
    createdByUserName: template.createdByUserName || "Unknown user",
    createdAt: template.createdAt || new Date().toISOString(),
    updatedAt: template.updatedAt || new Date().toISOString(),
    isActive: template.isActive !== false
  };
}

function normalizeExtractionResponse(response: Partial<ExtractionResponse>): ExtractionResponse {
  const values =
    response.values && typeof response.values === "object" && !Array.isArray(response.values)
      ? Object.fromEntries(
          Object.entries(response.values).map(([fieldId, value]) => [
            fieldId,
            Array.isArray(value) ? value.map(String) : String(value ?? "")
          ])
        )
      : {};
  return {
    id: response.id || createId("extraction"),
    projectId: response.projectId || "",
    studyId: response.studyId || "",
    reportId: response.reportId || "",
    templateId: response.templateId || "",
    userId: response.userId || "",
    userName: response.userName || "Unknown user",
    values,
    isSubmitted: Boolean(response.isSubmitted),
    createdAt: response.createdAt || new Date().toISOString(),
    updatedAt: response.updatedAt || new Date().toISOString(),
    submittedAt: response.submittedAt || undefined
  };
}

function normalizeExtractionConsensus(consensus: Partial<ExtractionConsensus>): ExtractionConsensus {
  return {
    id: consensus.id || createId("consensus"),
    projectId: consensus.projectId || "",
    studyId: consensus.studyId || "",
    reportId: consensus.reportId || "",
    templateId: consensus.templateId || "",
    requiredVotes: typeof consensus.requiredVotes === "number" && Number.isFinite(consensus.requiredVotes) ? Math.max(1, Math.trunc(consensus.requiredVotes)) : 2,
    reviewerResponseIds: Array.isArray(consensus.reviewerResponseIds) ? uniqueIds(consensus.reviewerResponseIds.map(String)) : [],
    sourceFingerprint: typeof consensus.sourceFingerprint === "string" ? consensus.sourceFingerprint : "",
    flaggedFieldIds: Array.isArray(consensus.flaggedFieldIds) ? uniqueIds(consensus.flaggedFieldIds.map(String)) : [],
    resolvedValues: normalizeExtractionResolvedValues(consensus.resolvedValues),
    status: consensus.status === "finalized" ? "finalized" : "pending",
    createdAt: consensus.createdAt || new Date().toISOString(),
    updatedAt: consensus.updatedAt || new Date().toISOString(),
    finalizedAt: consensus.finalizedAt || undefined,
    finalizedByUserId: consensus.finalizedByUserId || undefined,
    finalizedByUserName: consensus.finalizedByUserName || undefined
  };
}

function normalizeExtractionResolvedValues(values: Partial<Record<string, unknown>> | undefined): Record<string, ExtractionResponseValue> {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(values).map(([fieldId, value]) => [
      fieldId,
      Array.isArray(value) ? uniqueIds(value.map((entry) => String(entry).trim()).filter(Boolean)) : String(value ?? "").trim()
    ])
  );
}

function normalizeExtractionFields(fields: ExtractionTemplate["fields"] | undefined) {
  return Array.isArray(fields)
    ? fields.map((field) => ({
        id: field.id || createId("field"),
        title: field.title?.trim() || "Untitled field",
        type: isExtractionFieldType(field.type) ? field.type : "multiline_text",
        options: Array.isArray(field.options) ? uniqueIds(field.options.map((option) => option.trim())).filter(Boolean) : []
      }))
    : [];
}

function isRetrievalStatus(value: unknown): value is Report["retrievalStatus"] {
  return ["not_sought", "sought", "retrieved", "not_retrieved"].includes(String(value));
}

function isExtractionFieldType(value: unknown): value is ExtractionFieldType {
  return ["multiline_text", "single_choice", "multiple_choice"].includes(String(value));
}

function formatRetrievalStatus(value: Report["retrievalStatus"]) {
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatStudyCitation(study: Study) {
  const authors = study.authors.length > 0 ? formatAuthorList(study.authors) : "No authors parsed";
  const year = study.year > 0 ? study.year : "Year needs review";
  return `${authors}. ${study.journal}. ${year}.`;
}

function validatePdfBuffer(buffer: Buffer, settings: AppReviewSettings, declaredSize?: number) {
  const maxPdfSize = pdfUploadMaxSizeBytes(settings);
  if (buffer.length === 0) {
    throw new ApiError("PDF file is empty.");
  }
  if (buffer.length > maxPdfSize) {
    throw new ApiError(`PDF file must be ${settings.pdfUploadMaxSizeMb} MB or smaller.`);
  }
  if (typeof declaredSize === "number" && declaredSize > 0 && declaredSize !== buffer.length) {
    throw new ApiError("PDF upload size does not match the received file.");
  }
  if (buffer.subarray(0, 5).toString("utf8") !== "%PDF-") {
    throw new ApiError("PDF header is not readable.");
  }
}

function assertPdfInputWithinSizeLimit(contentBase64: string, settings: AppReviewSettings, declaredSize?: number) {
  const maxPdfSize = pdfUploadMaxSizeBytes(settings);
  if (typeof declaredSize === "number" && declaredSize > maxPdfSize) {
    throw new ApiError(`PDF file must be ${settings.pdfUploadMaxSizeMb} MB or smaller.`);
  }

  const maxBase64Length = Math.ceil(maxPdfSize / 3) * 4 + 4;
  if (contentBase64.length > maxBase64Length) {
    throw new ApiError(`PDF file must be ${settings.pdfUploadMaxSizeMb} MB or smaller.`);
  }
}

async function fetchRemotePdf(pdfUrl: string, fallbackTitle: string, settings: AppReviewSettings) {
  const url = normalizeRemoteUrl(pdfUrl);
  if (!url) {
    throw new ApiError("PDF link must be an HTTP or HTTPS URL.");
  }

  try {
    const response = await fetchPublicPdf(url, {
      maxBytes: pdfUploadMaxSizeBytes(settings),
      timeoutMs: pdfRetrievalTimeoutMs
    });
    const buffer = response.buffer;
    validatePdfBuffer(buffer, settings);
    return {
      buffer,
      fileName: inferPdfFileName(url, response.contentDisposition, fallbackTitle),
      mimeType: "application/pdf"
    };
  } catch (error) {
    if (error instanceof RemotePdfSizeError) {
      throw new ApiError(`PDF file must be ${settings.pdfUploadMaxSizeMb} MB or smaller.`);
    }
    throw error;
  }
}

function inferPdfFileName(pdfUrl: string, contentDisposition: string, fallbackTitle: string) {
  const dispositionFileName = extractContentDispositionFileName(contentDisposition);
  if (dispositionFileName) {
    return sanitizePdfFileName(dispositionFileName);
  }

  try {
    const url = new URL(pdfUrl);
    const pathSegment = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "");
    if (pathSegment) {
      return sanitizePdfFileName(pathSegment);
    }
  } catch {
    // Fall back to the title-derived filename below.
  }

  return sanitizePdfFileName(`${slugify(fallbackTitle) || "imported-report"}.pdf`);
}

function extractContentDispositionFileName(contentDisposition: string) {
  const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/i.exec(contentDisposition);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return utf8Match[1].trim().replace(/^"|"$/g, "");
    }
  }

  const basicMatch = /filename="?([^";\r\n]+)"?/i.exec(contentDisposition);
  return basicMatch?.[1]?.trim() ?? "";
}

function sanitizePdfFileName(fileName: string) {
  const normalized = fileName
    .trim()
    .replace(/[\\/]+/g, "-")
    .replace(/["'\r\n]+/g, "")
    .replace(/\s+/g, " ");
  const safeName = normalized || "report.pdf";
  return /\.pdf$/i.test(safeName) ? safeName : `${safeName}.pdf`;
}

function sanitizeExtractionTemplateFields(inputFields: ExtractionTemplateInput["fields"]): ExtractionTemplateField[] {
  return (inputFields ?? []).map((field, index) => {
    const type = isExtractionFieldType(field.type) ? field.type : "multiline_text";
    const title = field.title?.trim() || `Field ${index + 1}`;
    const options =
      type === "multiline_text"
        ? []
        : uniqueIds((field.options ?? []).map((option) => option.trim()).filter(Boolean));
    if (type !== "multiline_text" && options.length < 2) {
      throw new ApiError(`${title} needs at least two choices.`);
    }
    return {
      id: field.id || createId("field"),
      title,
      type,
      options
    };
  });
}

function areExtractionTemplateFieldsCompatible(leftFields: ExtractionTemplateField[], rightFields: ExtractionTemplateField[]) {
  if (leftFields.length !== rightFields.length) {
    return false;
  }

  const rightById = new Map(rightFields.map((field) => [field.id, field]));
  return leftFields.every((leftField) => {
    const rightField = rightById.get(leftField.id);
    return (
      Boolean(rightField) &&
      leftField.type === rightField!.type &&
      leftField.options.length === rightField!.options.length &&
      leftField.options.every((option, optionIndex) => option === rightField!.options[optionIndex])
    );
  });
}

function validateExtractionValues(template: ExtractionTemplate, inputValues: Record<string, unknown>) {
  const values: Record<string, ExtractionResponseValue> = {};
  for (const field of template.fields) {
    const value = inputValues[field.id];
    if (field.type === "multiline_text") {
      const text = typeof value === "string" ? value.trim() : "";
      if (!text) {
        throw new ApiError(`${field.title} is required.`);
      }
      values[field.id] = text;
      continue;
    }

    if (field.type === "single_choice") {
      const choice = typeof value === "string" ? value : "";
      if (!field.options.includes(choice)) {
        throw new ApiError(`Choose one option for ${field.title}.`);
      }
      values[field.id] = choice;
      continue;
    }

    const choices = Array.isArray(value) ? value.map(String).filter((choice) => field.options.includes(choice)) : [];
    if (choices.length === 0) {
      throw new ApiError(`Choose at least one option for ${field.title}.`);
    }
    values[field.id] = uniqueIds(choices);
  }
  return values;
}

function findDuplicateReportChecksum(state: PersistedState, projectId: string, reportId: string, checksum: string) {
  return state.reports.find(
    (report) => report.projectId === projectId && report.id !== reportId && Boolean(report.checksum) && report.checksum === checksum
  );
}

function uniqueIds(ids: string[]) {
  return Array.from(new Set(ids.filter(Boolean)));
}

function clampVoteCount(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 2;
  }
  return Math.min(Math.max(Math.trunc(value), 1), 4);
}

function clampFullTextVoteCount(value: number | undefined) {
  return Math.max(clampVoteCount(value), 2);
}

function parseCitationFile(format: ImportBatch["format"], content: string): ParsedCitation[] {
  const normalized = content.trim();
  if (!normalized) {
    return [];
  }

  if (format === "ris") {
    return parseRisCitations(normalized);
  }

  if (format === "bib") {
    return parseBibtexCitations(normalized);
  }

  return [];
}

function parseRisCitations(content: string): ParsedCitation[] {
  const chunks = content
    .split(/^ER\s+-?.*$/gim)
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  return (chunks.length > 0 ? chunks : [content]).map((chunk, index) => {
    const fields = new Map<string, string[]>();
    let currentTag = "";
    for (const line of chunk.split(/\r?\n/)) {
      const tagged = /^([A-Z0-9]{2})\s+-\s?(.*)$/.exec(line);
      if (tagged) {
        currentTag = tagged[1];
        const existing = fields.get(currentTag) ?? [];
        fields.set(currentTag, [...existing, tagged[2].trim()]);
        continue;
      }
      if (currentTag && line.trim()) {
        const existing = fields.get(currentTag) ?? [];
        existing[existing.length - 1] = `${existing[existing.length - 1]} ${line.trim()}`.trim();
        fields.set(currentTag, existing);
      }
    }

    const title = firstField(fields, ["TI", "T1", "CT"]) || `Imported RIS record ${index + 1}`;
    const year = parseYear(firstField(fields, ["PY", "Y1", "DA"]));
    const l1Values = fields.get("L1") ?? [];
    const pdfUrl = firstRemoteUrl(l1Values, false);
    const warnings = collectCitationWarnings(title, year);
    if (l1Values.length > 0 && !pdfUrl) {
      warnings.push("L1 field did not contain a retrievable HTTP(S) PDF URL.");
    }
    return {
      title,
      abstract: firstField(fields, ["AB", "N2"]) || "No abstract was provided by the imported record.",
      authors: fields.get("AU") ?? fields.get("A1") ?? [],
      journal: firstField(fields, ["T2", "JF", "JO", "JA"]) || "Unspecified source",
      year,
      doi: normalizeDoi(firstField(fields, ["DO"]) || ""),
      keywords: fields.get("KW") ?? [],
      pdfUrl,
      rawCitation: chunk,
      warnings
    };
  });
}

function parseBibtexCitations(content: string): ParsedCitation[] {
  const chunks = splitBibtexEntries(content);

  return chunks.map((chunk, index) => {
    const title = cleanBibValue(extractBibField(chunk, "title")) || `Imported BibTeX record ${index + 1}`;
    const authorValue = cleanBibValue(extractBibField(chunk, "author"));
    const year = parseYear(cleanBibValue(extractBibField(chunk, "year")));
    const bibtexPdf = extractBibtexPdfUrl(chunk);
    const warnings = collectCitationWarnings(title, year);
    if (hasNestedBibtexBraces(chunk)) {
      warnings.push("Nested braces were detected; review parsed fields.");
    }
    if (bibtexPdf.hasPdfField && !bibtexPdf.url) {
      warnings.push("BibTeX PDF field did not contain a retrievable HTTP(S) PDF URL.");
    }

    return {
      title,
      abstract: cleanBibValue(extractBibField(chunk, "abstract")) || "No abstract was provided by the imported record.",
      authors: authorValue ? authorValue.split(/\s+and\s+/i).map((author) => author.trim()).filter(Boolean) : [],
      journal: cleanBibValue(extractBibField(chunk, "journal")) || cleanBibValue(extractBibField(chunk, "booktitle")) || "Unspecified source",
      year,
      doi: normalizeDoi(cleanBibValue(extractBibField(chunk, "doi"))),
      keywords: cleanBibValue(extractBibField(chunk, "keywords"))
        .split(/[,;]/)
        .map((keyword) => keyword.trim())
        .filter(Boolean),
      pdfUrl: bibtexPdf.url,
      rawCitation: chunk,
      warnings
    };
  });
}

function splitBibtexEntries(content: string) {
  const entries: string[] = [];
  const startExpression = /@\w+\s*[{(]/g;
  let match: RegExpExecArray | null;

  while ((match = startExpression.exec(content)) !== null) {
    const start = match.index;
    const openingIndex = startExpression.lastIndex - 1;
    const opening = content[openingIndex];
    const closing = opening === "{" ? "}" : ")";
    let depth = 0;
    let isQuoted = false;
    let escaped = false;
    let end = content.length;

    for (let index = openingIndex; index < content.length; index += 1) {
      const char = content[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "\"") {
        isQuoted = !isQuoted;
        continue;
      }
      if (isQuoted) {
        continue;
      }
      if (char === opening) {
        depth += 1;
      }
      if (char === closing) {
        depth -= 1;
        if (depth === 0) {
          end = index + 1;
          break;
        }
      }
    }

    entries.push(content.slice(start, end).trim());
    startExpression.lastIndex = end;
  }

  return entries.length > 0 ? entries : [content.trim()];
}

function firstField(fields: Map<string, string[]>, keys: string[]) {
  for (const key of keys) {
    const value = fields.get(key)?.find(Boolean);
    if (value) {
      return value;
    }
  }
  return "";
}

function extractBibField(entry: string, field: string) {
  const expression = new RegExp(`(?:^|[,\\r\\n])\\s*${field}\\s*=\\s*`, "i");
  const match = expression.exec(entry);
  if (!match) {
    return "";
  }

  return readBibFieldValue(entry, match.index + match[0].length);
}

function readBibFieldValue(entry: string, start: number) {
  let index = start;
  while (/\s/.test(entry[index] ?? "")) {
    index += 1;
  }

  const opening = entry[index];
  if (opening === "{" || opening === "\"") {
    const closing = opening === "{" ? "}" : "\"";
    let depth = 0;
    let escaped = false;
    for (let cursor = index; cursor < entry.length; cursor += 1) {
      const char = entry[cursor];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (opening === "{" && char === "{") {
        depth += 1;
      }
      if (char === closing) {
        if (opening === "\"") {
          return entry.slice(index, cursor + 1);
        }
        depth -= 1;
        if (depth === 0) {
          return entry.slice(index, cursor + 1);
        }
      }
    }
    return entry.slice(index);
  }

  let end = index;
  while (end < entry.length && ![",", "\r", "\n", "}", ")"].includes(entry[end])) {
    end += 1;
  }
  return entry.slice(index, end);
}

function cleanBibValue(value: string) {
  return value
    .trim()
    .replace(/^["{]|["}]$/g, "")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBibtexPdfUrl(entry: string) {
  const pdfFieldValues = ["pdf", "file"]
    .map((field) => cleanBibValue(extractBibField(entry, field)))
    .filter(Boolean);
  const directPdfUrl = firstRemoteUrl(pdfFieldValues, false);
  if (directPdfUrl) {
    return { url: directPdfUrl, hasPdfField: true };
  }

  const linkFieldValues = ["url", "link", "eprint"]
    .map((field) => cleanBibValue(extractBibField(entry, field)))
    .filter(Boolean);
  const hintedUrl = firstRemoteUrl(linkFieldValues, true) || firstRemoteUrl([entry], true);
  return { url: hintedUrl, hasPdfField: pdfFieldValues.length > 0 };
}

function firstRemoteUrl(values: string[], requirePdfHint: boolean) {
  for (const value of values) {
    const searchableValue = value.replace(/\\([:/?&=_.#%-])/g, "$1");
    const matches = searchableValue.match(/https?:\/\/[^\s<>"'{}\\]+/gi) ?? [];
    for (const match of matches) {
      const normalized = normalizeRemoteUrl(match);
      if (normalized && (!requirePdfHint || hasPdfUrlHint(normalized))) {
        return normalized;
      }
    }
  }
  return "";
}

function normalizeRemoteUrl(value: string) {
  const trimmed = value.trim().replace(/[)\].,;]+$/g, "");
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }
    return url.toString();
  } catch {
    return "";
  }
}

function hasPdfUrlHint(value: string) {
  try {
    const url = new URL(value);
    const pathname = decodeURIComponent(url.pathname).toLowerCase();
    const search = decodeURIComponent(url.search).toLowerCase();
    return (
      /\.pdf$/i.test(pathname) ||
      /\.pdf[?#/]/i.test(`${pathname}${search}`) ||
      /(^|\/)pdf($|[/?#])/i.test(pathname) ||
      /[?&](format|type|download|file)=pdf($|&)/i.test(search)
    );
  } catch {
    return /\.pdf(?:$|[?#/])/i.test(value);
  }
}

function hasNestedBibtexBraces(entry: string) {
  return Array.from(entry.matchAll(/=\s*(\{(?:[^{}]|\{[^{}]*\})*\})/g)).some((match) => {
    const value = match[1].trim().replace(/^\{|\}$/g, "");
    return /[{}]/.test(value);
  });
}

function normalizeListInput(value: string | string[] | undefined, splitCommas = false) {
  if (Array.isArray(value)) {
    return value.map((item) => item.trim()).filter(Boolean);
  }
  const separator = splitCommas ? /[;\n,]/ : /[;\n]/;
  return (value ?? "")
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseYear(value: string | undefined) {
  const match = value?.match(/\d{4}/);
  return match ? Number(match[0]) : 0;
}

function collectCitationWarnings(title: string, year: number) {
  const warnings: string[] = [];
  if (!title || /^Imported .* record \d+$/.test(title)) {
    warnings.push("Missing title.");
  }
  if (!Number.isFinite(year) || year <= 0) {
    warnings.push("Missing or invalid publication year.");
  }
  return warnings;
}

function normalizeDoi(value: string) {
  return value
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .replace(/^doi:/i, "")
    .trim();
}

function isEuDate(value: string) {
  return /^\d{2}-\d{2}-\d{4}$/.test(value);
}

function toEuToday() {
  const now = new Date();
  const day = String(now.getDate()).padStart(2, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${day}-${month}-${now.getFullYear()}`;
}

function getInitials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

function pickAvatarColor(index: number) {
  const colors = ["#6d5aa7", "#167d7f", "#3b6ea8", "#2f7d4f", "#b27716", "#c94f45"];
  return colors[index % colors.length];
}

function createId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatDecision(value: DecisionValue) {
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}
