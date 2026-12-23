import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	possibleDuplicateResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { createReviewedExpenseForActor } from "@/lib/services/expense-review";
import { createExpenseForActor, listExpensesForActor } from "@/lib/services/expenses";
import { ExpenseCreateInputSchema, ExpenseQuerySchema } from "@/lib/types/expense";
import { CreateExpenseOptionsSchema } from "@/lib/types/expense-review";
import { createId } from "@/lib/util/ids";

export async function GET(request: Request): Promise<NextResponse> {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const url = new URL(request.url);
	const parsed = ExpenseQuerySchema.safeParse(Object.fromEntries(url.searchParams));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await listExpensesForActor(parsed.data, authenticated.actor);
	if (result.err) return databaseErrorResponse();
	return NextResponse.json(result.val);
}

export async function POST(request: Request): Promise<NextResponse> {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "expenses:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json(
			{ message: "El cuerpo de la solicitud no es válido." },
			{ status: 400 },
		);
	}
	const parsed = ExpenseCreateInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const options = CreateExpenseOptionsSchema.safeParse(body);
	if (!options.success) return validationErrorResponse(options.error);
	const { acknowledgedDuplicates, idempotencyKey } = options.data;
	const result =
		acknowledgedDuplicates || idempotencyKey
			? await createReviewedExpenseForActor(
					parsed.data,
					authenticated.actor,
					{
						idempotencyKey: idempotencyKey ?? createId(),
						requestHash: await sha256Base64Url(JSON.stringify(parsed.data)),
						toolName: "web_create_expense",
					},
					acknowledgedDuplicates ?? [],
				)
			: await createExpenseForActor(parsed.data, authenticated.actor);
	if (result.kind === "possible_duplicate") return possibleDuplicateResponse(result.duplicates);
	if (result.kind === "invalid") {
		return NextResponse.json(
			{
				code: "VALIDATION_ERROR",
				errors: result.errors,
				unavailable: result.unavailable,
				message: "Revisa quién pagó y las personas que siguen en la casa.",
			},
			{ status: 400 },
		);
	}
	if (result.kind === "deleted") {
		return NextResponse.json(
			{
				code: "EXPENSE_DELETED",
				message:
					"El gasto se guardó y después se eliminó. Revisa con tu casa antes de registrarlo de nuevo.",
			},
			{ status: 409 },
		);
	}
	if (result.kind === "conflict" || result.kind === "in_progress") {
		return NextResponse.json(
			{
				code: "IDEMPOTENCY_CONFLICT",
				message: "Esta solicitud ya se usó con otros datos. Vuelve a guardar el gasto.",
			},
			{ status: 409 },
		);
	}
	if (result.kind === "forbidden") return forbiddenResponse();
	if (result.kind === "storage_error") return databaseErrorResponse();
	if (result.kind === "invalid_kind" || result.kind === "invalid_payment") {
		const errors =
			result.kind === "invalid_payment"
				? { initialPaidParticipantIds: [result.message] }
				: { kindId: ["Selecciona una categoría válida."] };
		return NextResponse.json(
			{
				code: "VALIDATION_ERROR",
				errors,
				message:
					result.kind === "invalid_payment" ? result.message : "Revisa los datos ingresados.",
			},
			{ status: 400 },
		);
	}
	return NextResponse.json(result.expense, { status: result.kind === "replayed" ? 200 : 201 });
}
