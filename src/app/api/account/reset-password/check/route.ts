import { NextResponse } from "next/server";
import { invalidAccountLinkResponse } from "@/lib/api/account-links";
import { databaseErrorResponse } from "@/lib/api/server";
import { findPasswordResetAccount } from "@/lib/db/account-links";
import { AccountLinkInputSchema } from "@/lib/types/user";

/** Lets the page say a link has expired before anyone types a new password. Uses nothing up. */
export async function POST(request: Request): Promise<Response> {
	const parsed = AccountLinkInputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return invalidAccountLinkResponse();
	const account = await findPasswordResetAccount(parsed.data.token);
	if (account.err) return databaseErrorResponse();
	if (!account.val) return invalidAccountLinkResponse();
	return NextResponse.json(account.val);
}
