import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { billResponse } from "@/lib/api/bill-responses";
import { validationErrorResponse } from "@/lib/api/server";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { BillRuleInput } from "@/lib/types/household-bills";

export async function PUT(request: Request) {
	const auth = await authorizeHouseholdAdmin(request);
	if (!auth.allowed) return auth.response;
	const rule = BillRuleInput.safeParse(await request.json().catch(() => null));
	if (!rule.success) return validationErrorResponse(rule.error);
	const result = await configureExpectation(auth.actor.householdId, rule.data, auth.actor.userId);
	if (!result.err && !result.val)
		return Response.json(
			{ message: "Actualiza la lista y revisa la regla, el proveedor y los integrantes vigentes." },
			{ status: 409 },
		);
	return billResponse(result.err ? "failed" : "saved");
}
