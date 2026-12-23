import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql, activeParticipantIdSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { canManageHousehold } from "@/lib/const/roles";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { AuthenticatedActor } from "@/lib/types/actor";
import {
	draftParticipantIds,
	type DraftItemization,
	EMPTY_DRAFT_CONTENT,
	type DraftErrors,
	type DraftParticipant,
	type ExpenseDraft,
	type ExpenseDraftContent,
	type ExpenseDraftStatus,
	type ExpenseDraftSummary,
	type ExpenseDraftVisibility,
} from "@/lib/types/expense-draft";
import { withStoredProducts } from "@/lib/types/product";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import { withLineIds } from "@/lib/util/draft-lines";
import { createId } from "@/lib/util/ids";

export type DraftActor = Pick<AuthenticatedActor, "householdId" | "householdRole" | "userId">;

interface SummaryRow {
	amount_minor: number | null;
	created_by_user_id: string;
	creator_name: string;
	id: string;
	item_count: number;
	name: string | null;
	receipt_object_key: string | null;
	updated_at: string;
	updated_by_name: string;
	visibility: ExpenseDraftVisibility;
}

interface DraftRow extends SummaryRow {
	content: string;
	last_edit_id: string | null;
	published_expense_id: string | null;
	receipt_content_type: ReceiptMetadata["contentType"] | null;
	receipt_filename: string | null;
	receipt_size_bytes: number | null;
	status: ExpenseDraftStatus;
	version: number;
}

/** A draft plus the server-only facts that never leave through an API response. */
export interface StoredDraft {
	draft: ExpenseDraft;
	/** The stored JSON. It keeps fields written by a newer version of the app. */
	rawContent: Record<string, unknown>;
	receipt: ReceiptMetadata | null;
}

/** Why a change did not apply. A draft the actor cannot see reads exactly like a missing one. */
export type DraftRefusal =
	| { kind: "closed"; draft: ExpenseDraft }
	| { kind: "forbidden" }
	| { kind: "not_found" }
	| { kind: "version_conflict"; draft: ExpenseDraft };

/**
 * The single access rule for drafts: an active member sees their own drafts and the ones shared
 * with the household. Reads and writes both use it, so losing the membership ends access at once.
 */
function accessibleDraftSql(alias: string, household: string, user: string): string {
	return `${alias}.household_id = ${household}
		AND (${alias}.created_by_user_id = ${user} OR ${alias}.visibility = 'household')
		AND EXISTS (${activeParticipantIdSql(household, user)})`;
}

/** Only the creator decides who sees a draft. */
const CREATOR_SQL = "created_by_user_id = ?2";

/** An admin can clear a shared draft whose creator left. Private drafts stay out of reach. */
const CAN_DISCARD_SQL = `(created_by_user_id = ?2
	OR (visibility = 'household' AND ${activeAdminSql("?1", "?2")}))`;

const SUMMARY_COLUMNS = `d.id, d.visibility, d.updated_at, d.created_by_user_id, d.receipt_object_key,
	json_extract(d.content, '$.name') AS name,
	json_extract(d.content, '$.amountMinor') AS amount_minor,
	COALESCE(json_array_length(d.content, '$.itemization.items'), 0) AS item_count,
	(SELECT p.name FROM participants p
	 WHERE p.household_id = d.household_id AND p.user_id = d.created_by_user_id) AS creator_name,
	(SELECT p.name FROM participants p
	 WHERE p.household_id = d.household_id AND p.user_id = d.updated_by_user_id) AS updated_by_name`;

const DETAIL_COLUMNS = `${SUMMARY_COLUMNS}, d.content, d.status, d.version, d.published_expense_id,
	CASE WHEN d.updated_by_user_id = ?2 THEN d.last_edit_id END AS last_edit_id,
	d.receipt_filename, d.receipt_content_type, d.receipt_size_bytes`;

function mapSummary(row: SummaryRow, actor: DraftActor): ExpenseDraftSummary {
	return {
		amountMinor: row.amount_minor,
		creatorName: row.creator_name,
		hasReceipt: Boolean(row.receipt_object_key),
		id: row.id,
		isCreator: row.created_by_user_id === actor.userId,
		itemCount: row.item_count,
		name: row.name,
		updatedAt: row.updated_at,
		updatedByName: row.updated_by_name,
		visibility: row.visibility,
	};
}

/** Only referenced people by default. Include all current members to number namesakes as in the editor. */
export async function findDraftParticipants(
	database: D1Database,
	householdId: string,
	ids: string[],
	{ includeActive = false } = {},
): Promise<DraftParticipant[]> {
	if (!includeActive && ids.length === 0) return [];
	const rows = await database
		.prepare(
			`SELECT id, name, slug, sort_order, active FROM participants
			 WHERE household_id = ?1 AND (id IN (SELECT value FROM json_each(?2)) OR (?3 AND active = 1))
			 ORDER BY sort_order`,
		)
		.bind(householdId, JSON.stringify(ids), Number(includeActive))
		.all<{ active: number; id: string; name: string; slug: string; sort_order: number }>();
	return rows.results.map((row) => ({
		active: row.active === 1,
		id: row.id,
		name: row.name,
		slug: row.slug,
		sortOrder: row.sort_order,
	}));
}

