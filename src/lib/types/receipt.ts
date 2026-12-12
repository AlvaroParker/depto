import type { ReceiptContentType } from "@/lib/const/receipts";
import type { ApiError } from "./api";

export interface ReceiptMetadata {
	objectKey: string;
	filename: string;
	contentType: ReceiptContentType;
	sizeBytes: number;
}

/** What a browser may know about an expense's file. Storage keys never leave the server. */
export interface StoredReceipt {
	filename: string;
	/** Changes with every upload, even when the file has the same name. */
	id: string;
	sizeBytes: number;
}

/** Names the file an upload may replace. `none` only attaches when the expense has no file. */
export const REPLACES_RECEIPT_HEADER = "x-receipt-replaces";
export const REPLACES_NO_RECEIPT = "none";

/** `RECEIPT_CHANGED` carries the file stored now, or null when the expense no longer has one. */
export interface ReceiptApiError extends ApiError {
	receipt?: StoredReceipt | null;
}
