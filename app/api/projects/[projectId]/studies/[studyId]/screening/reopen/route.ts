import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { reopenTitleAbstractDecisionForUser } from "@/lib/serverStore";

export async function POST(_request: Request, context: { params: Promise<{ projectId: string; studyId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, studyId } = await context.params;
    return jsonOk(await reopenTitleAbstractDecisionForUser(session, projectId, studyId));
  } catch (error) {
    return jsonError(error);
  }
}
