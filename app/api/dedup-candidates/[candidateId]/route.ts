import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { updateDedupCandidateForUser } from "@/lib/serverStore";
import type { DedupCandidate } from "@/lib/prismaData";

export async function PATCH(request: Request, context: { params: Promise<{ candidateId: string }> }) {
  try {
    const session = await requireUserSession();
    const { candidateId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(
      await updateDedupCandidateForUser(
        session,
        candidateId,
        body.status as DedupCandidate["status"],
        typeof body.excludedStudyId === "string" ? body.excludedStudyId : undefined
      )
    );
  } catch (error) {
    return jsonError(error);
  }
}
