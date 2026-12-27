import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { deleteProjectForUser, updateProjectForUser } from "@/lib/serverStore";

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(await updateProjectForUser(session, projectId, body));
  } catch (error) {
    return jsonError(error);
  }
}

export async function DELETE(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    return jsonOk(await deleteProjectForUser(session, projectId));
  } catch (error) {
    return jsonError(error);
  }
}
