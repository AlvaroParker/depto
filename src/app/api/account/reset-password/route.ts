import { invalidAccountLinkResponse } from "@/lib/api/account-links";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { resetPasswordWithLink } from "@/lib/db/account-links";
import { clearUsernameLoginAttempts } from "@/lib/db/login-attempts";
import { PasswordResetInputSchema } from "@/lib/types/user";

export async function POST(request: Request): Promise<Response> {
	const parsed = PasswordResetInputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		return parsed.error.issues.some((issue) => issue.path[0] === "token")
			? invalidAccountLinkResponse()
			: validationErrorResponse(parsed.error);
	}
	const reset = await resetPasswordWithLink(parsed.data.token, parsed.data.newPassword);
	if (reset.err) return databaseErrorResponse();
	if (!reset.val) return invalidAccountLinkResponse();
	// Recovery verifies one account. The limit shared by the connection still applies.
	await clearUsernameLoginAttempts(reset.val.username);
	return new Response(null, { status: 204 });
}
