import { NextResponse } from "next/server";
import { confirmWithCurrentPassword } from "@/lib/api/current-password";
import { accountConflictResponse } from "@/lib/api/household-responses";
import { unauthorizedResponse, validationErrorResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { changeOwnEmail, normalizeEmail } from "@/lib/db/users";
import { sendEmailVerification } from "@/lib/services/account-email";
import type { EmailChangeResponse } from "@/lib/types/account-email";
import { EmailChangeInputSchema } from "@/lib/types/user";

export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = EmailChangeInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const { account } = authenticated;
	const confirmed = await confirmWithCurrentPassword(request, account.username, () =>
		changeOwnEmail(account.id, parsed.data),
	);
	if ("response" in confirmed) return confirmed.response;
	if (confirmed.outcome === "email_taken") return accountConflictResponse("email_taken");
	if (confirmed.outcome === "unchanged") {
		const message = "Ese ya es tu correo.";
		return NextResponse.json({ errors: { email: [message] }, message }, { status: 400 });
	}
	// The new address is saved even if its verification email could not be sent.
	return NextResponse.json<EmailChangeResponse>({
		email: normalizeEmail(parsed.data.email),
		verification: await sendEmailVerification(account.id),
	});
}
