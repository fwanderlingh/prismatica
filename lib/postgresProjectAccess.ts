import { withPostgresStateClient } from "./postgresState";

export async function getPostgresProjectAccess(userId: string, projectId: string, excludedUserIds: string[], sessionVersion?: string) {
  const { readProjectAccess } = await import("./postgresQueries.mjs");
  return withPostgresStateClient("read-project-access", client =>
    readProjectAccess(client, projectId, userId, excludedUserIds, sessionVersion)
  );
}

export async function getPostgresProjectReports(
  userId: string, projectId: string, excludedUserIds: string[], reportId?: string, sessionVersion?: string
) {
  const { readProjectAccess, readReports } = await import("./postgresQueries.mjs");
  return withPostgresStateClient("read-project-reports", async client => {
    // Read membership and the requested reports from one consistent snapshot.
    // Release the connection before the caller starts reading the PDF.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const { status } = await readProjectAccess(client, projectId, userId, excludedUserIds, sessionVersion);
      const reports = status === 200 ? await readReports(client, [projectId], reportId) : [];
      await client.query("COMMIT");
      return { status, reports };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}
