import "server-only";

import type { Result } from "ts-results";
import { isExpenseKindIconKey } from "@/lib/const/expense-kinds";
import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type {
	HouseholdInformationField,
	HouseholdInformationInput,
	HouseholdInformationItem,
} from "@/lib/types/household-information";
import { createId } from "@/lib/util/ids";

interface HouseholdInformationItemRow {
	created_at: string;
	created_by_user_id: string;
	customer_reference: string | null;
	icon_key: string;
	id: string;
	notes: string | null;
	payment_url: string | null;
	provider_name: string | null;
	sort_order: number;
	title: string;
	updated_at: string;
	updated_by_name: string;
	updated_by_user_id: string;
}

interface HouseholdInformationFieldRow {
	display_type: "link" | "text";
	id: string;
	item_id: string;
	label: string;
	sort_order: number;
	value: string;
}

export type UpdateHouseholdInformationOutcome =
	{ kind: "not_found" } | { item: HouseholdInformationItem; kind: "updated" };

export type ArchiveHouseholdInformationOutcome = { kind: "archived" } | { kind: "not_found" };

const ITEM_SELECT = `
	SELECT i.id,
	i.title,
	i.icon_key,
	i.provider_name,
	i.customer_reference,
	i.payment_url,
	i.notes,
	i.sort_order,
	i.created_by_user_id,
	i.updated_by_user_id,
	i.created_at,
	i.updated_at,
	p.name AS updated_by_name
	FROM household_information_items i
	JOIN participants p ON p.household_id = i.household_id AND p.user_id = i.updated_by_user_id
	WHERE i.household_id = ? AND i.archived_at IS NULL`;

const MANAGEABLE_ITEM = `id = ?1 AND household_id = ?2 AND archived_at IS NULL
	AND ${activeAdminSql("?2", "?3")}`;

function mapFields(rows: HouseholdInformationFieldRow[]): HouseholdInformationField[] {
	return rows.map((row) => ({
		displayType: row.display_type,
		id: row.id,
		label: row.label,
		sortOrder: row.sort_order,
		value: row.value,
	}));
}

function mapItem(
	row: HouseholdInformationItemRow,
	fields: HouseholdInformationField[],
): HouseholdInformationItem {
	if (!isExpenseKindIconKey(row.icon_key)) throw new Error("Unknown household information icon.");
	return {
		createdAt: row.created_at,
		createdByUserId: row.created_by_user_id,
		...(row.customer_reference ? { customerReference: row.customer_reference } : {}),
		fields,
		iconKey: row.icon_key,
		id: row.id,
		...(row.notes ? { notes: row.notes } : {}),
		...(row.payment_url ? { paymentUrl: row.payment_url } : {}),
		...(row.provider_name ? { providerName: row.provider_name } : {}),
		sortOrder: row.sort_order,
		title: row.title,
		updatedAt: row.updated_at,
		updatedByName: row.updated_by_name,
		updatedByUserId: row.updated_by_user_id,
	};
}

async function loadFields(
	database: D1Database,
	itemIds: string[],
): Promise<HouseholdInformationFieldRow[]> {
	if (!itemIds.length) return [];
	const placeholders = itemIds.map(() => "?").join(", ");
	const result = await database
		.prepare(
			`SELECT id, item_id, label, value, display_type, sort_order
			 FROM household_information_fields
			 WHERE item_id IN (${placeholders})
			 ORDER BY item_id, sort_order`,
		)
		.bind(...itemIds)
		.all<HouseholdInformationFieldRow>();
	return result.results;
}

