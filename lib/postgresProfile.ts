import { Pool, type QueryResultRow } from "pg";
import type { AppUser } from "./prismaData";

export type ProfileChanges = Partial<Pick<AppUser,
  "name" | "initials" | "organization" | "title" | "websiteTheme" | "websitePalette" | "websiteWidth"
>>;

type Credentials = { passwordHash: string; passwordSalt: string };
type PasswordChange = Credentials & { previous: Credentials; sessionVersion: string };

let pool: Pool | undefined;

function profilePool() {
  if (!process.env.DATABASE_URL) throw new Error("PostgreSQL profile updates require DATABASE_URL.");
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL, max: 4, allowExitOnIdle: true,
      connectionTimeoutMillis: 5000, statement_timeout: 10000
    });
    pool.on("error", () => console.warn("Profile database connection closed."));
  }
  return pool;
}

async function profileRow<T extends QueryResultRow>(sql: string, params: string[]): Promise<T | undefined> {
  const client = profilePool();
  try {
    const result = await client.query<T>(sql, params);
    return result.rows[0];
  } catch (error) {
    // PostgreSQL error details can include the entire failing account row.
    const code = (error as NodeJS.ErrnoException)?.code;
    const suffix = code && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
    throw new Error(`PostgreSQL profile operation failed${suffix}.`);
  }
}

export function readProfileCredentials(userId: string) {
  return profileRow<Credentials>(
    'SELECT password_hash AS "passwordHash", password_salt AS "passwordSalt" FROM app_users WHERE id = $1',
    [userId]
  );
}

const publicColumns = `id, name, email, is_admin AS "isAdmin", initials, organization, title,
  timezone, avatar_color AS "avatarColor", website_theme AS "websiteTheme",
  website_palette AS "websitePalette", website_width AS "websiteWidth"`;

export function updatePostgresProfile(userId: string, changes: ProfileChanges, password?: PasswordChange) {
  const params = [userId];
  const assignments: string[] = [];
  const bind = (value: string) => `$${params.push(value)}`;
  function set(column: string, value: string | undefined) {
    if (value !== undefined) assignments.push(`${column} = ${bind(value)}`);
  }

  // Only include supplied fields so simultaneous edits to different preferences compose.
  set("name", changes.name);
  set("initials", changes.initials);
  set("organization", changes.organization);
  set("title", changes.title);
  set("website_theme", changes.websiteTheme);
  set("website_palette", changes.websitePalette);
  set("website_width", changes.websiteWidth);

  let where = "id = $1";
  if (password) {
    // A concurrent reset must invalidate the credentials we just verified.
    where += ` AND password_hash = ${bind(password.previous.passwordHash)} AND password_salt = ${bind(password.previous.passwordSalt)}`;
    set("password_hash", password.passwordHash);
    set("password_salt", password.passwordSalt);
    assignments.push(`email_auth = (email_auth - 'password-reset' - 'verification')
      || jsonb_build_object('sessionVersion', ${bind(password.sessionVersion)}::text)`);
  }

  const sql = assignments.length
    ? `UPDATE app_users SET ${assignments.join(", ")}, updated_at = NOW() WHERE ${where} RETURNING ${publicColumns}`
    : `SELECT ${publicColumns} FROM app_users WHERE ${where}`;
  return profileRow<AppUser>(sql, params);
}
