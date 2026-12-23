import "server-only";

import {
	expenseActorBatch,
	isAgreedExpenseChange,
	isExpenseActorForbidden,
	prepareItemDetailHistory,
} from "./expense-history";
import { paymentEffect, paymentStateSql, shareSettlementSql } from "./payment-review";
import { isSettlementLinked } from "@/lib/const/settlements";
import { applyPaymentCredit, previewIncreaseCredits } from "./payment-credit";

import type { Result } from "ts-results";
import { DEFAULT_CURRENCY } from "@/lib/const/currencies";
import { getDatabase } from "@/lib/db/bindings";
import {
	type ExpenseIdempotencyInput,
	prepareCompletedExpenseIdempotencyRecord,
	readExpenseIdempotencyRecord,
} from "@/lib/db/expense-idempotency";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type {
	ExpenseDetail,
	ExpenseCreateInput,
	ExpensePage,
	ExpensePatch,
	ExpenseQuery,
	ExpenseShare,
	ExpenseSummary,
	ExpenseSplitMode,
} from "@/lib/types/expense";
import { canManageHousehold, type HouseholdRole } from "@/lib/const/roles";
import type { Participant } from "@/lib/types/participant";
import type { PaymentProofContentType } from "@/lib/const/payment-proofs";
import type { PreviousPaymentProof } from "@/lib/types/payment-proof";
import { ExpenseReimbursementSchema } from "@/lib/types/reimbursement";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { createId } from "@/lib/util/ids";
import { receiptDiscount, reviseReceipt } from "@/lib/util/receipt-lines";
import { splitAmount } from "@/lib/util/split-amount";

import { allocateReceipt, type AllocatedReceipt } from "@/lib/types/itemization";
import { withStoredProducts } from "@/lib/types/product";

import { normalizeReceiptIdentity } from "@/lib/types/receipt-identity";

import { expenseReimbursementsStatement, previousPaymentProofsStatement } from "./reimbursements";

interface ExpenseRow {
	deleted_at: string | null;
	merchant_name: string | null;
	merchant_rut: string | null;
	receipt_type: string | null;
	receipt_folio: string | null;
	version: number;
	itemization?: string | null;
	amount_minor: number;
	created_at: string;
	created_by_user_id: string;
	currency: string;
	description: string | null;
	expense_date: string;
	id: string;
	kind_icon_key: ExpenseSummary["kind"]["iconKey"];
	kind_id: string;
	kind_name: string;
	kind_sort_order: number;
	name: string;
	payer_id: string;
	payer_name: string;
	payer_slug: string;
	payer_sort_order: number;
	receipt_content_type: string | null;
	receipt_filename: string | null;
	receipt_object_key: string | null;
	receipt_size_bytes: number | null;
	split_mode: ExpenseSplitMode;
	updated_at: string;
}

interface ShareRow {
	settled_minor: number;
	payment_state: string;
	reimbursed_minor: number;
	remaining_minor: number;
	expense_id: string;
	id: string;
	marked_by_user_id: string | null;
	paid_at: string | null;
	paid_to_participant_id: string | null;
	participant_id: string;
	participant_name: string;
	participant_slug: string;
	participant_sort_order: number;
	proof_content_type: PaymentProofContentType | null;
	proof_filename: string | null;
	proof_object_key?: string | null;
	proof_size_bytes: number | null;
	proof_uploaded_at: string | null;
	proof_uploaded_by_user_id: string | null;
	share_amount_minor: number;
	status: ExpenseShare["status"];
}

interface ParticipantRow {
	id: string;
	name: string;
	slug: string;
	sort_order: number;
}

export interface ExpenseListContext {
	currentParticipantId?: string | null;
	database?: D1Database;
	householdId: string;
	/** Orders deleted expenses by when they were deleted instead of when they happened. */
	latestDeletionFirst?: boolean;
	participantScopeId?: string | null;
}

/** A known refusal before a batch, distinct from a lost database response. */
export class UnavailableExpenseParticipant extends Error {}

/** Current members, plus former members already on this expense when editing it. */
async function findSelectedParticipants(
	database: D1Database,
	householdId: string,
	participantIds: string[],
	expenseId?: string,
): Promise<ParticipantRow[]> {
	const placeholders = participantIds.map(() => "?").join(", ");
	const availability = expenseId
		? `active = 1 OR EXISTS (
		     SELECT 1 FROM expense_shares
		     WHERE expense_id = ? AND participant_id = participants.id
		   )`
		: "active = 1";
	const bindings = expenseId
		? [householdId, expenseId, ...participantIds]
		: [householdId, ...participantIds];
	const result = await database
		.prepare(
			`SELECT id, name, slug, sort_order
			 FROM participants
			 WHERE household_id = ? AND (${availability}) AND id IN (${placeholders})
			 ORDER BY sort_order ASC`,
		)
		.bind(...bindings)
		.all<ParticipantRow>();
	if (result.results.length !== participantIds.length) {
		throw new UnavailableExpenseParticipant("One or more selected participants are not available.");
	}
	return result.results;
}

async function assertPayerAvailable(
	database: D1Database,
	householdId: string,
	payerId: string,
	expenseId?: string,
): Promise<void> {
	const historicalAvailability = expenseId
		? `OR EXISTS (
		     SELECT 1 FROM expenses
		     WHERE id = ? AND paid_by_participant_id = participants.id
		   )`
		: "";
	const bindings = expenseId ? [householdId, payerId, expenseId] : [householdId, payerId];
	const payer = await database
		.prepare(
			`SELECT id
			 FROM participants
			 WHERE household_id = ? AND id = ? AND (active = 1 ${historicalAvailability})`,
		)
		.bind(...bindings)
		.first<{ id: string }>();
	if (!payer) throw new UnavailableExpenseParticipant("The payer is not available.");
}

