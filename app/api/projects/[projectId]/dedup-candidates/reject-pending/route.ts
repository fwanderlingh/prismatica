import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { rejectPendingDedupCandidatesForUser } from "@/lib/serverStore";

export async function POST(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    return jsonOk(await rejectPendingDedupCandidatesForUser(session, projectId));
  } catch (error) {
    return jsonError(error);
  }
}
