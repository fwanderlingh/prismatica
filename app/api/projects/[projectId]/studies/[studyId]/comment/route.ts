import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { updateStudyCommentForUser } from "@/lib/serverStore";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ projectId: string; studyId: string }> }
) {
  try {
    const session = await requireUserSession();
    const { projectId, studyId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(await updateStudyCommentForUser(session, projectId, studyId, { comment: body?.comment as string }));
  } catch (error) {
    return jsonError(error);
  }
}
