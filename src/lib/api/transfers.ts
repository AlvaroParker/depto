import { Err, Ok, type Result } from "ts-results";
import type { z } from "zod";
import { apiRequest } from "@/lib/api/client";
import { householdRequestHeaders } from "@/lib/api/household-header";
import type {
	ChangedTransfer,
	RecordedTransfer,
	RecordTransferSchema,
	TransferApplicationPreview,
	TransferError,
	TransferPreviewInputSchema,
	TransferReview,
} from "@/lib/types/transfer";

type TransferResult<T> = Promise<Result<T, TransferError>>;

const path = (transferId: string, action: string) =>
	`/api/transfers/${encodeURIComponent(transferId)}/${action}`;

function post<T>(url: string, body: object): TransferResult<T> {
	return apiRequest<T>(url, { body: JSON.stringify(body), method: "POST" });
}

/** Uses XMLHttpRequest because fetch cannot report how much of a file was sent. */
function postForm<T>(
	url: string,
	form: FormData,
	messages: { disconnected: string; failed: string },
	onProgress?: (percent: number) => void,
): TransferResult<T> {
	return new Promise((resolve) => {
		const request = new XMLHttpRequest();
		request.open("POST", url);
		for (const [name, value] of Object.entries(householdRequestHeaders())) {
			request.setRequestHeader(name, value);
		}
		request.upload.addEventListener("progress", (event) => {
			if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
		});
		request.addEventListener("load", () => {
			let payload: unknown = null;
			try {
				payload = JSON.parse(request.responseText);
			} catch {
				// An empty or unexpected body is handled below by the status.
			}
			if (request.status >= 200 && request.status < 300) {
				resolve(Ok(payload as T));
				return;
			}
			resolve(
				Err(
					typeof payload === "object" && payload && "message" in payload
						? (payload as TransferError)
						: { message: messages.failed },
				),
			);
		});
		const disconnected = () => resolve(Err({ message: messages.disconnected }));
		request.addEventListener("error", disconnected);
		request.addEventListener("abort", disconnected);
		request.send(form);
	});
}

export function previewTransfer(
	input: z.infer<typeof TransferPreviewInputSchema>,
): TransferResult<TransferReview> {
	return post("/api/transfers/preview", input);
}

/** Safe to repeat with the same key: it records at most one transfer. */
export function recordTransfer(
	input: z.infer<typeof RecordTransferSchema>,
	file: File | null,
	onProgress?: (percent: number) => void,
): TransferResult<RecordedTransfer> {
	const form = new FormData();
	form.set("transfer", JSON.stringify(input));
	if (file) form.set("proof", file);
	return postForm(
		"/api/transfers",
		form,
		{
			disconnected:
				"Se cortó la conexión y no sabemos si quedó registrada. Inténtalo otra vez: no se registrará dos veces.",
			failed: "No pudimos confirmar el registro. Inténtalo otra vez: no se registrará dos veces.",
		},
		file ? onProgress : undefined,
	);
}

export function previewApplication(
	transferId: string,
	expenseIds?: string[],
): TransferResult<TransferApplicationPreview> {
	return post(path(transferId, "application/preview"), { expenseIds });
}

export function applyTransfer(
	transferId: string,
	input: { confirmationToken: string; expenseIds?: string[] },
): TransferResult<ChangedTransfer> {
	return post(path(transferId, "application"), input);
}

export function releaseAllocation(
	transferId: string,
	allocationId: number,
): TransferResult<ChangedTransfer> {
	return post(path(transferId, `allocations/${allocationId}/release`), {});
}

export function voidTransfer(
	transferId: string,
	activeAllocationIds: number[],
): TransferResult<ChangedTransfer> {
	return post(path(transferId, "void"), { activeAllocationIds });
}

/** Safe to repeat: the same file is stored once. */
export function addTransferProof(
	transferId: string,
	file: File,
	onProgress?: (percent: number) => void,
): TransferResult<null> {
	const form = new FormData();
	form.set("proof", file);
	return postForm(
		path(transferId, "proofs"),
		form,
		{
			disconnected: "Se cortó la conexión. Inténtalo otra vez: el archivo no se duplicará.",
			failed: "No pudimos guardar el comprobante. Inténtalo otra vez.",
		},
		onProgress,
	);
}
