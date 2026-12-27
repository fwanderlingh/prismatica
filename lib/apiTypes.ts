import type {
  AppUser,
  Decision,
  DedupCandidate,
  ExtractionConsensus,
  ExtractionResponse,
  ExtractionTemplate,
  ImportBatch,
  ProjectWorkflowConflict,
  Report,
  ReviewProject,
  Study,
  WorkflowEvent,
  WorkspaceUser
} from "./prismaData";
import type { NotificationDurationSeconds } from "./notificationPreferences";

export type DecisionActionPayload = {
  studyId: string;
  previousDecisionId?: string;
};

export type AuthSessionPayload = Pick<AppStatePayload, "currentUser">;

export type ProfileUpdatePayload = {
  currentUser: AppUser;
};

export type AppStatePayload = {
  currentUser: AppUser;
  authSettings: AppAuthSettings;
  reviewSettings: AppReviewSettings;
  users: WorkspaceUser[];
  projects: ReviewProject[];
  imports: ImportBatch[];
  studies: Study[];
  reports: Report[];
  extractionTemplates: ExtractionTemplate[];
  extractionResponses: ExtractionResponse[];
  extractionConsensus: ExtractionConsensus[];
  decisions: Decision[];
  workflowConflicts: ProjectWorkflowConflict[];
  events: WorkflowEvent[];
  dedupCandidates: DedupCandidate[];
};

export type AppAuthSettings = {
  registrationEnabled: boolean;
  transactionalEmailEnabled: boolean;
};

export type AppReviewSettings = {
  notificationDurationSeconds: NotificationDurationSeconds;
  screeningCheckoutWindowMinutes: number;
  extractionCheckoutWindowMinutes: number;
  pdfUploadMaxSizeMb: number;
  auditHistoryLimit: number;
};

export type PublicAuthConfigPayload = {
  authSettings: AppAuthSettings;
  maintenanceEnabled?: boolean;
  captcha: {
    question: string;
    token: string;
  };
};

export type AppMutationPayload = AppStatePayload & {
  /** When set, collection arrays replace only the indicated project. */
  projectScopeId?: string;
  selectedProjectId?: string;
  createdUserId?: string;
  message?: string;
  temporaryPassword?: string;
  decisionAction?: DecisionActionPayload;
};

export type ApiErrorPayload = {
  error: string;
  maintenance?: boolean;
};
