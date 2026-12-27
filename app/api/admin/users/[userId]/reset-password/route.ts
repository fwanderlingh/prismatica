import { jsonError, jsonOk, requireUserSession } from "@/lib/serverRoute";
import { syncUserByIdToPostgres } from "@/lib/postgresUsersSync";
import { adminResetPasswordForUser } from "@/lib/serverStore";

export async function POST(
  _request: Request,
  context: { params: Promise<{ userId: string }> }
) {
  try {
    const session = await requireUserSession();
    const { userId } = await context.params;
    const payload = await adminResetPasswordForUser(session, userId);
    await syncUserByIdToPostgres(userId);
    return jsonOk(payload);
  } catch (error) {
    return jsonError(error);
  }
}
