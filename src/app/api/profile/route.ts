import { accountConflictResponse } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { updateOwnProfile } from "@/lib/db/users";
import { ProfileInputSchema } from "@/lib/types/user";

export async function PATCH(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = ProfileInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await updateOwnProfile(authenticated.account.id, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val === "not_found") return unauthorizedResponse();
	if (result.val !== "updated") return accountConflictResponse(result.val);
	return new Response(null, { status: 204 });
}
