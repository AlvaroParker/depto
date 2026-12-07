import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { renameHousehold } from "@/lib/db/households";
import { HouseholdInputSchema } from "@/lib/types/household";

/** Updates the selected household's settings. */
export async function PATCH(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const household = await renameHousehold(authorization.actor.householdId, parsed.data.name);
	if (household.err) return databaseErrorResponse();
	if (!household.val) {
		return NextResponse.json({ message: "No encontramos esa casa." }, { status: 404 });
	}
	return NextResponse.json({ household: household.val });
}