const expenseSelect = (detail = false) => `
	SELECT e.id, e.deleted_at, e.name, e.description, e.amount_minor, e.currency, e.expense_date,
	       e.receipt_object_key, e.receipt_filename, e.receipt_content_type,
	       e.receipt_size_bytes, e.created_by_user_id, e.created_at, e.updated_at,
	       e.split_mode, ${detail ? "e.itemization, e.version, e.merchant_name, e.merchant_rut, e.receipt_type, e.receipt_folio," : ""}
	       k.id AS kind_id, k.name AS kind_name, k.icon_key AS kind_icon_key,
	       k.sort_order AS kind_sort_order,
	       p.id AS payer_id, p.name AS payer_name, p.slug AS payer_slug,
	       p.sort_order AS payer_sort_order
	FROM expenses e
	JOIN expense_kinds k ON k.id = e.kind_id
	JOIN participants p ON p.id = e.paid_by_participant_id`;

function mapParticipant(id: string, name: string, slug: string, sortOrder: number): Participant {
	return { id, name, slug, sortOrder };
}

function mapShare(row: ShareRow): ExpenseShare {
	return {
		...(row.settled_minor && { settledMinor: row.settled_minor }),
		paymentEffect: paymentEffect(row),
		id: row.id,
		markedByUserId: row.marked_by_user_id,
		paidAt: row.paid_at,
		paidToParticipantId: row.paid_to_participant_id,
		participant: mapParticipant(
			row.participant_id,
			row.participant_name,
			row.participant_slug,
			row.participant_sort_order,
		),
		paymentProof:
			row.proof_filename &&
			row.proof_content_type &&
			row.proof_size_bytes &&
			row.proof_uploaded_at &&
			row.proof_uploaded_by_user_id
				? {
						contentType: row.proof_content_type,
						filename: row.proof_filename,
						sizeBytes: row.proof_size_bytes,
						uploadedAt: row.proof_uploaded_at,
						uploadedByUserId: row.proof_uploaded_by_user_id,
					}
				: null,
		shareAmountMinor: row.share_amount_minor,
		reimbursedMinor: row.reimbursed_minor,
		remainingMinor: row.remaining_minor,
		status: row.status,
	};
}

function mapSummary(row: ExpenseRow, shares: ExpenseShare[]): ExpenseSummary {
	return {
		...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
		amountMinor: row.amount_minor,
		currency: row.currency,
		description: row.description,
		expenseDate: row.expense_date,
		hasReceipt: Boolean(row.receipt_object_key),
		id: row.id,
		kind: {
			iconKey: row.kind_icon_key,
			id: row.kind_id,
			name: row.kind_name,
			sortOrder: row.kind_sort_order,
		},
		name: row.name,
		payer: mapParticipant(row.payer_id, row.payer_name, row.payer_slug, row.payer_sort_order),
		shares,
		splitMode: row.split_mode,
	};
}

function resolveShareAmounts(
	input: Pick<ExpenseCreateInput, "amountMinor" | "shareAllocations" | "splitMode">,
	participants: ParticipantRow[],
	splitMode: ExpenseSplitMode,
): number[] {
	if (splitMode === "equal") {
		if (input.shareAllocations?.length) {
			throw new Error("Equal splits cannot include manual allocations.");
		}
		return splitAmount(input.amountMinor, participants.length);
	}
	const allocations = input.shareAllocations ?? [];
	const allocationByParticipant = new Map(
		allocations.map((allocation) => [allocation.participantId, allocation.shareAmountMinor]),
	);
	if (
		allocations.length !== participants.length ||
		allocationByParticipant.size !== participants.length ||
		participants.some((participant) => !allocationByParticipant.has(participant.id))
	) {
		throw new Error("Manual splits require one allocation per selected participant.");
	}
	const amounts = participants.map(
		(participant) => allocationByParticipant.get(participant.id) ?? 0,
	);
	const total = amounts.reduce((sum, amount) => sum + amount, 0);
	if (
		amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0) ||
		!Number.isSafeInteger(total) ||
		total !== input.amountMinor
	) {
		throw new Error("Manual allocations must be non-negative safe integers with an exact total.");
	}
	return amounts;
}

function mapDetail(row: ExpenseRow, shares: ExpenseShare[]): ExpenseDetail {
	const itemization = row.itemization ? (JSON.parse(row.itemization) as AllocatedReceipt) : null;
	// Sparse corrections must see the same total discount as the detail page on older receipts.
	if (itemization) itemization.discountMinor = receiptDiscount(itemization);
	return {
		...mapSummary(row, shares),
		version: row.version,
		merchantName: row.merchant_name,
		merchantRut: row.merchant_rut,
		receiptType: row.receipt_type,
		folio: row.receipt_folio,
		itemization,
		createdAt: row.created_at,
		createdByUserId: row.created_by_user_id,
		receiptContentType: row.receipt_content_type,
		receiptFilename: row.receipt_filename,
		receiptSizeBytes: row.receipt_size_bytes,
		updatedAt: row.updated_at,
	};
}

function sharesStatement(
	database: D1Database,
	householdId: string,
	expense: string | { sql: string; bindings: unknown[] },
	reviewFiles = false,
	reviewerId?: string,
) {
	const selection = typeof expense === "string" ? { sql: "?", bindings: [expense] } : expense;
	return database
		.prepare(
			`SELECT s.id, s.expense_id, s.share_amount_minor,s.reimbursed_minor,s.remaining_minor, s.status,
			        ${shareSettlementSql} AS settled_minor,
			        ${paymentStateSql("s", reviewerId ? "participant" : "shared")} AS payment_state,
			        s.paid_to_participant_id, s.paid_at, s.marked_by_user_id,
			        p.id AS participant_id, p.name AS participant_name,
			        p.slug AS participant_slug, p.sort_order AS participant_sort_order,
			        ${reviewFiles ? "proof.object_key AS proof_object_key," : ""}
			        proof.filename AS proof_filename, proof.content_type AS proof_content_type,
			        proof.size_bytes AS proof_size_bytes, proof.uploaded_at AS proof_uploaded_at,
			        proof.uploaded_by_user_id AS proof_uploaded_by_user_id
			 FROM expense_shares s
			 JOIN expenses e ON e.id = s.expense_id AND e.household_id = ?
			 JOIN participants p ON p.id = s.participant_id
			 LEFT JOIN expense_share_payment_proofs proof ON proof.share_id = s.id
			 WHERE s.expense_id IN (${selection.sql})
			 ORDER BY p.sort_order ASC`,
		)
		.bind(...(reviewerId ? [reviewerId] : []), householdId, ...selection.bindings);
}

