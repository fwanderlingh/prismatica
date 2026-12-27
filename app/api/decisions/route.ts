import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { addScreeningDecisionForUser } from "@/lib/serverStore";
import type { DecisionValue } from "@/lib/workflow";

export async function POST(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    return jsonOk(
      await addScreeningDecisionForUser(session, {
        projectId: String(body.projectId ?? ""),
        studyId: String(body.studyId ?? ""),
        decisionValue: body.decisionValue as DecisionValue,
        note: String(body.note ?? "")
      })
    );
  } catch (error) {
    return jsonError(error);
  }
}
