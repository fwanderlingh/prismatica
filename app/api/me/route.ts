import { setSessionCookie } from "@/lib/serverAuth";
import { jsonError, jsonOk, readJsonBody, requireSessionUserId } from "@/lib/serverRoute";
import { syncUserByIdToPostgres } from "@/lib/postgresUsersSync";
import { ApiError, updateCurrentUserForUser } from "@/lib/serverStore";

export async function PATCH(request: Request) {
  try {
    const userId = await requireSessionUserId();
    const body = await readJsonBody(request);
    if (Object.prototype.hasOwnProperty.call(body, "notificationDurationSeconds")) {
      throw new ApiError("Only administrators can change notification duration in System Settings.");
    }
    const name = typeof body.name === "string" ? body.name : undefined;
    const organization = typeof body.organization === "string" ? body.organization : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : undefined;
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : undefined;
    const websiteTheme = typeof body.websiteTheme === "string" ? body.websiteTheme : undefined;
    const websitePalette = typeof body.websitePalette === "string" ? body.websitePalette : undefined;
    const websiteWidth = typeof body.websiteWidth === "string" ? body.websiteWidth : undefined;
    const payload = await updateCurrentUserForUser(userId, {
      name,
      organization,
      title,
      currentPassword,
      newPassword,
      websiteTheme,
      websitePalette,
      websiteWidth
    });
    if (newPassword?.trim()) await setSessionCookie(userId);
    await syncUserByIdToPostgres(userId);
    return jsonOk(payload);
  } catch (error) {
    return jsonError(error);
  }
}