async function groupShares(rows: ShareRow[]) {
	const grouped = new Map<string, ExpenseShare[]>();
	for (const row of rows) {
		const shares = grouped.get(row.expense_id) ?? [];
		const share = mapShare(row);
		if (share.paymentProof && row.proof_object_key)
			share.paymentProof.uploadId = await sha256Base64Url(row.proof_object_key);
		shares.push(share);
		grouped.set(row.expense_id, shares);
	}
	return grouped;
}

async function findExpense(
	database: D1Database,
	householdId: string,
	id: string,
	{ purpose, viewerId }: { purpose?: "payment" | "edit" | "calculation"; viewerId?: string } = {},
): Promise<ExpenseDetail | null> {
	const reviewFiles = purpose === "edit" || purpose === "calculation";
	// The displayed creditor and the share being confirmed must come from the same revision.
	const [header, parts, applications, previousProofs] = await database.batch<unknown>([
		database
			.prepare(
				`${expenseSelect(true)} WHERE e.household_id = ? AND e.id = ? AND e.deleted_at IS NULL`,
			)
			.bind(householdId, id),
		sharesStatement(
			database,
			householdId,
			id,
			reviewFiles,
			purpose === "payment" ? viewerId : undefined,
		),
		// Calculations need every active allocation. Responses omit redirected transfers
		// outside the two parties even after that money was applied to another purchase.
		expenseReimbursementsStatement(database, householdId, id, viewerId, purpose === "calculation"),
		previousPaymentProofsStatement(database, householdId, id, viewerId),
	]);
	const row = header.results[0] as ExpenseRow | undefined;
	if (!row) return null;
	const shares = await groupShares(parts.results as ShareRow[]);
	const reimbursements = applications.results.map((entry) => {
		const payment = entry as Record<string, unknown>;
		return ExpenseReimbursementSchema.parse({
			...payment,
			proofAttached: Boolean(payment.proofAttached),
		});
	});
	const detail = mapDetail(row, shares.get(id) ?? []);
	if (reviewFiles) {
		detail.reviewedReceipt =
			row.receipt_object_key && row.receipt_filename && row.receipt_size_bytes
				? {
						filename: row.receipt_filename,
						id: await sha256Base64Url(row.receipt_object_key),
						sizeBytes: row.receipt_size_bytes,
					}
				: null;
	}
	return {
		...detail,
		reimbursements,
		previousPaymentProofs: previousProofs.results as PreviousPaymentProof[],
	};
}

/** Writes that must commit in the same transaction as the new expense, or not at all. */
export interface ExpenseCreationExtras {
	/** A file already stored in R2 that the expense takes over. */
	receipt?: ReceiptMetadata | null;
	statements?: (expenseId: string) => D1PreparedStatement[];
}

interface PreparedExpenseCreation {
	expenseId: string;
	statements: D1PreparedStatement[];
}

/** Equal splits use the stored household order, so only the resolved shares establish who owes $0. */
export class ZeroPaidShareError extends Error {
	constructor(readonly participantName: string) {
		super("Zero-value shares cannot start paid.");
	}
}

/** Checks the people involved and computes each share exactly as it will be recorded. */
async function resolveExpenseCreation(
	householdId: string,
	input: ExpenseCreateInput,
	database: D1Database,
) {
	const receipt =
		input.itemization && allocateReceipt({ ...input, itemization: input.itemization });
	if (receipt)
		input = {
			...input,
			splitMode: "custom",
			participantIds: receipt.shareAllocations.map((a) => a.participantId),
			shareAllocations: receipt.shareAllocations,
		};
	const participants = await findSelectedParticipants(database, householdId, input.participantIds);
	await assertPayerAvailable(database, householdId, input.paidByParticipantId);
	const splitMode = input.splitMode ?? "equal";
	if (
		splitMode === "open" &&
		!participants.some((participant) => participant.id === input.paidByParticipantId)
	) {
		throw new Error("Open splits require the payer to receive a share.");
	}
	const initialPaidParticipantIds = input.initialPaidParticipantIds ?? [];
	const initialPaidParticipantIdSet = new Set(initialPaidParticipantIds);
	if (
		initialPaidParticipantIdSet.size !== initialPaidParticipantIds.length ||
		initialPaidParticipantIds.includes(input.paidByParticipantId) ||
		initialPaidParticipantIds.some((participantId) => !input.participantIds.includes(participantId))
	) {
		throw new Error("Initial paid participants must be unique selected non-payers.");
	}
	const amounts = resolveShareAmounts(input, participants, splitMode);
	const invalidPayment = participants.find(
		(person, index) => amounts[index] === 0 && initialPaidParticipantIdSet.has(person.id),
	);
	if (invalidPayment) throw new ZeroPaidShareError(invalidPayment.name);
	const shares = participants.map((participant, index) => {
		const status: ExpenseShare["status"] =
			participant.id === input.paidByParticipantId
				? "settled"
				: initialPaidParticipantIdSet.has(participant.id)
					? "paid"
					: "pending";
		return { participant, shareAmountMinor: amounts[index], status };
	});
	return { input, receipt, shares, splitMode };
}

/** The shares `createExpense` would record for this input, without writing anything. */
export async function previewExpenseCreation(
	householdId: string,
	input: ExpenseCreateInput,
	database: D1Database = getDatabase(),
) {
	return safeDbCall(async () => {
		const { shares } = await resolveExpenseCreation(householdId, input, database);
		return shares.map(({ participant, ...share }) => ({
			...share,
			participant: mapParticipant(
				participant.id,
				participant.name,
				participant.slug,
				participant.sort_order,
			),
		}));
	});
}

