import { Err, Ok, type Result } from "ts-results";
import { isApiError } from "@/lib/api/client";
import { householdRequestHeaders } from "@/lib/api/household-header";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseDetail } from "@/lib/types/expense";
import {
	type ReceiptApiError,
	REPLACES_NO_RECEIPT,
	REPLACES_RECEIPT_HEADER,
	type StoredReceipt,
} from "@/lib/types/receipt";

const unconfirmed = {
	code: "RECEIPT_UNCONFIRMED",
	message: "No pudimos confirmar si el comprobante quedó guardado.",
};

/** Sends a receipt or payment proof with progress, which fetch cannot report. */
export function sendReceiptFile<T>(
	method: "POST" | "PUT",
	path: string,
	file: File,
	onProgress?: (percent: number) => void,
	headers: Record<string, string> = {},
): Promise<Result<T, ApiError>> {
	return new Promise((resolve) => {
		const request = new XMLHttpRequest();
		request.open(method, path);
		request.setRequestHeader("content-type", file.type);
		for (const [name, value] of Object.entries({ ...householdRequestHeaders(), ...headers })) {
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
				resolve(payload && typeof payload === "object" ? Ok(payload as T) : Err(unconfirmed));
			} else
				resolve(
					Err({
						...(isApiError(payload) ? payload : { message: "No pudimos subir el comprobante." }),
						httpStatus: request.status,
					}),
				);
		});
		for (const event of ["error", "abort", "timeout"])
			request.addEventListener(event, () => resolve(Err(unconfirmed)));
		try {
			request.send(file);
		} catch {
			resolve(Err(unconfirmed));
		}
	});
}

/**
 * Attaches a file to an expense. It only replaces `replaces`, the file the person saw there, or
 * attaches a first one when it is null. Any other file stays and the request fails with
 * `RECEIPT_CHANGED`.
 */
export async function uploadReceipt(
	expenseId: string,
	file: File,
	replaces: StoredReceipt | null,
	onProgress?: (percent: number) => void,
): Promise<Result<ExpenseDetail, ReceiptApiError>> {
	const result = await sendReceiptFile<ExpenseDetail>(
		"PUT",
		`/api/expenses/${expenseId}/receipt`,
		file,
		onProgress,
		{
			[REPLACES_RECEIPT_HEADER]: replaces?.id ?? REPLACES_NO_RECEIPT,
		},
	);
	return result.ok && (result.val?.id !== expenseId || !result.val.receiptFilename)
		? Err(unconfirmed)
		: result;
}
