import { databaseErrorResponse, unauthorizedResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { revokeOAuthGrantForUser } from "@/lib/db/oauth";

interface GrantRouteContext {
	params: Promise<{ id: string }>;
}

export async function DELETE(request: Request, { params }: GrantRouteContext) {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const revoked = await revokeOAuthGrantForUser((await params).id, authenticated.account.id);
	if (revoked.err) return databaseErrorResponse();
	if (!revoked.val)
		return Response.json(
			{ code: "GRANT_NOT_FOUND", message: "No encontramos esa conexión." },
			{ status: 404 },
		);
	return new Response(null, { status: 204 });
}
