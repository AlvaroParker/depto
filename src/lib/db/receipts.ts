import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { ReceiptMetadata } from "@/lib/types/receipt";

interface ReceiptRow {
	receipt_content_type: ReceiptMetadata["contentType"] | null;
	receipt_filename: string | null;
	receipt_object_key: string | null;
	receipt_size_bytes: number | null;
}

const SELECT_RECEIPT = `SELECT receipt_object_key, receipt_filename, receipt_content_type, receipt_size_bytes
	FROM expenses WHERE household_id = ? AND id = ? AND deleted_at IS NULL`;

function mapReceipt(row: ReceiptRow | null): ReceiptMetadata | null {
	if (
		!row?.receipt_object_key ||
		!row.receipt_filename ||
		!row.receipt_content_type ||
		!row.receipt_size_bytes
	)
		return null;
	return {
		contentType: row.receipt_content_type,
		filename: row.receipt_filename,
		objectKey: row.receipt_object_key,
		sizeBytes: row.receipt_size_bytes,
	};
}

function readReceiptRow(
	database: D1Database,
	householdId: string,
	expenseId: string,
): Promise<ReceiptRow | null> {
	return database.prepare(SELECT_RECEIPT).bind(householdId, expenseId).first<ReceiptRow>();
}

export async function findExpenseReceipt(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ReceiptMetadata | null, DbError>> {
	return safeDbCall(async () => mapReceipt(await readReceiptRow(database, householdId, expenseId)));
}

export interface ReceiptAttachment {
	attached: boolean;
	previousObjectKey: string | null;
}

export type ReceiptAttachmentIfMissing =
	| { kind: "already_attached"; receipt: ReceiptMetadata }
	| { kind: "attached" }
	| { kind: "not_found" };

export async function attachExpenseReceiptIfMissing(
	householdId: string,
	expenseId: string,
	receipt: ReceiptMetadata,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ReceiptAttachmentIfMissing, DbError>> {
	return safeDbCall(async () => {
		const existingRow = await readReceiptRow(database, householdId, expenseId);
		if (!existingRow) return { kind: "not_found" };
		const existing = mapReceipt(existingRow);
		if (existing) return { kind: "already_attached", receipt: existing };

		const update = await database
			.prepare(
				`UPDATE expenses
				 SET receipt_object_key = ?, receipt_filename = ?, receipt_content_type = ?,
				     receipt_size_bytes = ?, updated_at = ?
				 WHERE household_id = ? AND id = ? AND deleted_at IS NULL AND receipt_object_key IS NULL`,
			)
			.bind(
				receipt.objectKey,
				receipt.filename,
				receipt.contentType,
				receipt.sizeBytes,
				now.toISOString(),
				householdId,
				expenseId,
			)
			.run();
		if (update.meta.changes > 0) return { kind: "attached" };

		const racedRow = await readReceiptRow(database, householdId, expenseId);
		if (!racedRow) return { kind: "not_found" };
		const raced = mapReceipt(racedRow);
		if (!raced) throw new Error("Receipt attachment did not persist.");
		return { kind: "already_attached", receipt: raced };
	});
}

export async function attachExpenseReceipt(
	householdId: string,
	expenseId: string,
	receipt: ReceiptMetadata,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ReceiptAttachment, DbError>> {
	return safeDbCall(async () => {
		const previous = await readReceiptRow(database, householdId, expenseId);
		if (!previous) return { attached: false, previousObjectKey: null };
		const update = await database
			.prepare(
				`UPDATE expenses SET receipt_object_key = ?, receipt_filename = ?, receipt_content_type = ?,
				 receipt_size_bytes = ?, updated_at = ?
				 WHERE household_id = ? AND id = ? AND deleted_at IS NULL`,
			)
			.bind(
				receipt.objectKey,
				receipt.filename,
				receipt.contentType,
				receipt.sizeBytes,
				now.toISOString(),
				householdId,
				expenseId,
			)
			.run();
		return { attached: update.meta.changes > 0, previousObjectKey: previous.receipt_object_key };
	});
}

export async function detachExpenseReceipt(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ found: boolean; objectKey: string | null }, DbError>> {
	return safeDbCall(async () => {
		const existing = await readReceiptRow(database, householdId, expenseId);
		if (!existing) return { found: false, objectKey: null };
		await database
			.prepare(
				`UPDATE expenses SET receipt_object_key = NULL, receipt_filename = NULL,
				 receipt_content_type = NULL, receipt_size_bytes = NULL, updated_at = ?
				 WHERE household_id = ? AND id = ? AND deleted_at IS NULL`,
			)
			.bind(now.toISOString(), householdId, expenseId)
			.run();
		return { found: true, objectKey: existing.receipt_object_key };
	});
}
