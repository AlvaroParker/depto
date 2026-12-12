import { NextResponse } from "next/server";
import { lastAdminResponse, memberNotFoundResponse } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { HOUSEHOLD_COOKIE, readHouseholdCookie } from "@/lib/auth/household";
import { endHouseholdMembership } from "@/lib/db/households";
import { HouseholdSelectionSchema } from "@/lib/types/household";

/**
 * Leaves one household. The last active admin must hand over the role first, unless nobody else
 * remains, in which case the household closes.
 */
export async function POST(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdSelectionSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await endHouseholdMembership(parsed.data.householdId, authenticated.account.id);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") return memberNotFoundResponse();
	if (result.val.kind === "last_admin") return lastAdminResponse();
	const response = NextResponse.json({ householdClosed: Boolean(result.val.householdClosed) });
	if (readHouseholdCookie(request) === parsed.data.householdId) {
		response.cookies.delete(HOUSEHOLD_COOKIE);
	}
	return response;
}
