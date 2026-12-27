import { jsonError, requireUserSession } from "@/lib/serverRoute";
import { getConsensusExtractionCsvForUser } from "@/lib/serverStore";
import { createContentDisposition } from "@/lib/contentDisposition";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId } = await context.params;
    const exported = await getConsensusExtractionCsvForUser(session, projectId);

    return new Response(exported.csv, {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": createContentDisposition("attachment", exported.fileName, "extraction.csv"),
        "Content-Type": "text/csv; charset=utf-8",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (error) {
    return jsonError(error);
  }
}