/**
 * References in new content must belong to the household. Former members are accepted because the
 * draft may already name them; publishing is what requires everyone to be a current member.
 */
export async function findInvalidDraftReferences(
	database: D1Database,
	householdId: string,
	content: Partial<ExpenseDraftContent>,
): Promise<DraftErrors> {
	const errors: DraftErrors = {};
	const ids = draftParticipantIds(content);
	if ((await findDraftParticipants(database, householdId, ids)).length !== ids.length)
		errors.participantIds = ["Elige solo personas de esta casa."];
	if (content.kindId) {
		const kind = await database
			.prepare("SELECT id FROM expense_kinds WHERE household_id = ? AND id = ?")
			.bind(householdId, content.kindId)
			.first();
		if (!kind) errors.kindId = ["Elige una categoría de esta casa."];
	}
	return errors;
}

async function mapStoredDraft(
	database: D1Database,
	row: DraftRow,
	actor: DraftActor,
): Promise<StoredDraft> {
	const rawContent = JSON.parse(row.content) as Record<string, unknown>;
	const content = { ...EMPTY_DRAFT_CONTENT, ...rawContent } as ExpenseDraftContent;
	const summary = mapSummary(row, actor);
	const receipt = row.receipt_object_key
		? {
				contentType: row.receipt_content_type!,
				filename: row.receipt_filename!,
				objectKey: row.receipt_object_key,
				sizeBytes: row.receipt_size_bytes!,
			}
		: null;
	return {
		draft: {
			...summary,
			canDiscard:
				summary.isCreator ||
				(row.visibility === "household" && canManageHousehold(actor.householdRole)),
			content,
			...(row.last_edit_id ? { lastEditId: row.last_edit_id } : {}),
			participants: await findDraftParticipants(
				database,
				actor.householdId,
				draftParticipantIds(content),
			),
			publishedExpenseId: row.published_expense_id,
			receipt: receipt && {
				contentType: receipt.contentType,
				filename: receipt.filename,
				sizeBytes: receipt.sizeBytes,
				uploadId: await sha256Base64Url(receipt.objectKey),
			},
			status: row.status,
			version: row.version,
		},
		rawContent,
		receipt,
	};
}

function prepareDraftRead(
	database: D1Database,
	actor: DraftActor,
	id: string,
): D1PreparedStatement {
	return database
		.prepare(
			`SELECT ${DETAIL_COLUMNS} FROM expense_drafts d
			 WHERE d.id = ?3 AND ${accessibleDraftSql("d", "?1", "?2")}`,
		)
		.bind(actor.householdId, actor.userId, id);
}

async function readDraft(
	database: D1Database,
	actor: DraftActor,
	id: string,
): Promise<StoredDraft | null> {
	const row = await prepareDraftRead(database, actor, id).first<DraftRow>();
	return row ? mapStoredDraft(database, row, actor) : null;
}

/**
 * Writes and reads the draft in one transaction. The answer is the version this write produced, or
 * the one that refused it, and never a version someone else saved in between.
 */
async function writeAndReadDraft(
	database: D1Database,
	actor: DraftActor,
	id: string,
	write: D1PreparedStatement,
): Promise<{ stored: StoredDraft | null; written: boolean }> {
	const [written, read] = await database.batch<DraftRow>([
		write,
		prepareDraftRead(database, actor, id),
	]);
	const row = read.results[0];
	return {
		stored: row ? await mapStoredDraft(database, row, actor) : null,
		written: written.meta.changes === 1,
	};
}

export function findExpenseDraft(
	actor: DraftActor,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<StoredDraft | null, DbError>> {
	return safeDbCall(() => readDraft(database, actor, id));
}

/** Open drafts the actor can resume, most recently edited first. */
export function listExpenseDrafts(
	actor: DraftActor,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseDraftSummary[], DbError>> {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT ${SUMMARY_COLUMNS} FROM expense_drafts d
				 WHERE d.status = 'open' AND ${accessibleDraftSql("d", "?1", "?2")}
				 ORDER BY d.updated_at DESC, d.id`,
			)
			.bind(actor.householdId, actor.userId)
			.all<SummaryRow>();
		return rows.results.map((row) => mapSummary(row, actor));
	});
}

export function countExpenseDrafts(
	actor: DraftActor,
	database: D1Database = getDatabase(),
): Promise<Result<number, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT COUNT(*) AS total FROM expense_drafts d
				 WHERE d.status = 'open' AND ${accessibleDraftSql("d", "?1", "?2")}`,
			)
			.bind(actor.householdId, actor.userId)
			.first<{ total: number }>();
		return row?.total ?? 0;
	});
}

