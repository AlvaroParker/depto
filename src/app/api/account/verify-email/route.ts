import { NextResponse } from "next/server";
import { invalidAccountLinkResponse } from "@/lib/api/account-links";
import { databaseErrorResponse } from "@/lib/api/server";
import { verifyEmailWithLink } from "@/lib/db/account-links";
import { AccountLinkInputSchema } from "@/lib/types/user";

/** The link itself proves control of the mailbox, so it works on a device without a session. */
export async function POST(request: Request): Promise<Response> {
	const parsed = AccountLinkInputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return invalidAccountLinkResponse();
	const verified = await verifyEmailWithLink(parsed.data.token);
	if (verified.err) return databaseErrorResponse();
	if (!verified.val) return invalidAccountLinkResponse();
	return NextResponse.json(verified.val);
}
