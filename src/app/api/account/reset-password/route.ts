import { invalidAccountLinkResponse } from "@/lib/api/account-links";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { resetPasswordWithLink } from "@/lib/db/account-links";
import { clearLoginAttemptsAfterReset } from "@/lib/db/login-attempts";
import { PasswordResetInputSchema } from "@/lib/types/user";
import { getClientAddress } from "@/lib/util/request";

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
	await clearLoginAttemptsAfterReset({
		clientAddress: getClientAddress(request),
		username: reset.val.username,
	});
	return new Response(null, { status: 204 });
}
