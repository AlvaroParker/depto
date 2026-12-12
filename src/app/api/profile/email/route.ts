import { NextResponse } from "next/server";
import { confirmWithCurrentPassword } from "@/lib/api/current-password";
import { accountConflictResponse } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { changeOwnEmail, normalizeEmail } from "@/lib/db/users";
import { sendEmailVerification } from "@/lib/services/account-email";
import type { EmailChangeResponse } from "@/lib/types/account-email";
import { EmailChangeInputSchema } from "@/lib/types/user";

export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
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
	const email = normalizeEmail(parsed.data.email);
	const verification =
		confirmed.outcome === "unchanged"
			? "unchanged"
			: confirmed.outcome === "email_changed"
				? "ineligible"
				: await sendEmailVerification(account.id, email);
	if (verification === "ineligible") {
		return NextResponse.json(
			{
				message:
					"Tu correo cambió en otra sesión. Revisa la dirección guardada antes de continuar.",
			},
			{ status: 409 },
		);
	}
	// A retry after a lost response confirms the saved address without sending another link.
	return NextResponse.json<EmailChangeResponse>({ email, verification });
}
