import { confirmWithCurrentPassword } from "@/lib/api/current-password";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { changeOwnPassword } from "@/lib/db/users";
import { PasswordChangeInputSchema } from "@/lib/types/user";

export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = PasswordChangeInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const confirmed = await confirmWithCurrentPassword(request, authenticated.account.username, () =>
		changeOwnPassword(authenticated.account.id, parsed.data),
	);
	return "response" in confirmed ? confirmed.response : new Response(null, { status: 204 });
}
