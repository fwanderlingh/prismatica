import type { ClientBase } from "pg";
import type { Report } from "./prismaData.js";

export function readReports(client: ClientBase, projectIds?: string[], reportId?: string): Promise<Partial<Report>[]>;

export type PostgresAction =
  | "read-auth-config"
  | "read"
  | "initialize-auth"
  | "seed-if-empty"
  | "read-registration-state"
  | "register-account"
  | "read-login-account"
  | "read-session-account"
  | "read-workspace-state"
  | "read-management-state"
  | "write-management"
  | "read-screening-state"
  | "write-screening-patch"
  | "read-candidate-project"
  | "read-import-state"
  | "write-import-batch"
  | "write-user-role"
  | "write-import-study"
  | "write-dedup-decisions"
  | "detach-report-pdf"
  | "write";

export function executePostgresOperation(client: ClientBase, action: PostgresAction, payload?: unknown): Promise<unknown>;
export function readProjectAccess(
  client: ClientBase, projectId: string, userId: string, excludedUserIds?: string[], sessionVersion?: string
): Promise<{ status: 200 | 401 | 403 | 404; sessionVersion?: string; isAdmin?: boolean }>;
