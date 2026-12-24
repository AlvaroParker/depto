import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { billResponse } from "@/lib/api/bill-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { BillChange, BillMonth } from "@/lib/types/household-bills";

export async function GET(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const month = BillMonth.safeParse(new URL(request.url).searchParams.get("month"));
	if (!month.success) return validationErrorResponse(month.error);
	const result = await listHouseholdBills(auth.actor.householdId, month.data);
	return result.err
		? databaseErrorResponse()
		: Response.json(result.val, { headers: { "cache-control": "private, no-store" } });
}

export async function PATCH(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const change = BillChange.safeParse(await request.json().catch(() => null));
	if (!change.success) return validationErrorResponse(change.error);
	const result = await changeHouseholdBill(auth.actor, change.data);
	return billResponse(result.err ? "failed" : result.val ? "saved" : "conflict");
}