/** Explains a refusal from the current row, or returns null when this version is still open. */
export function draftRefusal(
	stored: StoredDraft | null,
	expectedVersion: number,
): DraftRefusal | null {
	if (!stored) return { kind: "not_found" };
	if (stored.draft.status !== "open") return { draft: stored.draft, kind: "closed" };
	if (stored.draft.version !== expectedVersion)
		return { draft: stored.draft, kind: "version_conflict" };
	return null;
}

/**
 * Changes a draft in one conditional statement: it applies only while the draft is open, still at
 * the version the actor saw, and within their reach. `set` starts binding at ?6.
 */
async function changeDraft(
	database: D1Database,
	actor: DraftActor,
	id: string,
	expectedVersion: number,
	change: { allowed?: string; bindings: unknown[]; editId?: string; set: string },
	now: Date,
): Promise<DraftRefusal | { draft: ExpenseDraft; kind: "updated" }> {
	const update = database
		.prepare(
			`UPDATE expense_drafts
			 SET version = version + 1, updated_at = ?5, updated_by_user_id = ?2, ${change.set},
			     last_edit_id = ?
			 WHERE id = ?3 AND version = ?4 AND status = 'open'
			   AND ${accessibleDraftSql("expense_drafts", "?1", "?2")}
			   ${change.allowed ? `AND ${change.allowed}` : ""}`,
		)
		.bind(
			actor.householdId,
			actor.userId,
			id,
			expectedVersion,
			now.toISOString(),
			...change.bindings,
			change.editId ?? null,
		);
	const { stored, written } = await writeAndReadDraft(database, actor, id, update);
	if (written && stored) return { draft: stored.draft, kind: "updated" };
	return draftRefusal(stored, expectedVersion) ?? { kind: "forbidden" };
}

export type CreateDraftOutcome =
	| { draft: ExpenseDraft; kind: "created" }
	| { draft: ExpenseDraft; kind: "replayed" }
	/** The key was already used with other content. The draft it created is returned. */
	| { draft: ExpenseDraft; kind: "conflict" }
	| { kind: "forbidden" };

