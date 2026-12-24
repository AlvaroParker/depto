import { z } from "zod";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse, databaseErrorResponse } from "@/lib/api/server";
import { listBillCandidates } from "@/lib/db/household-bills";
import { BillKey, BillMonth } from "@/lib/types/household-bills";

export async function GET(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const parsed = BillKey.extend({
		expenseMonth: BillMonth,
		page: z.coerce.number().int().min(1).max(100000),
	}).safeParse(Object.fromEntries(new URL(request.url).searchParams));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const { expenseMonth, page } = parsed.data;
	const result = await listBillCandidates(auth.actor.householdId, parsed.data, expenseMonth, page);
	if (result.err) return databaseErrorResponse();
	if (!result.val) return Response.json({ message: "No encontramos la cuenta." }, { status: 404 });
	return Response.json(result.val, { headers: { "cache-control": "private, no-store" } });
}
