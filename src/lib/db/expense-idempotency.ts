import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { createId } from "@/lib/util/ids";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

export interface ExpenseIdempotencyInput {
	/** Retries replay only in the household where the original request ran. */
	householdId: string;
	idempotencyKey: string;
	requestHash: string;
	toolName: string;
	userId: string;
}

export interface ExpenseIdempotencyRecord {
	expenseId: string | null;
	householdId: string;
	requestHash: string;
}

interface ExpenseIdempotencyRow {
	expense_id: string | null;
	household_id: string;
	request_hash: string;
}

export async function readExpenseIdempotencyRecord(
	input: Pick<ExpenseIdempotencyInput, "householdId" | "idempotencyKey" | "toolName" | "userId">,
	database: D1Database,
): Promise<ExpenseIdempotencyRecord | null> {
	const row = await database
		.prepare(
			`SELECT request_hash, expense_id, household_id
			 FROM mcp_idempotency_records
			 WHERE user_id = ?1 AND tool_name = ?2 AND idempotency_key = ?3
			   AND EXISTS (${activeParticipantIdSql("?4", "?1")})`,
		)
		.bind(input.userId, input.toolName, input.idempotencyKey, input.householdId)
		.first<ExpenseIdempotencyRow>();
	return row
		? { expenseId: row.expense_id, householdId: row.household_id, requestHash: row.request_hash }
		: null;
}

/**
 * Finds the record for this household. A key first used in another household reads as a conflict
 * so a retry can never reveal or replay that household's expense.
 */
export async function findExpenseIdempotencyRecord(
	input: Pick<ExpenseIdempotencyInput, "householdId" | "idempotencyKey" | "toolName" | "userId">,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseIdempotencyRecord | "conflict" | null, DbError>> {
	return safeDbCall(async () => {
		const record = await readExpenseIdempotencyRecord(input, database);
		if (!record) return null;
		return record.householdId === input.householdId ? record : "conflict";
	});
}

export function prepareCompletedExpenseIdempotencyRecord(
	database: D1Database,
	input: ExpenseIdempotencyInput,
	expenseId: string,
	now: Date,
): D1PreparedStatement {
	return database
		.prepare(
			`INSERT INTO mcp_idempotency_records
			 (id, user_id, tool_name, idempotency_key, request_hash, expense_id, created_at, expires_at, household_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			createId(),
			input.userId,
			input.toolName,
			input.idempotencyKey,
			input.requestHash,
			expenseId,
			now.toISOString(),
			new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
			input.householdId,
		);
}
