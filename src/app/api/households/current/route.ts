import { NextResponse } from "next/server";
import { rememberHousehold } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { findActiveMembership } from "@/lib/db/households";
import { HouseholdSelectionSchema } from "@/lib/types/household";

/**
 * Switches the browser's working household. This never affects OAuth connections,
 * which stay bound to the household they were set up for.
 */
export async function PUT(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind === "storage_error") return databaseErrorResponse();
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdSelectionSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const membership = await findActiveMembership(authenticated.account.id, parsed.data.householdId);
	if (membership.err) return databaseErrorResponse();
	if (!membership.val) {
		return NextResponse.json({ message: "No perteneces a esa casa." }, { status: 404 });
	}
	return rememberHousehold(
		NextResponse.json({ household: membership.val }),
		membership.val.householdId,
	);
}
