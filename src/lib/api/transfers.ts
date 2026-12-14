import { Err, Ok, type Result } from "ts-results";
import type { z } from "zod";
import { apiRequest } from "@/lib/api/client";
import { sendUpload } from "@/lib/api/receipts";
import type {
	ChangedTransfer,
	RecordedTransfer,
	RecordTransferSchema,
	TransferError,
	TransferPreviewInputSchema,
	TransferReview,
	VoidTransferReview,
} from "@/lib/types/transfer";

type TransferResult<T> = Promise<Result<T, TransferError>>;
type PreviewInput = z.infer<typeof TransferPreviewInputSchema>;

const path = (transferId: string, action: string) =>
	`/api/transfers/${encodeURIComponent(transferId)}/${action}`;

function post<T>(url: string, body: object): TransferResult<T> {
	return apiRequest<T>(url, { body: JSON.stringify(body), method: "POST" });
}

const invalidPreview = { message: "No pudimos comprobar el reparto. Vuelve a revisarlo." };

function validLines(preview: TransferReview) {
	return (
		preview?.kind === "preview" &&
		Array.isArray(preview.lines) &&
		preview.lines.every(
			(line) =>
				line &&
				typeof line.expenseId === "string" &&
				Number.isSafeInteger(line.amountMinor) &&
				Number.isSafeInteger(line.remainingMinor),
		) &&
		preview.lines.reduce((sum, line) => sum + line.amountMinor, 0) === preview.amountMinor
	);
}

function matchesReview(review: TransferReview, input: PreviewInput) {
	return (
		validLines(review) &&
		review.paidToParticipant?.id === input.paidToParticipantId &&
		review.amountMinor === input.amountMinor &&
		typeof review.confirmationToken === "string" &&
		review.confirmationToken.length > 0 &&
		Number.isSafeInteger(review.remainingDebtMinor) &&
		Number.isSafeInteger(review.amountDueToMeMinor) &&
		Array.isArray(review.similar) &&
		(review.unapplied === null || Array.isArray(review.unapplied?.transferIds))
	);
}

export async function previewTransfer(input: PreviewInput): TransferResult<TransferReview> {
	const result = await post<TransferReview>("/api/transfers/preview", input);
	return result.ok && !matchesReview(result.val, input) ? Err(invalidPreview) : result;
}

function refused(error: TransferError) {
	return error.code === "TRANSFER_PROOF_NOT_SAVED" || (error.httpStatus && error.httpStatus < 500);
}

/** Safe to repeat with the same key: it records at most one transfer. */
export async function recordTransfer(
	input: z.infer<typeof RecordTransferSchema>,
	file: File | null,
	onProgress?: (percent: number) => void,
): TransferResult<RecordedTransfer> {
	const form = new FormData();
	form.set("transfer", JSON.stringify(input));
	if (file) form.set("proof", file);
	const result = await sendUpload<RecordedTransfer>(
		"POST",
		"/api/transfers",
		form,
		file ? onProgress : undefined,
	);
	if (result.err && refused(result.val)) {
		const failure: TransferError = result.val;
		return failure.review && !matchesReview(failure.review, input) ? Err(invalidPreview) : result;
	}
	if (result.ok) {
		const reply = result.val.payload;
		if (
			typeof reply?.replayed === "boolean" &&
			typeof reply.payment?.id === "string" &&
			reply.payment.id &&
			reply.payment.amountMinor === input.amountMinor &&
			reply.payment.paidOn === input.paidOn
		)
			return Ok(reply);
	}
	return Err({
		message: "No pudimos confirmar el registro. Inténtalo otra vez: no se registrará dos veces.",
	});
}

async function changeTransfer(
	transferId: string,
	action: string,
	input: object,
): TransferResult<ChangedTransfer> {
	const result = await post<ChangedTransfer>(path(transferId, action), input);
	if (result.err && refused(result.val)) return result;
	if (
		result.ok &&
		result.val?.transfer?.id === transferId &&
		typeof result.val.replayed === "boolean"
	)
		return result;
	return Err({
		message:
			"No pudimos confirmar el cambio. Revisa la transferencia antes de intentarlo de nuevo.",
	});
}

export function voidTransfer(
	transferId: string,
	activeAllocations: VoidTransferReview["activeAllocations"],
): TransferResult<ChangedTransfer> {
	return changeTransfer(transferId, "void", { activeAllocations });
}

/** Safe to repeat: the same file is stored once. */
export async function addTransferProof(
	transferId: string,
	file: File,
	onProgress?: (percent: number) => void,
): TransferResult<null> {
	const form = new FormData();
	form.set("proof", file);
	const result = await sendUpload("POST", path(transferId, "proofs"), form, onProgress);
	if (result.err && refused(result.val)) return result;
	return result.ok && result.val.status === 204
		? Ok(null)
		: Err({
				message:
					"No pudimos confirmar el comprobante. Inténtalo otra vez: el archivo no se duplicará.",
			});
}
