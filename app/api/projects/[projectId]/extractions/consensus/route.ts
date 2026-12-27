import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { saveExtractionConsensusForUser } from "@/lib/serverStore";

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(await saveExtractionConsensusForUser(session, projectId, body));
  } catch (error) {
    return jsonError(error);
  }
}
