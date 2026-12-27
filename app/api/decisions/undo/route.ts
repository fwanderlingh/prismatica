import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { undoScreeningDecisionForUser } from "@/lib/serverStore";

export async function POST(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    return jsonOk(
      await undoScreeningDecisionForUser(session, {
        projectId: String(body.projectId ?? ""),
        studyId: String(body.studyId ?? ""),
        previousDecisionId: typeof body.previousDecisionId === "string" ? body.previousDecisionId : undefined
      })
    );
  } catch (error) {
    return jsonError(error);
  }
}
