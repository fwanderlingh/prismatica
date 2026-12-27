import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { reopenFullTextDecisionForUser } from "@/lib/serverStore";

export async function POST(_request: Request, context: { params: Promise<{ projectId: string; reportId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, reportId } = await context.params;
    return jsonOk(await reopenFullTextDecisionForUser(session, projectId, reportId));
  } catch (error) {
    return jsonError(error);
  }
}
