import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { correctFullTextExclusionReasonForUser } from "@/lib/serverStore";

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string; reportId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, reportId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(await correctFullTextExclusionReasonForUser(
      session, projectId, reportId,
      typeof body.exclusionReasonId === "string" ? body.exclusionReasonId : ""
    ));
  } catch (error) {
    return jsonError(error);
  }
}
