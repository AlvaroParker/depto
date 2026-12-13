import { Err, type Result } from "ts-results";
import { apiRequest } from "@/lib/api/client";
import { sendReceiptFile } from "@/lib/api/receipts";
import {
	BULK_PAYMENT_CONFIRMATION_HEADER,
	SEPARATE_TRANSFER_HEADER,
} from "@/lib/const/bulk-payments";
import type { ApiError } from "@/lib/types/api";
import type {
	BulkPaymentError,
	BulkPaymentPreview,
	BulkPaymentResponse,
} from "@/lib/types/bulk-payment";

function bulkPaymentPath(paidToParticipantId: string): string {
	return `/api/reimbursements/pay-all/${encodeURIComponent(paidToParticipantId)}`;
}

export function fetchBulkPaymentPreview(
	paidToParticipantId: string,
): Promise<Result<BulkPaymentPreview, ApiError>> {
	return apiRequest<BulkPaymentPreview>(bulkPaymentPath(paidToParticipantId), {
		cache: "no-store",
	});
}

/** Retrying with the same confirmation never pays twice, so a lost connection is safe to retry. */
export async function payAllDebt(
	paidToParticipantId: string,
	confirmationToken: string,
	file?: File | null,
	onProgress?: (percent: number) => void,
	confirmedSeparateTransfer = false,
): Promise<Result<BulkPaymentResponse, BulkPaymentError>> {
	const path = bulkPaymentPath(paidToParticipantId);
	const headers: Record<string, string> = { [BULK_PAYMENT_CONFIRMATION_HEADER]: confirmationToken };
	if (confirmedSeparateTransfer) headers[SEPARATE_TRANSFER_HEADER] = "true";
	const result = file
		? await sendReceiptFile<BulkPaymentResponse>("POST", path, file, onProgress, headers)
		: await apiRequest<BulkPaymentResponse>(path, { headers, method: "POST" });
	if (result.err && result.val.httpStatus && result.val.httpStatus < 500) return result;
	// A truncated success can follow a committed payment. Keep the confirmation
	// so the same request can fetch the original result, including its proof.
	if (
		result.ok &&
		result.val?.paidToParticipant?.id === paidToParticipantId &&
		typeof result.val.paidToParticipant.name === "string" &&
		Number.isSafeInteger(result.val.amountPaidMinor) &&
		Number.isSafeInteger(result.val.paidExpenseCount) &&
		typeof result.val.proofAttached === "boolean" &&
		typeof result.val.replayed === "boolean"
	)
		return result;
	return Err({
		code: "PAYMENT_UNCONFIRMED",
		message:
			"No pudimos confirmar si se registró el pago. Puedes reintentarlo aquí con los mismos datos sin duplicarlo.",
	});
}
