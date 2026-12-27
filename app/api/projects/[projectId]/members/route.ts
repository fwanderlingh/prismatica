import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { updateProjectMembersForUser } from "@/lib/serverStore";

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    const body = await readJsonBody(request);
    const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String) : [];
    const ownerIds = Array.isArray(body.ownerIds) ? body.ownerIds.map(String) : [];
    const eventLabel = String(body.eventLabel ?? "Updated project team");
    return jsonOk(await updateProjectMembersForUser(session, projectId, memberIds, ownerIds, eventLabel));
  } catch (error) {
    return jsonError(error);
  }
}
