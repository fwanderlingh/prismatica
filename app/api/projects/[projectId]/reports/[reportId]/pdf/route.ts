import { jsonError, jsonOk, pdfFileResponse, readJsonBody, requireSessionUserId } from "@/lib/serverRoute";
import { deleteReportPdfForUser, getReportPdfForUser, uploadReportPdfForUser } from "@/lib/serverStore";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string; reportId: string }> }) {
  try {
    const userId = await requireSessionUserId();
    const { projectId, reportId } = await context.params;
    const pdf = await getReportPdfForUser(userId, projectId, reportId);
    return pdfFileResponse(pdf);
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string; reportId: string }> }) {
  try {
    const userId = await requireSessionUserId();
    const { projectId, reportId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(
      await uploadReportPdfForUser(userId, projectId, reportId, {
        fileName: String(body.fileName ?? ""),
        mimeType: String(body.mimeType ?? ""),
        size: typeof body.size === "number" ? body.size : undefined,
        contentBase64: String(body.contentBase64 ?? "")
      })
    );
  } catch (error) {
    return jsonError(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ projectId: string; reportId: string }> }) {
  try {
    const userId = await requireSessionUserId();
    const { projectId, reportId } = await context.params;
    const body = await readJsonBody(request);
    return jsonOk(
      await deleteReportPdfForUser(
        userId,
        projectId,
        reportId,
        typeof body.checksum === "string" ? body.checksum : undefined,
        typeof body.storagePath === "string" ? body.storagePath : undefined
      )
    );
  } catch (error) {
    return jsonError(error);
  }
}