async function prepareExpenseCreation(
	householdId: string,
	requested: ExpenseCreateInput,
	createdByUserId: string,
	database: D1Database,
	now: Date,
	extras: ExpenseCreationExtras = {},
): Promise<PreparedExpenseCreation> {
	const { input, receipt, shares, splitMode } = await resolveExpenseCreation(
		householdId,
		requested,
		database,
	);
	const identity = normalizeReceiptIdentity(input);
	const expenseId = createId();
	const timestamp = now.toISOString();
	const statements: D1PreparedStatement[] = [
		database
			.prepare(
				`INSERT INTO expenses
				 (id, household_id, name, description, amount_minor, currency, expense_date, kind_id, split_mode,
				  paid_by_participant_id, created_by_user_id, created_at, updated_at, itemization, merchant_name, merchant_rut, receipt_type, receipt_folio,
				  receipt_object_key, receipt_filename, receipt_content_type, receipt_size_bytes)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				expenseId,
				householdId,
				input.name,
				input.description || null,
				input.amountMinor,
				input.currency,
				input.expenseDate,
				input.kindId,
				splitMode,
				input.paidByParticipantId,
				createdByUserId,
				timestamp,
				timestamp,
				receipt ? JSON.stringify(receipt.itemization) : null,
				identity.merchantName,
				identity.merchantRut,
				identity.receiptType,
				identity.folio,
				extras.receipt?.objectKey ?? null,
				extras.receipt?.filename ?? null,
				extras.receipt?.contentType ?? null,
				extras.receipt?.sizeBytes ?? null,
			),
	];
	shares.forEach(({ participant, shareAmountMinor, status }) => {
		statements.push(
			database
				.prepare(
					`INSERT INTO expense_shares
					 (id, expense_id, participant_id, share_amount_minor, status,
					  paid_to_participant_id, paid_at, marked_by_user_id, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					createId(),
					expenseId,
					participant.id,
					shareAmountMinor,
					status,
					status === "settled" ? null : input.paidByParticipantId,
					status === "paid" ? timestamp : null,
					status === "paid" ? createdByUserId : null,
					timestamp,
					timestamp,
				),
		);
	});
	// New splits include only current members. Someone removed after the checks above but before this
	// batch commits makes the amount invalid, which aborts the whole transaction.
	statements.push(
		database
			.prepare(
				`UPDATE expenses SET amount_minor = 0
				 WHERE id = ?1 AND EXISTS (
				   SELECT 1 FROM participants p
				   WHERE p.active = 0 AND (
				     p.id = expenses.paid_by_participant_id
				     OR p.id IN (SELECT participant_id FROM expense_shares WHERE expense_id = ?1)
				   )
				 )`,
			)
			.bind(expenseId),
		...applyPaymentCredit(database, expenseId, timestamp, createdByUserId, { kind: "create" }),
		...(extras.statements?.(expenseId) ?? []),
	);
	return { expenseId, statements };
}

export type IdempotentExpenseCreationOutcome =
	| { expense: ExpenseDetail; kind: "created" }
	| { expense: ExpenseDetail; kind: "replayed" }
	| { kind: "deleted" }
	| { kind: "conflict" }
	| { kind: "in_progress" };

async function resolveExistingIdempotentExpense(
	database: D1Database,
	idempotency: ExpenseIdempotencyInput,
): Promise<Exclude<IdempotentExpenseCreationOutcome, { kind: "created" }> | null> {
	const existing = await readExpenseIdempotencyRecord(idempotency, database);
	if (!existing) return null;
	if (
		existing.householdId !== idempotency.householdId ||
		existing.requestHash !== idempotency.requestHash
	) {
		return { kind: "conflict" };
	}
	if (!existing.expenseId) return { kind: "in_progress" };
	const expense = await findExpense(database, idempotency.householdId, existing.expenseId);
	if (!expense) {
		const deleted = await database
			.prepare(
				"SELECT 1 FROM expenses WHERE household_id = ? AND id = ? AND deleted_at IS NOT NULL",
			)
			.bind(idempotency.householdId, existing.expenseId)
			.first();
		if (deleted) return { kind: "deleted" };
		throw new Error("Idempotent expense could not be read.");
	}
	return { expense, kind: "replayed" };
}

