import { jsonError, jsonOk, readJsonBody, requireSessionUserId } from "@/lib/serverRoute";
import { syncUserByIdToPostgres } from "@/lib/postgresUsersSync";
import { inviteUserToProjectForUser } from "@/lib/serverStore";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const userId = await requireSessionUserId();
    const { projectId } = await context.params;
    const body = await readJsonBody(request);
    const payload = await inviteUserToProjectForUser(userId, projectId, {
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
