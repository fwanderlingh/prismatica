import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { syncUserByIdToPostgres } from "@/lib/postgresUsersSync";
import { adminCreateUserForUser } from "@/lib/serverStore";

export async function POST(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    const payload = await adminCreateUserForUser(session, body);
    if (payload.createdUserId) {
      await syncUserByIdToPostgres(payload.createdUserId);
    }
    return jsonOk(payload);
  } catch (error) {
    return jsonError(error);
  }
}