async function loadItem(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<HouseholdInformationItem | null> {
	const row = await database
		.prepare(`${ITEM_SELECT} AND i.id = ?`)
		.bind(householdId, id)
		.first<HouseholdInformationItemRow>();
	if (!row) return null;
	const fields = await loadFields(database, [id]);
	return mapItem(row, mapFields(fields));
}

function fieldStatements(
	database: D1Database,
	itemId: string,
	householdId: string,
	userId: string,
	input: HouseholdInformationInput,
): D1PreparedStatement[] {
	return input.fields.map((field, index) =>
		database
			.prepare(
				`INSERT INTO household_information_fields
				 (id, item_id, label, value, display_type, sort_order)
				 SELECT ?4, id, ?5, ?6, ?7, ?8
				 FROM household_information_items WHERE ${MANAGEABLE_ITEM}`,
			)
			.bind(
				itemId,
				householdId,
				userId,
				createId(),
				field.label,
				field.value,
				field.displayType,
				index + 1,
			),
	);
}

export async function listHouseholdInformation(
	householdId: string,
	database: D1Database = getDatabase(),
): Promise<Result<HouseholdInformationItem[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(`${ITEM_SELECT} ORDER BY i.sort_order`)
			.bind(householdId)
			.all<HouseholdInformationItemRow>();
		const fields = await loadFields(
			database,
			result.results.map(({ id }) => id),
		);
		const fieldsByItem = new Map<string, HouseholdInformationField[]>();
		for (const field of fields) {
			const current = fieldsByItem.get(field.item_id) ?? [];
			current.push(mapFields([field])[0]);
			fieldsByItem.set(field.item_id, current);
		}
		return result.results.map((row) => mapItem(row, fieldsByItem.get(row.id) ?? []));
	});
}

export async function createHouseholdInformation(
	householdId: string,
	input: HouseholdInformationInput,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdInformationItem | null, DbError>> {
	return safeDbCall(async () => {
		const id = createId();
		const timestamp = now.toISOString();
		const [created] = await database.batch([
			database
				.prepare(
					`INSERT INTO household_information_items
					 (id, household_id, title, icon_key, provider_name, customer_reference, payment_url, notes,
					  retired_sort_key, sort_order, created_by_user_id, updated_by_user_id, created_at, updated_at)
					 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
					        (SELECT COALESCE(MAX(retired_sort_key), 0) + 1 FROM household_information_items),
					        (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM household_information_items WHERE household_id = ?2),
					        ?9, ?9, ?10, ?10
					 WHERE ${activeAdminSql("?2", "?9")}`,
				)
				.bind(
					id,
					householdId,
					input.title,
					input.iconKey,
					input.providerName ?? null,
					input.customerReference ?? null,
					input.paymentUrl ?? null,
					input.notes ?? null,
					userId,
					timestamp,
				),
			...fieldStatements(database, id, householdId, userId, input),
		]);
		if (!created.meta.changes) return null;
		const item = await loadItem(database, householdId, id);
		if (!item) throw new Error("Created household information could not be read.");
		return item;
	});
}

export async function updateHouseholdInformation(
	householdId: string,
	id: string,
	input: HouseholdInformationInput,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<UpdateHouseholdInformationOutcome, DbError>> {
	return safeDbCall(async () => {
		const [updated] = await database.batch([
			database
				.prepare(
					`UPDATE household_information_items
					 SET title = ?4, icon_key = ?5, provider_name = ?6, customer_reference = ?7,
					     payment_url = ?8, notes = ?9, updated_by_user_id = ?3, updated_at = ?10
					 WHERE ${MANAGEABLE_ITEM}`,
				)
				.bind(
					id,
					householdId,
					userId,
					input.title,
					input.iconKey,
					input.providerName ?? null,
					input.customerReference ?? null,
					input.paymentUrl ?? null,
					input.notes ?? null,
					now.toISOString(),
				),
			database
				.prepare(
					`DELETE FROM household_information_fields
					 WHERE item_id IN (SELECT id FROM household_information_items WHERE ${MANAGEABLE_ITEM})`,
				)
				.bind(id, householdId, userId),
			...fieldStatements(database, id, householdId, userId, input),
		]);
		if (!updated.meta.changes) return { kind: "not_found" };
		const item = await loadItem(database, householdId, id);
		if (!item) return { kind: "not_found" };
		return { item, kind: "updated" };
	});
}

export async function archiveHouseholdInformation(
	householdId: string,
	id: string,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ArchiveHouseholdInformationOutcome, DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`UPDATE household_information_items
				 SET archived_at = ?4, updated_at = ?4, updated_by_user_id = ?3
				 WHERE ${MANAGEABLE_ITEM}`,
			)
			.bind(id, householdId, userId, now.toISOString())
			.run();
		return result.meta.changes ? { kind: "archived" } : { kind: "not_found" };
	});
}
