import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { removeProjectMemberForUser } from "@/lib/serverStore";

export async function DELETE(_request: Request, context: { params: Promise<{ projectId: string; userId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, userId } = await context.params;
    return jsonOk(await removeProjectMemberForUser(session, projectId, userId));
  } catch (error) {
    return jsonError(error);
  }
}
