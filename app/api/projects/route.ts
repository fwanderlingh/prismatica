import { jsonError, jsonOk, readJsonBody, requireUserSession } from "@/lib/serverRoute";
import { createProjectForUser } from "@/lib/serverStore";

export async function POST(request: Request) {
  try {
    const session = await requireUserSession();
    const body = await readJsonBody(request);
    return jsonOk(await createProjectForUser(session, body));
  } catch (error) {
    return jsonError(error);
  }
}
