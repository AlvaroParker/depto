import { databaseErrorResponse, unauthorizedResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { endOtherAccountSessions } from "@/lib/db/account-sessions";

/** Signs out every other device. The session that asks stays open. */
export async function DELETE(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const ended = await endOtherAccountSessions(authenticated.account.id, authenticated.sessionId);
	if (ended.err) return databaseErrorResponse();
	return new Response(null, { status: 204 });
}
