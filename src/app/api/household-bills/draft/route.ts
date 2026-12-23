import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { billResponse } from "@/lib/api/bill-responses";
import { readJsonBody } from "@/lib/api/departure-responses";
import { getBindings } from "@/lib/db/bindings";
import { prepareBillExpense } from "@/lib/services/bill-expenses";
import { BillTarget } from "@/lib/types/household-bills";

export async function POST(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const body = await readJsonBody(request, BillTarget);
	if (!body.ok) return body.response;
	const { DB, RECEIPTS } = getBindings();
	const result = await prepareBillExpense(auth.actor, body.data, {
		database: DB,
		receipts: RECEIPTS,
	});
	return result.kind === "ready"
		? Response.json({ draftId: result.draftId })
		: billResponse(result.kind);
}
