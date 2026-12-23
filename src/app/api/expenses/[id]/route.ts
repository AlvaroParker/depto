import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	agreedExpenseResponse,
	databaseErrorResponse,
	forbiddenResponse,
	settlementLinkedResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { rejectedByAmountCheck } from "@/lib/db/duplicate-expenses";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { softDeleteExpense, UnavailableExpenseParticipant, updateExpense } from "@/lib/db/expenses";
import { getExpenseForActor } from "@/lib/services/expenses";
import { ExpensePatchSchema } from "@/lib/types/expense";

interface ExpenseRouteContext {
	params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, { params }: ExpenseRouteContext) {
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
	const parsed = ExpensePatchSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const { householdId } = authenticated.actor;
	const expenseKind = await findExpenseKindById(householdId, parsed.data.kindId);
	if (expenseKind.err) return databaseErrorResponse();
	if (!expenseKind.val) {
		return NextResponse.json(
			{
				code: "VALIDATION_ERROR",
				errors: { kindId: ["Selecciona una categoría válida."] },
				message: "Revisa los datos ingresados.",
			},
			{ status: 400 },
		);
	}
	const result = await updateExpense(
		householdId,
		(await params).id,
		parsed.data,
		authenticated.actor,
		undefined,
		undefined,
		parsed.data.expectedVersion,
	);
	if (result.err) {
		// A new payer or recipient can leave between review and confirmation. The batch
		// guard rolls back the entire edit, including any changes to the payments.
		if (
			result.val.cause instanceof UnavailableExpenseParticipant ||
			rejectedByAmountCheck(result.val.cause)
		)
			return NextResponse.json(
				{
					code: "PARTICIPANT_UNAVAILABLE",
					message: "Revisa quién pagó y las personas que siguen en la casa.",
				},
				{ status: 400 },
			);
		return databaseErrorResponse();
	}
	if (result.val.kind === "departure_agreed") return agreedExpenseResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "settlement_linked") return settlementLinkedResponse();
	if (result.val.kind === "not_found")
		return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
	if (result.val.kind === "version_conflict")
		return NextResponse.json(
			{ code: "VERSION_CONFLICT", message: "El gasto cambió. Actualiza su detalle." },
			{ status: 409 },
		);
	if (result.val.kind === "itemization_required")
		return NextResponse.json(
			{ message: "Modifica las líneas del recibo para cambiar sus partes." },
			{ status: 409 },
		);
	if (result.val.kind === "paid_reset_required")
		return NextResponse.json(
			{
				code: "PAID_RESET_REQUIRED",
				message: "Revisa cómo cambian los pagos antes de guardar.",
			},
			{ status: 409 },
		);
	if (result.val.kind === "forbidden") return forbiddenResponse();
	return NextResponse.json(result.val.expense);
}

/** With `?version=`, deletes only the version the person reviewed. */
export async function DELETE(request: Request, { params }: ExpenseRouteContext) {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "expenses:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const query = new URL(request.url).searchParams;
	const payments = query.get("payments");
	if (payments !== null && payments !== "credit" && payments !== "cancel")
		return NextResponse.json({ message: "Elige qué hacer con los pagos." }, { status: 400 });
	const requestedVersion = query.get("version");
	const version = requestedVersion === null ? undefined : Number(requestedVersion);
	if (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
		return NextResponse.json(
			{ code: "VALIDATION_ERROR", message: "Indica la versión del gasto." },
			{ status: 400 },
		);
	const result = await softDeleteExpense(
		authenticated.actor.householdId,
		(await params).id,
		authenticated.actor.userId,
		undefined,
		undefined,
		version,
		payments ?? undefined,
	);
	if (result.err)
		return isExpenseActorForbidden(result.val.cause)
			? forbiddenResponse()
			: databaseErrorResponse();
	switch (result.val.kind) {
		case "departure_agreed":
			return agreedExpenseResponse();
		case "settlement_linked":
			return settlementLinkedResponse();
		case "payment_choice_required":
			return NextResponse.json(
				{
					code: "PAYMENT_CHOICE_REQUIRED",
					message:
						"Revisa el gasto y elige si deseas conservar los pagos como saldo a favor o anularlos.",
				},
				{ status: 409 },
			);
		case "deleted":
			return new Response(null, { status: 204 });
		case "not_found":
			return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
		case "unsupported_currency":
			return unsupportedPaymentCurrencyResponse();
		case "version_conflict":
			return NextResponse.json(
				{ code: "VERSION_CONFLICT", message: "El gasto cambió. Actualiza su detalle." },
				{ status: 409 },
			);
	}
}

export async function GET(request: Request, { params }: ExpenseRouteContext) {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const { id } = await params;
	const result = await getExpenseForActor(id, authenticated.actor);
	if (result.err) return databaseErrorResponse();
	if (!result.val) {
		return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
	}
	return NextResponse.json(result.val);
}
