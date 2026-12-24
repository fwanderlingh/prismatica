import type { PoolClient } from "pg";
import { withPostgresStateClient } from "./postgresState";
import type { StoredEmailAuth } from "./serverStore";
import type { AccountEmailPurpose } from "./transactionalEmail";

export type EmailAccount = {
  readonly id: string;
  readonly email: string;
  passwordHash: string;
  passwordSalt: string;
  emailAuth?: StoredEmailAuth;
  updatedAt: string;
};

type Lookup = { email: string } | { purpose: AccountEmailPurpose; hash: string };

async function lockAccount(client: PoolClient, lookup: Lookup, excludedUserIds: string[]) {
  const byEmail = "email" in lookup;
  const condition = byEmail ? "lower(email) = $2" : "email_auth -> ($3::text) ->> 'hash' = $2";
  const params = byEmail
    ? [excludedUserIds, lookup.email.trim().toLowerCase()]
    : [excludedUserIds, lookup.hash, lookup.purpose];
  const result = await client.query<EmailAccount>(
    `SELECT id, email, password_hash AS "passwordHash", password_salt AS "passwordSalt",
            email_auth AS "emailAuth", updated_at::text AS "updatedAt"
       FROM app_users
      WHERE id <> ALL($1::text[]) AND ${condition}
      ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
    params
  );
  return result.rows[0];
}

// Use the same synchronous validation and account edits as file storage. A
// missing result means there is no change (e.g. a resend during cooldown).
export async function updatePostgresEmailAccount<T>(
  lookup: Lookup,
  excludedUserIds: string[],
  update: (user: EmailAccount | undefined, enabled: boolean) => T,
  initialize?: () => Promise<void>
): Promise<T> {
  const outcome = await withPostgresStateClient("update-account-email", async (client) => {
    await client.query("BEGIN");
    try {
      // Take write intent before locking settings, in the same order as full saves.
      // Other account edits may still proceed while this row is locked.
      await client.query("LOCK TABLE app_users IN ROW EXCLUSIVE MODE");
      const settings = await client.query<{ transactional_email_enabled: boolean }>(
        "SELECT transactional_email_enabled FROM auth_settings WHERE id = 1 FOR SHARE"
      );
      if (!settings.rowCount && initialize) {
        await client.query("ROLLBACK");
        return { initialize };
      }
      const enabled = settings.rows[0]?.transactional_email_enabled === true;
      const user = enabled ? await lockAccount(client, lookup, excludedUserIds) : undefined;
      let value: T;
      try {
        value = update(user, enabled);
      } catch (error) {
        // Preserve application validation errors across the database error filter.
        await client.query("ROLLBACK");
        return { ok: false as const, error };
      }
      if (user && value !== undefined) {
        const values = [user.id, JSON.stringify(user.emailAuth ?? {})];
        let fields = "email_auth = $2::jsonb";
        if ("purpose" in lookup) {
          fields += ", updated_at = $3";
          values.push(user.updatedAt);
          if (lookup.purpose === "password-reset") {
            fields += ", password_hash = $4, password_salt = $5";
            values.push(user.passwordHash, user.passwordSalt);
          }
        }
        await client.query(`UPDATE app_users SET ${fields} WHERE id = $1`, values);
      }
      await client.query("COMMIT");
      return { ok: true as const, value };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  if (outcome.initialize) {
    // An existing link can be the first request after a migration. Release
    // the transaction before initializing accounts and retry only once.
    await outcome.initialize();
    return updatePostgresEmailAccount(lookup, excludedUserIds, update);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

// Delivery runs after commit. Remove only this send's token if it is still
// current, preserving concurrent password changes, verification and resends.
export async function restorePostgresEmailToken(
  userId: string,
  purpose: AccountEmailPurpose,
  hash: string,
  previous: StoredEmailAuth[AccountEmailPurpose]
) {
  await withPostgresStateClient("restore-account-email-token", async (client) => {
    await client.query(
      `UPDATE app_users
          SET email_auth = CASE WHEN $4::jsonb IS NULL THEN email_auth - $2::text
                                ELSE jsonb_set(email_auth, ARRAY[$2::text], $4::jsonb) END
        WHERE id = $1 AND email_auth -> ($2::text) ->> 'hash' = $3`,
      [userId, purpose, hash, previous ? JSON.stringify(previous) : null]
    );
  });
}
