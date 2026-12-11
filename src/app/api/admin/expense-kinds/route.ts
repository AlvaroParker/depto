import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	forbiddenResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { createExpenseKind, listExpenseKinds } from "@/lib/db/expense-kinds";
import {
	ExpenseKindInputSchema,
	type ExpenseKindListResponse,
	type ExpenseKindResponse,
} from "@/lib/types/expense-kind";

export async function GET(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const result = await listExpenseKinds(authorization.actor.householdId);
	if (result.err) return databaseErrorResponse();
	return NextResponse.json<ExpenseKindListResponse>({ kinds: result.val });
}

export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const body: unknown = await request.json().catch(() => null);
	const parsed = ExpenseKindInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await createExpenseKind(authorization.actor, parsed.data);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "forbidden") return forbiddenResponse();
	if (result.val.kind === "name_taken") {
		return NextResponse.json(
			{ message: "Ya existe una categoría con ese nombre." },
			{ status: 409 },
		);
	}
	return NextResponse.json<ExpenseKindResponse>({ kind: result.val.expenseKind }, { status: 201 });
}
