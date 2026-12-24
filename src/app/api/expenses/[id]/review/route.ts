import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	agreedExpenseResponse,
	databaseErrorResponse,
	settlementLinkedResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { reviewExpenseCorrection, reviewExpenseDeletion } from "@/lib/services/expense-review";
import {
	type CorrectionConflictApiError,
	ExpenseReviewRequestSchema,
} from "@/lib/types/expense-review";

/** Balances of the whole household travel here, so no cache may keep a copy. */
const noStore = { "cache-control": "private, no-store" };

const OPEN_SPLIT_FORBIDDEN =
	"En una cuenta abierta, solo quien administra la casa puede cambiar el total, quién pagó o la división.";

/**
 * Computes what a correction or a deletion would do, without writing anything. The answer names the
 * version it describes, which the write must send back.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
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
	const parsed = ExpenseReviewRequestSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const { actor } = authorization;
	const { id } = await params;
	const result =
		parsed.data.action === "delete"
			? await reviewExpenseDeletion(actor, id)
			: await reviewExpenseCorrection(
					actor,
					id,
					parsed.data.changes,
					undefined,
					parsed.data.openedVersion,
				);
	switch (result.kind) {
		case "review":
			return NextResponse.json(result.review, { headers: noStore });
		case "settlement_linked":
			return settlementLinkedResponse();
		case "version_conflict": {
			const { before, refusal, version } = result;
			const reason =
				refusal.kind === "invalid"
					? [...new Set(Object.values(refusal.errors).flat())].join(" ")
					: refusal.kind === "forbidden"
						? OPEN_SPLIT_FORBIDDEN
						: "Las partes ya no coinciden con las líneas del recibo.";
			return NextResponse.json(
				{
					before,
					code: "VERSION_CONFLICT",
					unavailable: refusal.kind === "invalid" ? refusal.unavailable : undefined,
					message: `Tu corrección ya no se puede aplicar al gasto actual. ${reason}`,
					version,
				} satisfies CorrectionConflictApiError,
				{ headers: noStore, status: 409 },
			);
		}
		case "storage_error":
			return databaseErrorResponse();
		case "unsupported_currency":
			return unsupportedPaymentCurrencyResponse();
		case "not_found":
			return NextResponse.json(
				{ message: "Este gasto ya no está disponible. Quizás alguien lo eliminó." },
				{ status: 404 },
			);
		case "forbidden":
			return NextResponse.json({ message: OPEN_SPLIT_FORBIDDEN }, { status: 403 });
		case "departure_agreed":
			return agreedExpenseResponse();
		case "itemization_required":
			return NextResponse.json(
				{ message: "Modifica las líneas del recibo para cambiar sus partes." },
				{ status: 409 },
			);
		case "invalid":
			return NextResponse.json(
				{
					code: "VALIDATION_ERROR",
					errors: result.errors,
					unavailable: result.unavailable,
					message: "Revisa los datos ingresados.",
				},
				{ status: 400 },
			);
	}
}
