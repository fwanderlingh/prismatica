import type { ClientBase } from "pg";

export type PostgresAction =
  | "read-auth-config"
  | "read"
  | "initialize-auth"
  | "read-registration-state"
  | "register-account"
  | "read-login-account"
  | "read-session-account"
  | "read-workspace-state"
  | "read-screening-state"
  | "write-screening-patch"
  | "read-import-state"
  | "write-import-batch"
  | "write-user-role"
  | "write-import-study"
  | "write-dedup-decisions"
  | "detach-report-pdf"
  | "write";

export function executePostgresOperation(client: ClientBase, action: PostgresAction, payload?: unknown): Promise<unknown>;
