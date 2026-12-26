import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { canManageHousehold } from "@/lib/const/roles";
import { changeMonthlyBudget } from "@/lib/db/monthly-budgets";
import { BudgetChange } from "@/lib/types/monthly-budgets";

export async function PUT(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const change = BudgetChange.safeParse(await request.json().catch(() => null));
	if (!change.success) return validationErrorResponse(change.error);
	if (change.data.scope === "household" && !canManageHousehold(auth.actor.householdRole))
		return forbiddenResponse();
	const result = await changeMonthlyBudget(auth.actor, change.data);
	if (result.err) return databaseErrorResponse();
	if (!result.val)
		return Response.json(
			{ message: "El presupuesto cambió. Actualiza la página y revisa el monto antes de guardar." },
			{ status: 409 },
		);
	return new Response(null, { status: 204 });
}
