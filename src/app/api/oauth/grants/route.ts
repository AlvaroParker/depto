import { NextResponse } from "next/server";
import { databaseErrorResponse, unauthorizedResponse } from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { listOAuthGrantsForUser } from "@/lib/db/oauth";

/** Lists the account's connections across every household, each labeled with its household. */
export async function GET(request: Request) {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const grants = await listOAuthGrantsForUser(authenticated.account.id);
	if (grants.err) return databaseErrorResponse();
	return NextResponse.json({ grants: grants.val });
}
