import { Err, Ok, type Result } from "ts-results";
import { householdRequestHeaders } from "@/lib/api/household-header";
import {
	PAYMENT_PROOF_UNCONFIRMED,
	PAYMENT_REVIEW_HEADER,
	paymentReview,
} from "@/lib/const/payment-proofs";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseShare } from "@/lib/types/expense";

export function uploadPaymentProof(
	share: ExpenseShare,
	file: File,
	onProgress?: (percent: number) => void,
): Promise<Result<ExpenseShare, ApiError>> {
	return new Promise((resolve) => {
		const shareId = share.id;
		const request = new XMLHttpRequest();
		request.open("PUT", `/api/expense-shares/${shareId}/proof`);
		request.setRequestHeader("content-type", file.type);
		request.setRequestHeader(PAYMENT_REVIEW_HEADER, paymentReview(share));
		for (const [name, value] of Object.entries(householdRequestHeaders())) {
			request.setRequestHeader(name, value);
		}
		request.setRequestHeader("x-receipt-filename", encodeURIComponent(file.name));
		request.setRequestHeader("x-receipt-size", String(file.size));
		request.upload.addEventListener("progress", (event) => {
			if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
		});
		request.addEventListener("load", () => {
			let payload: unknown;
			try {
				payload = JSON.parse(request.responseText);
			} catch {
				payload = null;
			}
			if (request.status >= 200 && request.status < 300) {
				resolve(
					payload && typeof payload === "object" && "id" in payload && payload.id === shareId
						? Ok(payload as ExpenseShare)
						: Err(PAYMENT_PROOF_UNCONFIRMED),
				);
				return;
			}
			resolve(
				Err(
					typeof payload === "object" && payload && "message" in payload
						? (payload as ApiError)
						: PAYMENT_PROOF_UNCONFIRMED,
				),
			);
		});
		for (const event of ["error", "timeout", "abort"]) {
			request.addEventListener(event, () => resolve(Err(PAYMENT_PROOF_UNCONFIRMED)));
		}
		request.send(file);
	});
}
