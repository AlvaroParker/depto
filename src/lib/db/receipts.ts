import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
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
	{ householdId, userId }: MemberActor,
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
				 WHERE household_id = ?6 AND id = ?7 AND deleted_at IS NULL AND receipt_object_key IS NULL
				   AND EXISTS (${activeParticipantIdSql("?6", "?8")})`,
			)
			.bind(
				receipt.objectKey,
				receipt.filename,
				receipt.contentType,
				receipt.sizeBytes,
				now.toISOString(),
				householdId,
				expenseId,
				userId,
			)
			.run();
		if (update.meta.changes > 0) return { kind: "attached" };

		const racedRow = await readReceiptRow(database, householdId, expenseId);
		if (!racedRow) return { kind: "not_found" };
		const raced = mapReceipt(racedRow);
		if (!raced) return { kind: "not_found" };
		return { kind: "already_attached", receipt: raced };
	});
}

/**
 * Attaches a file, replacing the one there. With `replaces`, the write itself checks that the
 * expense still has that file, or none for null, so a newer one is never lost.
 */
export async function attachExpenseReceipt(
	{ householdId, userId }: MemberActor,
	expenseId: string,
	receipt: ReceiptMetadata,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	replaces?: string | null,
): Promise<Result<ReceiptAttachment, DbError>> {
	return safeDbCall(async () => {
		const previous = await readReceiptRow(database, householdId, expenseId);
		if (!previous) return { attached: false, previousObjectKey: null };
		const update = await database
			.prepare(
				`UPDATE expenses SET receipt_object_key = ?, receipt_filename = ?, receipt_content_type = ?,
				 receipt_size_bytes = ?, updated_at = ?
				 WHERE household_id = ?6 AND id = ?7 AND deleted_at IS NULL
				   AND (?9 = 0 OR receipt_object_key IS ?10)
				   AND EXISTS (${activeParticipantIdSql("?6", "?8")})`,
			)
			.bind(
				receipt.objectKey,
				receipt.filename,
				receipt.contentType,
				receipt.sizeBytes,
				now.toISOString(),
				householdId,
				expenseId,
				userId,
				Number(replaces !== undefined),
				replaces ?? null,
			)
			.run();
		if (!update.meta.changes) return { attached: false, previousObjectKey: null };
		return { attached: true, previousObjectKey: replaces ?? previous.receipt_object_key };
	});
}

export async function detachExpenseReceipt(
	{ householdId, userId }: MemberActor,
	expenseId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ found: boolean; objectKey: string | null }, DbError>> {
	return safeDbCall(async () => {
		const existing = await readReceiptRow(database, householdId, expenseId);
		if (!existing) return { found: false, objectKey: null };
		const update = await database
			.prepare(
				`UPDATE expenses SET receipt_object_key = NULL, receipt_filename = NULL,
				 receipt_content_type = NULL, receipt_size_bytes = NULL, updated_at = ?
				 WHERE household_id = ?2 AND id = ?3 AND deleted_at IS NULL
				   AND EXISTS (${activeParticipantIdSql("?2", "?4")})`,
			)
			.bind(now.toISOString(), householdId, expenseId, userId)
			.run();
		if (!update.meta.changes) return { found: false, objectKey: null };
		return { found: true, objectKey: existing.receipt_object_key };
	});
}
