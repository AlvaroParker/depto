import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { chargeChangeResponse, readJsonBody } from "@/lib/api/departure-responses";
import { getDatabase } from "@/lib/db/bindings";
import { proposeBillCharge } from "@/lib/services/bill-expenses";
import { BillChargeRequest } from "@/lib/types/household-bills";

export async function POST(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const body = await readJsonBody(request, BillChargeRequest);
	if (!body.ok) return body.response;
	return chargeChangeResponse(await proposeBillCharge(auth.actor, body.data, getDatabase()));
}
