import { Err, Ok, type Result } from "ts-results";
import { householdRequestHeaders } from "@/lib/api/household-header";
import { apiRequest } from "@/lib/api/client";
import { BULK_PAYMENT_CONFIRMATION_HEADER } from "@/lib/const/bulk-payments";
import type { ApiError } from "@/lib/types/api";
import type {
	BulkPaymentError,
	BulkPaymentPreview,
	BulkPaymentResponse,
} from "@/lib/types/bulk-payment";

function bulkPaymentPath(paidToParticipantId: string): string {
	return `/api/reimbursements/pay-all/${encodeURIComponent(paidToParticipantId)}`;
}

function parsePayload(request: XMLHttpRequest): unknown {
	try {
		return JSON.parse(request.responseText);
	} catch {
		return null;
	}
}

export function fetchBulkPaymentPreview(
	paidToParticipantId: string,
): Promise<Result<BulkPaymentPreview, ApiError>> {
	return apiRequest<BulkPaymentPreview>(bulkPaymentPath(paidToParticipantId), {
		cache: "no-store",
	});
}

/** Retrying with the same confirmation never pays twice, so a lost connection is safe to retry. */
export function payAllDebt(
	paidToParticipantId: string,
	confirmationToken: string,
	file?: File | null,
	onProgress?: (percent: number) => void,
): Promise<Result<BulkPaymentResponse, BulkPaymentError>> {
	const path = bulkPaymentPath(paidToParticipantId);
	if (!file) {
		return apiRequest<BulkPaymentResponse>(path, {
			headers: { [BULK_PAYMENT_CONFIRMATION_HEADER]: confirmationToken },
			method: "POST",
		});
	}
	return new Promise((resolve) => {
		const request = new XMLHttpRequest();
		request.open("POST", path);
		request.setRequestHeader("content-type", file.type);
		for (const [name, value] of Object.entries(householdRequestHeaders())) {
			request.setRequestHeader(name, value);
		}
		request.setRequestHeader(BULK_PAYMENT_CONFIRMATION_HEADER, confirmationToken);
		request.setRequestHeader("x-receipt-filename", encodeURIComponent(file.name));
		request.setRequestHeader("x-receipt-size", String(file.size));
		request.upload.addEventListener("progress", (event) => {
			if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
		});
		request.addEventListener("load", () => {
			const payload = parsePayload(request);
			if (request.status >= 200 && request.status < 300) {
				resolve(Ok(payload as BulkPaymentResponse));
				return;
			}
			resolve(
				Err(
					typeof payload === "object" && payload && "message" in payload
						? (payload as BulkPaymentError)
						: { message: "No pudimos registrar el pago." },
				),
			);
		});
		request.addEventListener("error", () =>
			resolve(
				Err({
					message:
						"Se perdió la conexión durante la carga. Inténtalo otra vez: el pago no se duplicará.",
				}),
			),
		);
		request.send(file);
	});
}
