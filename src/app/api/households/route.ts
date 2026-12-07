import { NextResponse } from "next/server";
import { rememberHousehold } from "@/lib/api/household-responses";
import {
	databaseErrorResponse,
	unauthorizedResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { authenticateRequestAccount } from "@/lib/auth/actor";
import { readHouseholdCookie, resolveSessionHousehold } from "@/lib/auth/household";
import { createHousehold } from "@/lib/db/households";
import { HouseholdInputSchema, type HouseholdListResponse } from "@/lib/types/household";

/** Lists the households the signed-in account can work in. */
export async function GET(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const resolution = await resolveSessionHousehold(
		authenticated.account.id,
		readHouseholdCookie(request),
	);
	if (resolution.kind === "storage_error") return databaseErrorResponse();
	return NextResponse.json<HouseholdListResponse>({
		currentHouseholdId: resolution.kind === "selected" ? resolution.membership.householdId : null,
		households: resolution.kind === "none" ? [] : resolution.memberships,
	});
}

/** Creates a household. Its creator becomes the first admin and starts working in it. */
export async function POST(request: Request): Promise<Response> {
	const authenticated = await authenticateRequestAccount(request);
	if (authenticated.kind !== "authenticated") return unauthorizedResponse();
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const created = await createHousehold({
		displayName: authenticated.account.displayName,
		name: parsed.data.name,
		userId: authenticated.account.id,
	});
	if (created.err) return databaseErrorResponse();
	return rememberHousehold(
		NextResponse.json({ household: created.val }, { status: 201 }),
		created.val.householdId,
	);
}
