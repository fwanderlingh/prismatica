import { Pool } from "pg";

const globalPool = globalThis as typeof globalThis & {
  __prismaticaWebsiteVisitPool?: Pool;
};

const pool = globalPool.__prismaticaWebsiteVisitPool ?? new Pool({ connectionString: process.env.DATABASE_URL });
globalPool.__prismaticaWebsiteVisitPool = pool;

function requireDatabase() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to store website visits.");
  }
}

export async function recordWebsiteVisit() {
  requireDatabase();
  const result = await pool.query(
    "UPDATE website_visit_counter SET visits = visits + 1, updated_at = NOW() WHERE id = 1 RETURNING visits"
  );
  return Number(result.rows[0]?.visits ?? 0);
}

export async function getWebsiteVisitCountForAdmin(userId: string) {
  requireDatabase();
  const result = await pool.query(
    `
      SELECT counter.visits
      FROM website_visit_counter AS counter
      WHERE counter.id = 1
        AND EXISTS (SELECT 1 FROM app_users WHERE id = $1 AND is_admin = TRUE)
    `,
    [userId]
  );
  return result.rows.length > 0 ? Number(result.rows[0].visits) : null;
}
