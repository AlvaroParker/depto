import "server-only";

import { NextResponse } from "next/server";
import type { Result } from "ts-results";
import {
	databaseErrorResponse,
	forbiddenResponse,
	unsupportedPaymentCurrencyResponse,
} from "@/lib/api/server";
import { MAX_PAYMENT_PROOF_SIZE_BYTES } from "@/lib/const/payment-proofs";
import { REDIRECT_REVIEW_REQUIRED } from "@/lib/const/redirect-review";
import {
	INSUFFICIENT_BALANCE_CODE,
	SELECTION_UNAVAILABLE_CODE,
	TRANSFER_CHANGED_CODE,
	TRANSFER_CONFLICT_CODE,
	TRANSFER_HELD_CODE,
} from "@/lib/const/transfers";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { isSettlementLinked } from "@/lib/const/settlements";
import type { DbError } from "@/lib/db/safe-db-call";
import type { TransferChange } from "@/lib/db/transfers";
import type {
	TransferProofFile,
	TransferRecordOutcome,
	TransferReviewOutcome,
	TransferServiceError,
} from "@/lib/services/transfers";
import type { TransferError } from "@/lib/types/transfer";
import { formatMoney } from "@/lib/util/format";

const NO_STORE = { "Cache-Control": "no-store" };

function transferError(status: number, error: TransferError) {
	return NextResponse.json(error, { headers: NO_STORE, status });
}

export const redirectReviewResponse = () => transferError(409, REDIRECT_REVIEW_REQUIRED);

export const invalidTransferRequestResponse = () =>
	transferError(400, { message: "El cuerpo de la solicitud no es válido." });

export const transferNotFoundResponse = () =>
	transferError(404, { message: "No encontramos esa transferencia." });

export function transferServiceErrorResponse(error: TransferServiceError) {
	switch (error.kind) {
		case "forbidden":
			return forbiddenResponse();
		case "invalid_proof":
			return transferError(400, { errors: { proof: [error.message] }, message: error.message });
		case "storage_error":
			return transferError(503, {
				code: "TRANSFER_PROOF_NOT_SAVED",
				message: "No pudimos guardar el comprobante y no registramos nada. Inténtalo otra vez.",
			});
		case "database_error":
			return databaseErrorResponse();
	}
}

type Unreviewable = Exclude<TransferReviewOutcome, { kind: "review" }>;

/** Why an amount cannot be reviewed. */
export function transferReviewErrorResponse(outcome: Unreviewable, status = 422) {
	switch (outcome.kind) {
		case "unsupported_currency":
			return unsupportedPaymentCurrencyResponse();
		case "not_found":
			return transferError(404, { message: "No encontramos a esa persona." });
		case "self_target":
			return transferError(400, { message: "No puedes registrar una transferencia a ti." });
		case "selection_unavailable":
			return transferError(status, {
				code: SELECTION_UNAVAILABLE_CODE,
				message: "Uno de los gastos que elegiste ya no está pendiente. Revisa la selección.",
			});
		case "insufficient_balance":
			return transferError(status, {
				availableMinor: outcome.availableMinor,
				code: INSUFFICIENT_BALANCE_CODE,
				message: outcome.availableMinor
					? `El monto supera lo que puedes pagar ahora: ${formatMoney(outcome.availableMinor)}.`
					: "Ya no tienes gastos pendientes con esa persona.",
			});
	}
}

export function transferRecordResponse(outcome: TransferRecordOutcome) {
	switch (outcome.kind) {
		case "redirect_review_required":
			return redirectReviewResponse();
		case "recorded":
			return NextResponse.json(
				{ payment: outcome.payment, replayed: outcome.replayed },
				{ headers: NO_STORE, status: outcome.replayed ? 200 : 201 },
			);
		case "conflict":
			return transferError(409, {
				code: TRANSFER_CONFLICT_CODE,
				message:
					"Ya registramos una transferencia desde este formulario, con otros datos. No registramos otra.",
				...(outcome.transferId ? { transferId: outcome.transferId } : {}),
			});
		case "changed":
			return outcome.current.kind === "review"
				? transferError(409, {
						code: TRANSFER_CHANGED_CODE,
						message:
							"No registramos nada. Cambiaron los gastos o los pagos. Revisa el reparto antes de confirmar.",
						review: outcome.current.review,
					})
				: transferReviewErrorResponse(outcome.current, 409);
		default:
			return transferReviewErrorResponse(outcome);
	}
}

/** Applying, releasing, and voiding all end the same way. */
export function transferChangeResponse(result: Result<TransferChange, DbError>) {
	if (result.err) {
		if (isSettlementLinked(result.val.cause))
			return transferError(409, {
				message:
					"Este pago está vinculado a un acuerdo vigente. Revisa el acuerdo antes de anularlo.",
			});
		return isExpenseActorForbidden(result.val.cause)
			? forbiddenResponse()
			: databaseErrorResponse();
	}
	switch (result.val.kind) {
		case "unsupported_currency":
			return unsupportedPaymentCurrencyResponse();
		case "done":
			return NextResponse.json(
				{ replayed: result.val.replayed, transfer: result.val.transfer },
				{ headers: NO_STORE },
			);
		case "changed":
			return transferError(409, {
				code: TRANSFER_CHANGED_CODE,
				message:
					"No cambiamos nada. Cambió la transferencia o el saldo de un gasto. Revisa los montos antes de confirmar.",
			});
		case "held":
			return transferError(409, {
				code: TRANSFER_HELD_CODE,
				message:
					"No cambiamos nada. Un gasto eliminado retiene dinero de esta transferencia. Primero hay que restaurarlo.",
			});
		case "not_found":
			return transferNotFoundResponse();
	}
}

/** Room for the other fields of the form that carries a file. */
const MAX_FORM_BYTES = MAX_PAYMENT_PROOF_SIZE_BYTES + 64 * 1024;

function oversizedForm() {
	const message = "El comprobante no puede superar 10 MB.";
	return {
		ok: false,
		response: transferError(413, { errors: { proof: [message] }, message }),
	} as const;
}

/**
 * Bound the multipart body before parsing it, even for streamed uploads without a declared size.
 * The service checks the file itself.
 */
export async function readTransferForm(
	request: Request,
): Promise<
	{ form: FormData; ok: true; proof: TransferProofFile | null } | { ok: false; response: Response }
> {
	if (Number(request.headers.get("content-length")) > MAX_FORM_BYTES) return oversizedForm();
	if (!request.body) return { ok: false, response: invalidTransferRequestResponse() };
	let size = 0;
	try {
		const bounded = request.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					size += chunk.byteLength;
					if (size > MAX_FORM_BYTES) throw new Error("Transfer form is too large.");
					controller.enqueue(chunk);
				},
			}),
		);
		const form = await new Response(bounded, {
			headers: { "content-type": request.headers.get("content-type") ?? "" },
		}).formData();
		const files = form.getAll("proof");
		const file = files[0];
		if (files.length > 1 || (file !== undefined && !(file instanceof File))) {
			return { ok: false, response: invalidTransferRequestResponse() };
		}
		return {
			form,
			ok: true,
			proof:
				file instanceof File
					? {
							bytes: new Uint8Array(await file.arrayBuffer()),
							contentType: file.type,
							filename: file.name,
						}
					: null,
		};
	} catch {
		if (size > MAX_FORM_BYTES) return oversizedForm();
		return { ok: false, response: invalidTransferRequestResponse() };
	}
}
