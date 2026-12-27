import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { deleteImportBatchForUser, updateImportBatchForUser } from "@/lib/serverStore";

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string; importId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, importId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(
      await updateImportBatchForUser(session, projectId, importId, {
        sourceName: String(body.sourceName ?? ""),
        filename: String(body.filename ?? "")
      })
    );
  } catch (error) {
    return jsonError(error);
  }
}

export async function DELETE(_request: Request, context: { params: Promise<{ projectId: string; importId: string }> }) {
  try {
    const session = await requireUserSession();
    const { projectId, importId } = await context.params;
    return jsonOk(await deleteImportBatchForUser(session, projectId, importId));
  } catch (error) {
    return jsonError(error);
  }
}
