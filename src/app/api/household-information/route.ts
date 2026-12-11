import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin, authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import {
	createHouseholdInformation,
	listHouseholdInformation,
} from "@/lib/db/household-information";
import {
	HouseholdInformationInputSchema,
	type HouseholdInformationListResponse,
	type HouseholdInformationResponse,
} from "@/lib/types/household-information";

export async function GET(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const result = await listHouseholdInformation(authorization.actor.householdId);
	if (result.err) return databaseErrorResponse();
	return NextResponse.json<HouseholdInformationListResponse>({ items: result.val });
}

export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdInformationInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await createHouseholdInformation(
		authorization.actor.householdId,
		parsed.data,
		authorization.actor.userId,
	);
	if (result.err) return databaseErrorResponse();
	if (!result.val) return forbiddenResponse();
	return NextResponse.json<HouseholdInformationResponse>({ item: result.val }, { status: 201 });
}
