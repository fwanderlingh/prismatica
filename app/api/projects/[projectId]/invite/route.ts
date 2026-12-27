import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { syncUserByIdToPostgres } from "@/lib/postgresUsersSync";
import { inviteUserToProjectForUser } from "@/lib/serverStore";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    const body = await readJsonBody(request);
    const payload = await inviteUserToProjectForUser(session, projectId, {
      name: String(body.name ?? ""),
      email: String(body.email ?? ""),
      title: String(body.title ?? "")
    });
    if (payload.createdUserId) await syncUserByIdToPostgres(payload.createdUserId);
    return jsonOk(payload);
  } catch (error) {
    return jsonError(error);
  }
}
