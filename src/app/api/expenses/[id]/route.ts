import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { deleteReviewedExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { getExpenseForActor } from "@/lib/services/expenses";
import { deletePaymentProofObjectsIfUnreferenced } from "@/lib/services/files";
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
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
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
				message: "Confirma que deseas recalcular y reiniciar los reembolsos pagados.",
			},
			{ status: 409 },
		);
	if (result.val.kind === "forbidden") return forbiddenResponse();
	if (result.val.removedPaymentProofObjectKeys.length > 0) {
		await deletePaymentProofObjectsIfUnreferenced(result.val.removedPaymentProofObjectKeys);
	}
	return NextResponse.json(result.val.expense);
}

/** With `?version=`, deletes only the version the person reviewed. */
export async function DELETE(request: Request, { params }: ExpenseRouteContext) {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "expenses:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const requestedVersion = new URL(request.url).searchParams.get("version");
	if (requestedVersion !== null) {
		const version = Number(requestedVersion);
		if (!Number.isSafeInteger(version) || version < 1)
			return NextResponse.json(
				{ code: "VALIDATION_ERROR", message: "Indica la versión del gasto." },
				{ status: 400 },
			);
		const reviewed = await deleteReviewedExpense(
			authenticated.actor.householdId,
			(await params).id,
			authenticated.actor.userId,
			version,
		);
		if (reviewed.err)
			return isExpenseActorForbidden(reviewed.val.cause)
				? forbiddenResponse()
				: databaseErrorResponse();
		if (reviewed.val.kind === "not_found")
			return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
		if (reviewed.val.kind === "version_conflict")
			return NextResponse.json(
				{ code: "VERSION_CONFLICT", message: "El gasto cambió. Actualiza su detalle." },
				{ status: 409 },
			);
		return new Response(null, { status: 204 });
	}
	const result = await softDeleteExpense(
		authenticated.actor.householdId,
		(await params).id,
		authenticated.actor.userId,
	);
	if (result.err) return databaseErrorResponse();
	if (!result.val)
		return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
	return new Response(null, { status: 204 });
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
