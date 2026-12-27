import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { updateScreeningCheckoutForUser } from "@/lib/serverStore";

export async function POST(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    return jsonOk(
      await updateScreeningCheckoutForUser(session, {
        projectId: String(body.projectId ?? ""),
        studyId: String(body.studyId ?? ""),
        reportId: String(body.reportId ?? ""),
        templateId: String(body.templateId ?? ""),
        checkoutId: String(body.checkoutId ?? ""),
        stage: typeof body.stage === "string" ? body.stage : undefined,
        action: typeof body.action === "string" ? body.action : undefined
      })
    );
  } catch (error) {
    return jsonError(error);
  }
}
