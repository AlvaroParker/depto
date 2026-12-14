import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { UNSUPPORTED_RESTORATION_CURRENCY } from "@/lib/const/currencies";
import { restoreExpenseForActor } from "@/lib/services/expense-history";
import {
	RestoreExpenseInputSchema,
	type RestoreExpenseResponse,
} from "@/lib/types/expense-history";

interface RestoreExpenseRouteContext {
	params: Promise<{ id: string }>;
}

/** Session only. Connected applications restore through the MCP tool and its scopes. */
export async function POST(request: Request, { params }: RestoreExpenseRouteContext) {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json(
			{ message: "El cuerpo de la solicitud no es válido." },
			{ status: 400 },
		);
	}
	const parsed = RestoreExpenseInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await restoreExpenseForActor(authorization.actor, (await params).id, parsed.data);
	switch (result.kind) {
		case "storage_error":
			return databaseErrorResponse();
		case "forbidden":
			return forbiddenResponse();
		case "unsupported_currency":
			return NextResponse.json(UNSUPPORTED_RESTORATION_CURRENCY, { status: 422 });
		case "not_found":
			return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
		case "membership_conflict":
		case "version_conflict":
			return NextResponse.json(
				{
					code: "VERSION_CONFLICT",
					message:
						result.kind === "membership_conflict"
							? "Cambió quién participa en la casa o el saldo a favor. No se restauró el gasto."
							: "El gasto cambió mientras lo revisabas. No se restauró el gasto.",
				},
				{ status: 409 },
			);
		case "done":
			return NextResponse.json({
				debts: result.debts,
				status: result.status,
			} satisfies RestoreExpenseResponse);
	}
}
