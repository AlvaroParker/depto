import "server-only";

import type { Result } from "ts-results";
import { isExpenseKindIconKey } from "@/lib/const/expense-kinds";
import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type { ExpenseKind, ExpenseKindInput } from "@/lib/types/expense-kind";
import { createId } from "@/lib/util/ids";

interface ExpenseKindRow {
	icon_key: string;
	id: string;
	name: string;
	sort_order: number;
}

export type CreateExpenseKindOutcome =
	{ kind: "created"; expenseKind: ExpenseKind } | { kind: "name_taken" } | { kind: "forbidden" };

export type UpdateExpenseKindOutcome =
	{ kind: "not_found" } | { kind: "name_taken" } | { kind: "updated"; expenseKind: ExpenseKind };

const KIND_COLUMNS = "id, name, icon_key, sort_order";

function mapExpenseKind(row: ExpenseKindRow): ExpenseKind {
	if (!isExpenseKindIconKey(row.icon_key)) throw new Error("Unknown expense kind icon key.");
	return {
		iconKey: row.icon_key,
		id: row.id,
		name: row.name,
		sortOrder: row.sort_order,
	};
}

async function findByName(
	database: D1Database,
	householdId: string,
	name: string,
	excludeId?: string,
): Promise<ExpenseKindRow | null> {
	return database
		.prepare(
			`SELECT ${KIND_COLUMNS} FROM expense_kinds
			 WHERE household_id = ? AND name = ? COLLATE NOCASE AND id IS NOT ?`,
		)
		.bind(householdId, name.trim(), excludeId ?? null)
		.first<ExpenseKindRow>();
}

async function readKind(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<ExpenseKindRow | null> {
	return database
		.prepare(`SELECT ${KIND_COLUMNS} FROM expense_kinds WHERE household_id = ? AND id = ?`)
		.bind(householdId, id)
		.first<ExpenseKindRow>();
}

export async function listExpenseKinds(
	householdId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseKind[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT ${KIND_COLUMNS} FROM expense_kinds
				 WHERE household_id = ? ORDER BY sort_order, lower(name)`,
			)
			.bind(householdId)
			.all<ExpenseKindRow>();
		return result.results.map(mapExpenseKind);
	});
}

export async function findExpenseKindById(
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseKind | null, DbError>> {
	return safeDbCall(async () => {
		const row = await readKind(database, householdId, id);
		return row ? mapExpenseKind(row) : null;
	});
}

export async function createExpenseKind(
	{ householdId, userId }: MemberActor,
	input: ExpenseKindInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<CreateExpenseKindOutcome, DbError>> {
	return safeDbCall(async () => {
		if (await findByName(database, householdId, input.name)) return { kind: "name_taken" };
		const id = createId();
		const timestamp = now.toISOString();
		// The retired columns keep their global UNIQUE constraints, so they receive unique fillers.
		const row = await database
			.prepare(
				`INSERT INTO expense_kinds
				 (id, retired_name_key, retired_sort_key, household_id, name, icon_key, sort_order, created_at, updated_at)
				 SELECT ?1, ?1, (SELECT COALESCE(MAX(retired_sort_key), 0) + 1 FROM expense_kinds),
				        ?2, ?3, ?4,
				        (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM expense_kinds WHERE household_id = ?2),
				        ?5, ?5
				 WHERE ${activeAdminSql("?2", "?6")}
				 RETURNING ${KIND_COLUMNS}`,
			)
			.bind(id, householdId, input.name.trim(), input.iconKey, timestamp, userId)
			.first<ExpenseKindRow>();
		if (!row) return { kind: "forbidden" };
		return { expenseKind: mapExpenseKind(row), kind: "created" };
	});
}

export async function updateExpenseKind(
	{ householdId, userId }: MemberActor,
	id: string,
	input: ExpenseKindInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<UpdateExpenseKindOutcome, DbError>> {
	return safeDbCall(async () => {
		if (!(await readKind(database, householdId, id))) return { kind: "not_found" };
		if (await findByName(database, householdId, input.name, id)) return { kind: "name_taken" };
		const row = await database
			.prepare(
				`UPDATE expense_kinds SET name = ?1, icon_key = ?2, updated_at = ?3
				 WHERE household_id = ?4 AND id = ?5 AND ${activeAdminSql("?4", "?6")}
				 RETURNING ${KIND_COLUMNS}`,
			)
			.bind(input.name.trim(), input.iconKey, now.toISOString(), householdId, id, userId)
			.first<ExpenseKindRow>();
		if (!row) return { kind: "not_found" };
		return { expenseKind: mapExpenseKind(row), kind: "updated" };
	});
}
