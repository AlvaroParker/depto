import { Err, type Result } from "ts-results";
import { sendReceiptFile } from "@/lib/api/receipts";
import {
	EXPECTED_REMAINING_HEADER,
	PAYMENT_PROOF_NOT_SAVED,
	PAYMENT_PROOF_UNCONFIRMED,
	PAYMENT_REVIEW_HEADER,
	paymentReview,
} from "@/lib/const/payment-proofs";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseShare } from "@/lib/types/expense";

export async function uploadPaymentProof(
	share: ExpenseShare,
	file: File,
	onProgress?: (percent: number) => void,
	unappliedMinor?: number,
): Promise<Result<ExpenseShare, ApiError>> {
	const result = await sendReceiptFile<ExpenseShare>(
		"PUT",
		`/api/expense-shares/${share.id}/proof`,
		file,
		onProgress,
		{
			[PAYMENT_REVIEW_HEADER]: paymentReview(share, unappliedMinor),
			[EXPECTED_REMAINING_HEADER]: String(
				share.remainingMinor ?? (share.status === "pending" ? share.shareAmountMinor : 0),
			),
		},
	);
	if (
		result.err &&
		(result.val.code === PAYMENT_PROOF_NOT_SAVED.code ||
			(result.val.httpStatus && result.val.httpStatus < 500))
	)
		return result;
	if (
		result.ok &&
		result.val.id === share.id &&
		result.val.status === "paid" &&
		result.val.paymentProof
	)
		return result;
	return Err(PAYMENT_PROOF_UNCONFIRMED);
}
