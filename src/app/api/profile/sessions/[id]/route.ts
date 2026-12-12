import { databaseErrorResponse, unauthorizedResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { endAccountSession } from "@/lib/db/account-sessions";

interface SessionRouteContext {
	params: Promise<{ id: string }>;
}

/** Repeating the request, or ending a session that just expired, also succeeds: it is closed. */
export async function DELETE(request: Request, { params }: SessionRouteContext): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const ended = await endAccountSession(authenticated.account.id, (await params).id);
	if (ended.err) return databaseErrorResponse();
	return new Response(null, { status: 204 });
}
