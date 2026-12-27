import { updateReviewSettingsForUser } from "@/lib/serverStore";
import { syncReviewSettingsToPostgres } from "@/lib/postgresUsersSync";
import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";

export async function PATCH(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    const settings = {
      ...(Object.prototype.hasOwnProperty.call(body, "notificationDurationSeconds")
        ? { notificationDurationSeconds: body.notificationDurationSeconds }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "auditHistoryLimit")
        ? { auditHistoryLimit: Number(body.auditHistoryLimit) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "screeningCheckoutWindowMinutes")
        ? { screeningCheckoutWindowMinutes: Number(body.screeningCheckoutWindowMinutes) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "extractionCheckoutWindowMinutes")
        ? { extractionCheckoutWindowMinutes: Number(body.extractionCheckoutWindowMinutes) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(body, "pdfUploadMaxSizeMb")
        ? { pdfUploadMaxSizeMb: Number(body.pdfUploadMaxSizeMb) }
        : {})
    };
    const payload = await updateReviewSettingsForUser(session, settings);
    await syncReviewSettingsToPostgres();
    return jsonOk(payload);
  } catch (error) {
    return jsonError(error);
  }
}