export async function createExpense(
	householdId: string,
	input: ExpenseCreateInput,
	createdByUserId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ExpenseDetail, DbError>> {
	return safeDbCall(async () => {
		const prepared = await prepareExpenseCreation(
			householdId,
			input,
			createdByUserId,
			database,
			now,
		);
		await expenseActorBatch(
			database,
			householdId,
			createdByUserId,
			now.toISOString(),
			prepared.statements,
		);
		const expense = await findExpense(database, householdId, prepared.expenseId);
		if (!expense) throw new Error("Created expense could not be read.");
		return expense;
	});
}

export async function createExpenseIdempotently(
	input: ExpenseCreateInput,
	createdByUserId: string,
	idempotency: ExpenseIdempotencyInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	extras: ExpenseCreationExtras = {},
): Promise<Result<IdempotentExpenseCreationOutcome, DbError>> {
	return safeDbCall(async () => {
		if (idempotency.userId !== createdByUserId) {
			throw new Error("The idempotency owner must be the expense creator.");
		}
		const existing = await resolveExistingIdempotentExpense(database, idempotency);
		if (existing) return existing;

		// A concurrent request may commit before preparation sees that a member left.
		try {
			const prepared = await prepareExpenseCreation(
				idempotency.householdId,
				input,
				createdByUserId,
				database,
				now,
				extras,
			);
			prepared.statements.push(
				prepareCompletedExpenseIdempotencyRecord(database, idempotency, prepared.expenseId, now),
			);
			await expenseActorBatch(
				database,
				idempotency.householdId,
				createdByUserId,
				now.toISOString(),
				prepared.statements,
			);
			const expense = await findExpense(database, idempotency.householdId, prepared.expenseId);
			if (!expense) throw new Error("Created expense could not be read.");
			return { expense, kind: "created" };
		} catch (cause) {
			if (isExpenseActorForbidden(cause)) throw cause;
			// The write may have committed even if its answer or the subsequent detail read failed.
			const raced = await resolveExistingIdempotentExpense(database, idempotency);
			if (raced) return raced;
			throw cause;
		}
	});
}

/** Read the receipt with the version it belongs to. The browser gets upload IDs, never R2 keys. */
export async function findExpenseForReview(
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
	reviewerId?: string,
): Promise<Result<ExpenseDetail | null, DbError>> {
	return safeDbCall(() =>
		findExpense(database, householdId, id, { purpose: "edit", viewerId: reviewerId }),
	);
}

/** Internal only. Never return the full ledger to a client. */
export function findExpenseForCalculation(
	householdId: string,
	id: string,
	database = getDatabase(),
) {
	return safeDbCall(() => findExpense(database, householdId, id, { purpose: "calculation" }));
}

export async function findExpenseById(
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
	reviewerId?: string,
): Promise<Result<ExpenseDetail | null, DbError>> {
	return safeDbCall(() =>
		findExpense(database, householdId, id, { purpose: "payment", viewerId: reviewerId }),
	);
}

export async function listExpenses(
	query: Partial<ExpenseQuery>,
	context: ExpenseListContext,
): Promise<Result<ExpensePage, DbError>> {
	return safeDbCall(async () => {
		const database = context.database ?? getDatabase();
		const page = query.page ?? 1;
		const pageSize = query.pageSize ?? 25;
		const where = [
			"e.household_id = ?",
			query.state === "deleted" ? "e.deleted_at IS NOT NULL" : "e.deleted_at IS NULL",
		];
		const bindings: unknown[] = [context.householdId];
		if (query.dateFrom) {
			where.push("e.expense_date >= ?");
			bindings.push(query.dateFrom);
		}
		if (query.dateTo) {
			where.push("e.expense_date <= ?");
			bindings.push(query.dateTo);
		}
		const search = query.q?.trim();
		if (search) {
			where.push(
				"(lower(e.name) LIKE ? ESCAPE '\\' OR lower(COALESCE(e.description, '')) LIKE ? ESCAPE '\\')",
			);
			const escaped = search
				.toLocaleLowerCase("es")
				.replaceAll("\\", "\\\\")
				.replaceAll("%", "\\%")
				.replaceAll("_", "\\_");
			bindings.push(`%${escaped}%`, `%${escaped}%`);
		}
		if (query.payer) {
			where.push("e.paid_by_participant_id = ?");
			bindings.push(query.payer);
		}
		if (query.kind) {
			where.push("e.kind_id = ?");
			bindings.push(query.kind);
		}
		if (context.participantScopeId) {
			where.push(
				`(e.paid_by_participant_id = ? OR EXISTS (
				  SELECT 1 FROM expense_shares scoped_share
				  WHERE scoped_share.expense_id = e.id
				    AND scoped_share.participant_id = ?
				))`,
			);
			bindings.push(context.participantScopeId, context.participantScopeId);
		}
		if (query.pending === "mine") {
			if (!context.currentParticipantId) {
				throw new Error("The personal pending filter requires a participant identity.");
			}
			where.push(
				`EXISTS (
				 SELECT 1 FROM expense_shares personal_share
				 WHERE personal_share.expense_id = e.id
				   AND personal_share.participant_id = ?
				   AND personal_share.status = 'pending'
				   AND personal_share.share_amount_minor > 0
				   AND personal_share.paid_to_participant_id = e.paid_by_participant_id
				)`,
			);
			bindings.push(context.currentParticipantId);
		} else if (query.pending !== undefined) {
			where.push(
				`${query.pending ? "" : "NOT "}EXISTS (
				 SELECT 1 FROM expense_shares pending_share
				 WHERE pending_share.expense_id = e.id
				   AND pending_share.status = 'pending'
				   AND pending_share.share_amount_minor > 0
				)`,
			);
		}
		const whereSql = where.join(" AND ");
		// Resolve the same ordered page inside one snapshot. A payer correction can
		// change both which expenses match the filter and every share on the page.
		const pageSql = `WHERE ${whereSql}
			ORDER BY ${context.latestDeletionFirst ? "e.deleted_at DESC, " : ""}e.expense_date DESC, e.created_at DESC, e.id DESC
			LIMIT ? OFFSET ?`;
		const pageBindings = [...bindings, pageSize, (page - 1) * pageSize];
		const [count, headers, parts] = await database.batch<unknown>([
			database
				.prepare(`SELECT COUNT(*) AS total FROM expenses e WHERE ${whereSql}`)
				.bind(...bindings),
			database.prepare(`${expenseSelect()} ${pageSql}`).bind(...pageBindings),
			sharesStatement(database, context.householdId, {
				sql: `SELECT e.id FROM expenses e ${pageSql}`,
				bindings: pageBindings,
			}),
		]);
		const shares = await groupShares(parts.results as ShareRow[]);
		const countRow = count.results[0] as { total: number } | undefined;
		return {
			expenses: (headers.results as ExpenseRow[]).map((expense) =>
				mapSummary(expense, shares.get(expense.id) ?? []),
			),
			page,
			pageSize,
			total: countRow?.total ?? 0,
		};
	});
}

export type ExpenseMutation =
	| { kind: "updated"; expense: ExpenseDetail }
	| { kind: "settlement_linked" }
	| { kind: "unsupported_currency" }
	| { kind: "not_found" }
	| { kind: "itemization_required" }
	| { kind: "version_conflict" }
	| { kind: "paid_reset_required" }
	| { kind: "departure_agreed" }
	| { kind: "forbidden" };

export interface ExpenseMutationActor {
	householdRole: HouseholdRole;
	participantId?: string;
	source: "oauth" | "session";
	userId: string;
}

// Recalculating an open split can reset other people's recorded payments. Admins do it in the app;
// connected applications never could, and a migrated role must not hand them that power.
export function canChangeOpenSplitFinancials(actor: ExpenseMutationActor): boolean {
	return actor.source === "session" && canManageHousehold(actor.householdRole);
}

/** People agreed to this expense when someone left, so nobody can change its amounts alone. */
export async function isDepartureExpense(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<boolean> {
	const charge = await database
		.prepare(
			`SELECT 1 FROM departure_charges c JOIN departures d ON d.id = c.departure_id
			WHERE c.expense_id = ? AND d.household_id = ?`,
		)
		.bind(id, householdId)
		.first();
	return charge !== null;
}

async function prepareExpenseUpdate(
	database: D1Database,
	householdId: string,
	existing: ExpenseDetail,
	input: ExpensePatch,
) {
	// The form and sparse patches both default to CLP. An edit must never relabel legacy money.
	if (existing.currency !== DEFAULT_CURRENCY || input.currency !== existing.currency)
		return { kind: "unsupported_currency" } as const;
	const id = existing.id;
	const receipt =
		input.itemization &&
		reviseReceipt(
			{
				...input,
				itemization: {
					...input.itemization,
					items: withStoredProducts(input.itemization.items, existing.itemization?.items),
				},
			},
			existing,
		);
	if (receipt)
		input = {
			...input,
			splitMode: "custom",
			participantIds: receipt.shareAllocations.map((a) => a.participantId),
			shareAllocations: receipt.shareAllocations,
		};
	const itemization = receipt?.itemization ?? existing.itemization;
	const serializedItemization = itemization ? JSON.stringify(itemization) : null;
	const currentParticipantIds = existing.shares.map((share) => share.participant.id).sort();
	const requestedParticipantIds = [...input.participantIds].sort();
	const requestedSplitMode = input.splitMode ?? existing.splitMode;
	const selectedParticipants = await findSelectedParticipants(
		database,
		householdId,
		input.participantIds,
		id,
	);
	await assertPayerAvailable(database, householdId, input.paidByParticipantId, id);
	if (
		requestedSplitMode === "open" &&
		!selectedParticipants.some((participant) => participant.id === input.paidByParticipantId)
	) {
		throw new Error("Open splits require the payer to receive a share.");
	}
	const requestedAmounts = resolveShareAmounts(input, selectedParticipants, requestedSplitMode);
	const requestedAmountByParticipant = new Map(
		selectedParticipants.map((participant, index) => [participant.id, requestedAmounts[index]]),
	);
	const financialChange =
		existing.amountMinor !== input.amountMinor ||
		existing.payer.id !== input.paidByParticipantId ||
		existing.splitMode !== requestedSplitMode ||
		currentParticipantIds.length !== requestedParticipantIds.length ||
		currentParticipantIds.some(
			(participantId, index) => participantId !== requestedParticipantIds[index],
		) ||
		existing.shares.some(
			(share) => requestedAmountByParticipant.get(share.participant.id) !== share.shareAmountMinor,
		);
	// The write refuses this too. Saying it here lets a review explain it before anyone confirms.
	if (financialChange || existing.expenseDate !== input.expenseDate) {
		if (await isDepartureExpense(database, householdId, id))
			return { kind: "departure_agreed" } as const;
		if (existing.shares.some((s) => s.settledMinor)) return { kind: "settlement_linked" } as const;
	}
	if (
		existing.itemization &&
		!receipt &&
		(input.amountMinor !== existing.amountMinor ||
			requestedSplitMode !== "custom" ||
			existing.shares.length !== selectedParticipants.length ||
			existing.shares.some(
				(s) => requestedAmountByParticipant.get(s.participant.id) !== s.shareAmountMinor,
			))
	)
		return { kind: "itemization_required" } as const;

	const before = new Map(existing.shares.map((share) => [share.participant.id, share]));
	const affected = existing.shares.filter(
		(share) =>
			existing.payer.id !== input.paidByParticipantId ||
			requestedAmountByParticipant.get(share.participant.id) !== share.shareAmountMinor,
	);
	const affectedIds = new Set(affected.map((s) => s.id));
	const increases = new Map<string, number>();
	for (const [person, amount] of requestedAmountByParticipant) {
		if (person === input.paidByParticipantId) continue;
		const prior =
			existing.payer.id === input.paidByParticipantId
				? (before.get(person)?.shareAmountMinor ?? 0)
				: 0;
		if (amount > prior) increases.set(person, amount - prior);
	}
	const credits = await previewIncreaseCredits(
		database,
		householdId,
		input.paidByParticipantId,
		increases,
	);
	// Only active applications become available again. Old paid marks can have
	// incomplete transfer records, so never infer released money from the status.
	const applied = new Map<string, number>();
	for (const payment of existing.reimbursements ?? []) {
		if (payment.reversedAt || payment.voidedAt) continue;
		applied.set(payment.debtorId, (applied.get(payment.debtorId) ?? 0) + payment.amountMinor);
	}
	const changes = [...new Set([...currentParticipantIds, ...requestedParticipantIds])]
		.sort()
		.map((participantId) => {
			const share = before.get(participantId);
			const beforeAmountMinor = share?.shareAmountMinor ?? null;
			const afterAmountMinor = requestedAmountByParticipant.get(participantId) ?? null;
			const paid = share && affectedIds.has(share.id) ? (applied.get(participantId) ?? 0) : 0;
			const kept =
				input.paidByParticipantId === existing.payer.id ? Math.min(paid, afterAmountMinor ?? 0) : 0;
			return {
				participantId,
				beforeAmountMinor,
				afterAmountMinor,
				deltaMinor: (afterAmountMinor ?? 0) - (beforeAmountMinor ?? 0),
				remainingBeforeMinor: share?.remainingMinor ?? 0,
				releasedMinor: paid - kept,
				paymentReset: Boolean(
					share && affectedIds.has(share.id) && (share.reimbursedMinor ?? 0) > 0,
				),
				proofRemoved: Boolean(share && affectedIds.has(share.id) && share.paymentProof),
				remainingAfterMinor:
					share && !affectedIds.has(share.id)
						? (share.remainingMinor ?? 0)
						: participantId === input.paidByParticipantId
							? 0
							: (afterAmountMinor ?? 0) - kept - (credits.get(participantId) ?? 0),
			};
		});
	return {
		kind: "ready",
		input,
		requestedSplitMode,
		selectedParticipants,
		requestedAmounts,
		financialChange,
		itemization,
		serializedItemization,
		affected,
		increases,
		credits: [...credits],
		changes,
	} as const;
}

export async function previewExpenseUpdate(
	householdId: string,
	existing: ExpenseDetail,
	input: ExpensePatch,
	actor: ExpenseMutationActor,
	database: D1Database = getDatabase(),
) {
	return safeDbCall(async () => {
		const plan = await prepareExpenseUpdate(database, householdId, existing, input);
		if (plan.kind !== "ready") return plan;
		if (
			plan.financialChange &&
			existing.splitMode === "open" &&
			!canChangeOpenSplitFinancials(actor)
		)
			return { kind: "forbidden" } as const;
		return {
			kind: "preview",
			version: existing.version!,
			beforePayerId: existing.payer.id,
			afterPayerId: input.paidByParticipantId,
			changes: plan.changes,
			credits: plan.credits,
			itemizationChanged:
				plan.serializedItemization !==
				(existing.itemization ? JSON.stringify(existing.itemization) : null),
			requiresPaidReset: plan.changes.some((change) => change.paymentReset),
		} as const;
	});
}

export async function updateExpense(
	householdId: string,
	id: string,
	input: ExpensePatch,
	actor: ExpenseMutationActor,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	expectedVersion?: number,
): Promise<Result<ExpenseMutation, DbError>> {
	return safeDbCall(async () => {
		const existing = await findExpense(database, householdId, id, { purpose: "calculation" });
		if (!existing) return { kind: "not_found" };
		if (expectedVersion !== undefined && expectedVersion !== existing.version)
			return { kind: "version_conflict" };
		const identity = normalizeReceiptIdentity({
			merchantName: input.merchantName === undefined ? existing.merchantName : input.merchantName,
			merchantRut: input.merchantRut === undefined ? existing.merchantRut : input.merchantRut,
			receiptType: input.receiptType === undefined ? existing.receiptType : input.receiptType,
			folio: input.folio === undefined ? existing.folio : input.folio,
		});
		const plan = await prepareExpenseUpdate(database, householdId, existing, input);
		if (plan.kind !== "ready") return plan;
		const requireAdmin = plan.financialChange && existing.splitMode === "open";
		if (
			input.expectedCredits &&
			JSON.stringify(plan.credits) !== JSON.stringify(input.expectedCredits)
		)
			return { kind: "version_conflict" };
		if (requireAdmin && !canChangeOpenSplitFinancials(actor)) return { kind: "forbidden" };
		if (plan.changes.some((change) => change.paymentReset) && !input.resetPaidReimbursements)
			return { kind: "paid_reset_required" };
		const timestamp = now.toISOString();
		// A failed version check aborts the entire D1 batch, including all share writes.
		const statements = [
			database
				.prepare(
					`UPDATE expenses SET
			version = CASE WHEN version = ? AND currency = ? AND deleted_at IS NULL THEN version + 1 ELSE 0 END,
			merchant_name = ?, merchant_rut = ?, receipt_type = ?, receipt_folio = ?, itemization = ?, name = ?, description = ?, amount_minor = ?, expense_date = ?, kind_id = ?,
			split_mode = ?, paid_by_participant_id = ?, updated_at = ? WHERE id = ?`,
				)
				.bind(
					existing.version,
					existing.currency,
					identity.merchantName,
					identity.merchantRut,
					identity.receiptType,
					identity.folio,
					plan.serializedItemization,
					input.name,
					input.description || null,
					input.amountMinor,
					input.expenseDate,
					input.kindId,
					plan.requestedSplitMode,
					input.paidByParticipantId,
					timestamp,
					id,
				),
			...prepareItemDetailHistory(
				database,
				id,
				existing.itemization,
				plan.itemization,
				actor.userId,
				timestamp,
			),
		];
		const affectedIds = new Set(plan.affected.map((s) => s.id));
		const retained = new Set(
			existing.shares.filter((s) => !affectedIds.has(s.id)).map((s) => s.participant.id),
		);
		if (plan.affected.length) {
			const placeholders = plan.affected.map(() => "?").join(",");
			statements.push(
				database
					.prepare(
						`UPDATE reimbursement_allocations SET reversed_at=?,reversed_by_user_id=?,release_reason='expense_edited' WHERE share_id IN (${placeholders}) AND reversed_at IS NULL`,
					)
					.bind(timestamp, actor.userId, ...affectedIds),
				database
					.prepare(`DELETE FROM expense_shares WHERE expense_id = ? AND id IN (${placeholders})`)
					.bind(id, ...affectedIds),
			);
		}
		plan.selectedParticipants.forEach((participant, index) => {
			if (retained.has(participant.id)) return;
			const isPayer = participant.id === input.paidByParticipantId;
			statements.push(
				database
					.prepare(
						`INSERT INTO expense_shares
				(id,expense_id,participant_id,share_amount_minor,status,paid_to_participant_id,created_at,updated_at)
				VALUES (?,?,?,?,?,?,?,?)`,
					)
					.bind(
						createId(),
						id,
						participant.id,
						plan.requestedAmounts[index],
						isPayer ? "settled" : "pending",
						isPayer ? null : input.paidByParticipantId,
						timestamp,
						timestamp,
					),
			);
		});
		if (affectedIds.size && existing.payer.id === input.paidByParticipantId)
			statements.push(
				...applyPaymentCredit(database, id, timestamp, actor.userId, {
					kind: "edit",
					replacedIds: [...affectedIds],
				}),
			);
		if (plan.increases.size) {
			// Credit can be consumed on another purchase without bumping this expense's
			// version. Abort the batch if the resulting amounts differ from the review.
			const reviewed = plan.changes
				.filter((change) => plan.increases.has(change.participantId))
				.map((change) => [change.participantId, change.remainingAfterMinor]);
			statements.push(
				...applyPaymentCredit(database, id, timestamp, actor.userId, {
					kind: "increase",
					increases: plan.increases,
				}),
				database
					.prepare(
						`UPDATE expenses SET version=0 WHERE id=?1 AND EXISTS (
					SELECT 1 FROM expense_shares s JOIN json_each(?2) j ON s.participant_id=j.value->>0
					WHERE s.expense_id=?1 AND s.remaining_minor<>j.value->>1)`,
					)
					.bind(id, JSON.stringify(reviewed)),
			);
		}
		// As on creation, someone removed while this edit was being prepared cannot be newly added as
		// a participant or payer; the invalid amount aborts the batch. Existing participants stay.
		const existingParticipants = new Set(existing.shares.map((share) => share.participant.id));
		const newlyCharged = plan.selectedParticipants
			.map((participant) => participant.id)
			.filter((participantId) => !existingParticipants.has(participantId));
		if (input.paidByParticipantId !== existing.payer.id)
			newlyCharged.push(input.paidByParticipantId);
		if (newlyCharged.length) {
			statements.push(
				database
					.prepare(
						`UPDATE expenses SET amount_minor = 0 WHERE id = ? AND EXISTS (
						   SELECT 1 FROM participants
						   WHERE active = 0 AND id IN (${newlyCharged.map(() => "?").join(",")})
						 )`,
					)
					.bind(id, ...newlyCharged),
			);
		}
		try {
			await expenseActorBatch(
				database,
				householdId,
				actor.userId,
				timestamp,
				statements,
				requireAdmin,
			);
		} catch (cause) {
			if (isExpenseActorForbidden(cause)) return { kind: "forbidden" };
			if (isAgreedExpenseChange(cause)) return { kind: "departure_agreed" };
			if (isSettlementLinked(cause)) return { kind: "settlement_linked" };
			if (!String(cause).includes("valid_expense_version")) throw cause;
			// The version check also fails when the expense was deleted concurrently.
			if (!(await findExpense(database, householdId, id))) return { kind: "not_found" };
			return { kind: "version_conflict" };
		}
		const updated = await findExpense(database, householdId, id, {
			viewerId: actor.participantId,
		});
		if (!updated) return { kind: "not_found" };
		return { kind: "updated", expense: updated };
	});
}

export type ExpenseDeletion = {
	kind:
		| "deleted"
		| "departure_agreed"
		| "settlement_linked"
		| "not_found"
		| "unsupported_currency"
		| "version_conflict"
		| "payment_choice_required";
};

/**
 * Deletes an expense in the household's currency. Others stay as they were recorded, because they
 * cannot be corrected or restored. With the version someone reviewed, nothing is written when the
 * expense changed since, and repeating a deletion that already went through succeeds.
 */
export async function softDeleteExpense(
	householdId: string,
	id: string,
	actorUserId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	expectedVersion?: number,
	payments?: "credit" | "cancel",
): Promise<Result<ExpenseDeletion, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const [result] = await expenseActorBatch(database, householdId, actorUserId, timestamp, [
			database
				.prepare(
					`UPDATE expenses SET deleted_at = ?1, updated_at = ?1
					 WHERE household_id = ?2 AND id = ?3 AND currency = ?4 AND version = COALESCE(?5, version)
					   AND NOT EXISTS (SELECT 1 FROM departure_charges WHERE expense_id = ?3)
					   AND deleted_at IS NULL AND NOT EXISTS (
					     SELECT 1 FROM expense_shares s JOIN expense_share_coverage c ON c.share_id = s.id
					     WHERE s.expense_id = ?3 AND (${shareSettlementSql} > 0 OR c.uncovered_minor <> 0 OR
					       (s.reimbursed_minor > 0 AND (?6 IS NULL OR ?5 IS NULL)))
					   )`,
				)
				.bind(
					timestamp,
					householdId,
					id,
					DEFAULT_CURRENCY,
					expectedVersion ?? null,
					payments ?? null,
				),
			// changes() is the conditional deletion above, never a prior attempt.
			database
				.prepare(
					`INSERT INTO payment_decisions
				(allocation_id, decision, decided_at, actor_user_id, reviewed_version)
				SELECT id, ?, ?, ?, ? FROM reimbursement_allocations
				WHERE changes() = 1 AND expense_id = ? AND reversed_at IS NULL`,
				)
				.bind(payments ?? null, timestamp, actorUserId, expectedVersion ?? null, id),
		]);
		if (result.meta.changes > 0) return { kind: "deleted" };
		const current = await database
			.prepare(
				`SELECT currency, deleted_at, version,
				   EXISTS (SELECT 1 FROM departure_charges WHERE expense_id = expenses.id) AS agreed,
				   EXISTS (SELECT 1 FROM expense_shares s JOIN expense_share_settlements x ON x.share_id = s.id
				     WHERE s.expense_id = expenses.id AND x.settled_minor > 0) AS linked,
				   EXISTS (SELECT 1 FROM payment_decisions d JOIN reimbursement_allocations a
				     ON a.id = d.allocation_id WHERE a.expense_id = expenses.id
				     AND d.reviewed_version = ? AND d.decision = ? AND d.decided_at = expenses.deleted_at) AS repeated
				 FROM expenses WHERE household_id = ? AND id = ?`,
			)
			.bind(expectedVersion ?? null, payments ?? null, householdId, id)
			.first<{
				currency: string;
				deleted_at: string | null;
				version: number;
				repeated: number;
				agreed: number;
				linked: number;
			}>();
		if (!current) return { kind: "not_found" };
		// Detaching a paid share and its proof also advance the expense version.
		if (current.deleted_at)
			return {
				kind:
					current.repeated ||
					(expectedVersion !== undefined && current.version === expectedVersion + 1)
						? "deleted"
						: "not_found",
			};
		if (current.agreed) return { kind: "departure_agreed" };
		if (current.linked) return { kind: "settlement_linked" };
		if (
			current.currency === DEFAULT_CURRENCY &&
			(expectedVersion === undefined || (current.version === expectedVersion && !payments))
		)
			return { kind: "payment_choice_required" };
		return {
			kind: current.currency === DEFAULT_CURRENCY ? "version_conflict" : "unsupported_currency",
		};
	});
}
