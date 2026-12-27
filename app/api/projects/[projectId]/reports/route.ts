import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { getReportsForProjectForUser } from "@/lib/serverStore";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    return jsonOk({ reports: await getReportsForProjectForUser(session, projectId) });
  } catch (error) {
    return jsonError(error);
  }
}