export function createExpenseDraft(
	actor: DraftActor,
	content: ExpenseDraftContent,
	creation: { hash: string; key: string } | null,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<CreateDraftOutcome, DbError>> {
	return safeDbCall(async () => {
		const id = createId();
		const insert = database
			.prepare(
				`INSERT INTO expense_drafts
				 (id, household_id, created_by_user_id, creation_key, creation_hash, content, created_at,
				  updated_at, updated_by_user_id)
				 SELECT ?3, ?1, ?2, ?4, ?5, ?6, ?7, ?7, ?2
				 WHERE EXISTS (${activeParticipantIdSql("?1", "?2")})
				 ON CONFLICT (household_id, created_by_user_id, creation_key)
				   WHERE creation_key IS NOT NULL DO NOTHING`,
			)
			.bind(
				actor.householdId,
				actor.userId,
				id,
				creation?.key ?? null,
				creation?.hash ?? null,
				JSON.stringify({
					...content,
					itemization: content.itemization && keepProducts(content.itemization),
				}),
				now.toISOString(),
			);
		const created = await writeAndReadDraft(database, actor, id, insert);
		if (created.stored) return { draft: created.stored.draft, kind: "created" };
		if (!creation) return { kind: "forbidden" };
		const previous = await database
			.prepare(
				`SELECT id, creation_hash FROM expense_drafts
				 WHERE household_id = ? AND created_by_user_id = ? AND creation_key = ?`,
			)
			.bind(actor.householdId, actor.userId, creation.key)
			.first<{ creation_hash: string; id: string }>();
		const stored = previous && (await readDraft(database, actor, previous.id));
		if (!stored) return { kind: "forbidden" };
		return {
			draft: stored.draft,
			kind: previous.creation_hash === creation.hash ? "replayed" : "conflict",
		};
	});
}

export type SaveDraftOutcome = DraftRefusal | { draft: ExpenseDraft; kind: "updated" };

/** Product details that a client left out are the ones already in the draft. */
function keepProducts(
	itemization: DraftItemization,
	stored?: DraftItemization | null,
): DraftItemization {
	return { ...itemization, items: withStoredProducts(itemization.items, stored?.items) };
}

/**
 * Replaces only the fields in `patch`, on exactly the version the actor saw.
 * Only the creator can change visibility in the same write.
 *
 * An older version is always refused, even when the draft already holds every value in `patch`: that
 * alone cannot tell a retry from another tab that changed something else too. The refusal carries
 * the current draft, so the editor can identify its own last write after a lost response.
 */
export function saveExpenseDraft(
	actor: DraftActor,
	id: string,
	patch: Partial<ExpenseDraftContent>,
	expectedVersion: number,
	database: D1Database = getDatabase(),
	editId?: string,
	visibility?: ExpenseDraftVisibility,
	now: Date = new Date(),
): Promise<Result<SaveDraftOutcome, DbError>> {
	return safeDbCall(async () => {
		const stored = await readDraft(database, actor, id);
		const refusal = draftRefusal(stored, expectedVersion);
		if (refusal) return refusal;
		const { draft, rawContent } = stored!;
		const previous = draft.content.itemization;
		const itemization =
			patch.itemization &&
			keepProducts(
				{ ...patch.itemization, items: withLineIds(patch.itemization.items, previous?.items) },
				previous,
			);
		const content = JSON.stringify({
			...rawContent,
			...patch,
			...(itemization ? { itemization } : {}),
		});
		return changeDraft(
			database,
			actor,
			id,
			expectedVersion,
			visibility === undefined
				? { bindings: [content], editId, set: "content = ?6" }
				: {
						allowed: CREATOR_SQL,
						bindings: [content, visibility],
						set: "content = ?6, visibility = ?7",
					},
			now,
		);
	});
}

export function setExpenseDraftVisibility(
	actor: DraftActor,
	id: string,
	visibility: ExpenseDraftVisibility,
	expectedVersion: number,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<SaveDraftOutcome, DbError>> {
	return safeDbCall(() =>
		changeDraft(
			database,
			actor,
			id,
			expectedVersion,
			{ allowed: CREATOR_SQL, bindings: [visibility], set: "visibility = ?6" },
			now,
		),
	);
}

export function setExpenseDraftReceipt(
	actor: DraftActor,
	id: string,
	receipt: ReceiptMetadata | null,
	expectedVersion: number,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<SaveDraftOutcome, DbError>> {
	return safeDbCall(() =>
		changeDraft(
			database,
			actor,
			id,
			expectedVersion,
			{
				bindings: [
					receipt?.objectKey ?? null,
					receipt?.filename ?? null,
					receipt?.contentType ?? null,
					receipt?.sizeBytes ?? null,
				],
				set: `receipt_object_key = ?6, receipt_filename = ?7, receipt_content_type = ?8,
					receipt_size_bytes = ?9`,
			},
			now,
		),
	);
}

/** Closes the draft and erases what it contained. Only the fact that it existed remains. */
export function discardExpenseDraft(
	actor: DraftActor,
	id: string,
	expectedVersion: number,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<SaveDraftOutcome, DbError>> {
	return safeDbCall(() =>
		changeDraft(
			database,
			actor,
			id,
			expectedVersion,
			{
				allowed: CAN_DISCARD_SQL,
				bindings: [],
				set: `status = 'discarded', closed_at = ?5, closed_by_user_id = ?2, content = '{}',
					receipt_object_key = NULL, receipt_filename = NULL, receipt_content_type = NULL,
					receipt_size_bytes = NULL`,
			},
			now,
		),
	);
}

/**
 * Closes the draft as part of the transaction that creates its expense. If the draft changed, was
 * closed, or left the actor's reach since it was read, version 0 breaks `current_expense_draft`
 * and nothing in the transaction is kept, so a draft can never yield a second expense.
 */
export function preparePublishedDraft(
	database: D1Database,
	actor: DraftActor,
	id: string,
	expectedVersion: number,
	expenseId: string,
	now: Date = new Date(),
): D1PreparedStatement {
	return database
		.prepare(
			`UPDATE expense_drafts SET
			   version = CASE
			     WHEN version = ?4 AND status = 'open'
			       AND ${accessibleDraftSql("expense_drafts", "?1", "?2")}
			     THEN version + 1 ELSE 0 END,
			   status = 'published', published_expense_id = ?6, closed_at = ?5, closed_by_user_id = ?2,
			   last_edit_id = NULL,
			   updated_at = ?5, updated_by_user_id = ?2, receipt_object_key = NULL,
			   receipt_filename = NULL, receipt_content_type = NULL, receipt_size_bytes = NULL
			 WHERE id = ?3`,
		)
		.bind(actor.householdId, actor.userId, id, expectedVersion, now.toISOString(), expenseId);
}

export function isReceiptObjectReferenced(
	objectKey: string,
	database: D1Database = getDatabase(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT EXISTS (SELECT 1 FROM expenses WHERE receipt_object_key = ?1)
				     OR EXISTS (SELECT 1 FROM expense_drafts WHERE receipt_object_key = ?1) AS referenced`,
			)
			.bind(objectKey)
			.first<{ referenced: number }>();
		return row?.referenced !== 0;
	});
}
