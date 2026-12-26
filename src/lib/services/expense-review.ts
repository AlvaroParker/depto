import "server-only";

import { DEFAULT_CURRENCY } from "@/lib/const/currencies";
import { getDatabase } from "@/lib/db/bindings";
import {
	findDuplicateExpenses,
	findExpensePeople,
	prepareDuplicateGuard,
	rejectedByAmountCheck,
} from "@/lib/db/duplicate-expenses";
import { findDraftParticipants } from "@/lib/db/expense-drafts";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { type HouseholdBalance, listHouseholdBalances } from "@/lib/db/expense-review";
import {
	type ExpenseCreationExtras,
	findExpenseForReview,
	findExpenseForCalculation,
	isDepartureExpense,
	previewExpenseUpdate,
	UnavailableExpenseParticipant,
} from "@/lib/db/expenses";
import { safeDbCall } from "@/lib/db/safe-db-call";
import { foldText } from "@/lib/db/text-fold";
import {
	type CreateIdempotentExpenseServiceResult,
	createIdempotentExpenseForActor,
	type ExpenseServiceDependencies,
} from "@/lib/services/expenses";
import type { AuthenticatedActor } from "@/lib/types/actor";
import {
	type ExpenseCreateInput,
	type ExpenseDetail,
	type ExpensePatch,
	ExpensePatchSchema,
} from "@/lib/types/expense";
import type { ExpenseDraftContent } from "@/lib/types/expense-draft";
import type {
	AcknowledgedDuplicate,
	DuplicateConfidence,
	DuplicateField,
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseDeletionReview,
	ExpenseFacts,
	PersonImpact,
	PossibleDuplicate,
	UnavailableSelection,
} from "@/lib/types/expense-review";
import { normalizeReceiptIdentity } from "@/lib/types/receipt-identity";
import {
	expenseFacts,
	receiptLineFacts,
	selectionErrors,
	splitLabel,
} from "@/lib/util/expense-review";
import { participantNames } from "@/lib/util/participant-names";
import { applyReceiptEdits, receiptVersion } from "@/lib/util/receipt-lines";

type StorageError = { kind: "storage_error" };

/** Other expenses that look like the same purchase and that the person has not reviewed yet. */
export async function findPossibleDuplicates(
	householdId: string,
	input: ExpenseCreateInput,
	acknowledged: AcknowledgedDuplicate[] = [],
	database: D1Database = getDatabase(),
): Promise<PossibleDuplicate[] | null> {
	const found = await findDuplicateExpenses(householdId, input, database, acknowledged);
	if (found.err) return null;
	const { matches } = found.val;
	if (matches.length === 0) return [];
	let people: Awaited<ReturnType<typeof findExpensePeople>>;
	try {
		people = await findExpensePeople(
			householdId,
			matches.map((match) => match.expenseId),
			database,
		);
	} catch {
		return null;
	}
	const identity = normalizeReceiptIdentity(input);
	const fold = (text: string | null) => text && foldText(text);
	const merchant = fold(identity.merchantName);
	return matches.map((match) => {
		// Expenses typed by hand often carry the merchant as their name.
		const theirMerchant =
			match.merchantName ?? (merchant && merchant === fold(match.name) ? match.name : null);
		const facts: Array<[DuplicateField, unknown, unknown]> = [
			["merchant", merchant, fold(theirMerchant)],
			["rut", identity.merchantRut, match.merchantRut],
			["documentType", identity.receiptType, match.receiptType],
			["folio", identity.folio, match.folio],
			["date", input.expenseDate, match.expenseDate],
			[
				"amount",
				`${DEFAULT_CURRENCY} ${input.amountMinor}`,
				`${match.currency} ${match.amountMinor}`,
			],
		];
		const known = facts.filter(([, mine, theirs]) => mine && theirs);
		const matched = known.filter(([, mine, theirs]) => mine === theirs).map(([field]) => field);
		const sameName = fold(input.name) === fold(match.name);
		if (sameName && !matched.includes("merchant")) matched.unshift("name");
		const confidence: DuplicateConfidence =
			match.reason === "fiscal_identity"
				? "high"
				: match.reason === "merchant_date_total" || sameName
					? "medium"
					: "low";
		const person = people.get(match.expenseId);
		return {
			amountMinor: match.amountMinor,
			confidence,
			currency: match.currency,
			different: known.filter(([, mine, theirs]) => mine !== theirs).map(([field]) => field),
			expenseDate: match.expenseDate,
			expenseId: match.expenseId,
			matched,
			merchantName: match.merchantName,
			name: match.name,
			payerName: person?.payerName ?? "",
			reason: match.reason,
			registeredByName: person?.registeredByName ?? null,
			version: match.version,
		};
	});
}

/** Use the same membership rules for draft reviews and rejected purchases. */
export async function reviewNewExpenseParticipants(
	content: ExpenseCreateInput | ExpenseDraftContent,
	householdId: string,
	database: D1Database,
) {
	const items = content.itemization?.items ?? [];
	const payerId = content.paidByParticipantId;
	const ids = [
		...new Set([
			...content.participantIds,
			...items.flatMap((item) => item.participantIds ?? []),
			...(payerId ? [payerId] : []),
		]),
	];
	const people = await findDraftParticipants(database, householdId, ids, {
		includeActive: Boolean(content.initialPaidParticipantIds?.length),
	});
	const names = participantNames(people);
	const unavailable = unavailableSelection(content, people);
	return {
		errors: selectionErrors(content, unavailable, names),
		names,
		people,
		unavailable,
	};
}

/** No new role for a former member. A historical recipient is not necessarily a historical payer. */
function unavailableSelection(
	input: ExpenseCreateInput | ExpenseDraftContent | ExpensePatch,
	people: { id: string; active: boolean }[],
	existing?: ExpenseDetail,
): UnavailableSelection {
	const former = new Set(people.filter((p) => !p.active).map((p) => p.id));
	const recipients = new Set([
		...input.participantIds,
		...(input.itemization?.items.flatMap((item) => item.participantIds ?? []) ?? []),
	]);
	for (const share of existing?.shares ?? []) recipients.delete(share.participant.id);
	const payerId = input.paidByParticipantId;
	return {
		participantIds: [...recipients].filter((id) => former.has(id)),
		payerId: payerId && payerId !== existing?.payer.id && former.has(payerId) ? payerId : undefined,
	};
}

type InvalidSelection = {
	errors: Record<string, string[]>;
	kind: "invalid";
	unavailable?: UnavailableSelection;
};

export type ReviewedCreationResult =
	| CreateIdempotentExpenseServiceResult
	| InvalidSelection
	| { duplicates: PossibleDuplicate[]; kind: "possible_duplicate" }
	| { kind: "forbidden" };

/**
 * Records a purchase unless it looks like one nobody has reviewed. The check runs inside the same
 * transaction as the expense, and a repeated request is answered before it, so a retry never
 * mistakes the expense it already created for a duplicate.
 */
export async function createReviewedExpenseForActor(
	input: ExpenseCreateInput,
	actor: Parameters<typeof createIdempotentExpenseForActor>[1],
	idempotency: Parameters<typeof createIdempotentExpenseForActor>[2],
	acknowledgedDuplicates: AcknowledgedDuplicate[],
	dependencies: ExpenseServiceDependencies = {},
	extras: ExpenseCreationExtras = {},
): Promise<ReviewedCreationResult> {
	const database = dependencies.database ?? getDatabase();
	const created = await createIdempotentExpenseForActor(
		input,
		actor,
		idempotency,
		{ ...dependencies, database },
		{
			...extras,
			statements: (expenseId) => [
				...(extras.statements?.(expenseId) ?? []),
				prepareDuplicateGuard(
					actor.householdId,
					input,
					acknowledgedDuplicates,
					expenseId,
					database,
				),
			],
		},
	);
	if (created.kind !== "storage_error") return created;
	if (isExpenseActorForbidden(created.cause)) return { kind: "forbidden" };
	const unavailable = created.cause instanceof UnavailableExpenseParticipant;
	if (!unavailable && !rejectedByAmountCheck(created.cause)) return created;
	// A departure can be detected before the write or by its in-batch membership guard.
	// Only recheck the roster after a definite refusal. An uncertain save must keep its key.
	try {
		const { errors, unavailable } = await reviewNewExpenseParticipants(
			input,
			actor.householdId,
			database,
		);
		if (Object.keys(errors).length) return { kind: "invalid", errors, unavailable };
	} catch {
		return created;
	}
	if (unavailable)
		return {
			kind: "invalid",
			errors: { participantIds: ["Revisa quiénes siguen en la casa y quién pagó."] },
		};
	const duplicates = await findPossibleDuplicates(
		actor.householdId,
		input,
		acknowledgedDuplicates,
		database,
	);
	return duplicates?.length ? { duplicates, kind: "possible_duplicate" } : created;
}

interface PersonChange {
	paymentMinor: number;
	proofRemoved: boolean;
	remainingAfterMinor: number;
	shareAfterMinor: number | null;
	shareBeforeMinor: number | null;
}

/** What each person is owed by an expense, minus what they still owe on it. */
function expenseBalances(payerId: string, remaining: Iterable<[string, number]>) {
	const balances = new Map<string, number>();
	const add = (id: string, amount: number) => balances.set(id, (balances.get(id) ?? 0) + amount);
	for (const [id, amount] of remaining) {
		if (id === payerId) continue;
		add(id, -amount);
		add(payerId, amount);
	}
	return balances;
}

function describeImpact(
	expense: ExpenseDetail,
	payerAfterId: string,
	changes: Map<string, PersonChange>,
	household: HouseholdBalance[],
	viewerId: string,
): PersonImpact[] {
	const before = expenseBalances(
		expense.payer.id,
		expense.shares.map((share) => [share.participant.id, share.remainingMinor ?? 0]),
	);
	const after = expenseBalances(
		payerAfterId,
		[...changes].map(([id, change]) => [id, change.remainingAfterMinor]),
	);
	const payerAfter = household.find((person) => person.id === payerAfterId);
	const payerBefore =
		household.find((person) => person.id === expense.payer.id)?.name ?? expense.payer.name;
	return household.flatMap(({ active, balanceMinor, id, name }) => {
		const change = changes.get(id);
		const balanceAfterMinor = balanceMinor - (before.get(id) ?? 0) + (after.get(id) ?? 0);
		const creditorChange =
			payerAfter && payerAfterId !== expense.payer.id && change && change.remainingAfterMinor > 0
				? {
						after: payerAfter.name,
						before:
							id !== expense.payer.id && (change.shareBeforeMinor ?? 0) > 0 ? payerBefore : null,
					}
				: null;
		if (
			balanceAfterMinor === balanceMinor &&
			!creditorChange &&
			(!change ||
				(change.shareBeforeMinor === change.shareAfterMinor &&
					change.paymentMinor === 0 &&
					!change.proofRemoved))
		)
			return [];
		return [
			{
				active,
				balanceAfterMinor,
				balanceBeforeMinor: balanceMinor,
				creditorChange,
				id,
				isViewer: id === viewerId,
				name,
				paymentMinor: change?.paymentMinor ?? 0,
				proofFilename: change?.proofRemoved
					? expense.shares.find((share) => share.participant.id === id)?.paymentProof?.filename
					: undefined,
				proofRemoved: change?.proofRemoved ?? false,
				shareAfterMinor: change?.shareAfterMinor ?? null,
				shareBeforeMinor: change?.shareBeforeMinor ?? null,
			},
		];
	});
}

/** A payer or description change alone must keep every stored peso, including older rounding. */
function storedDivision(expense: ExpenseDetail) {
	return {
		amountMinor: expense.amountMinor,
		currency: expense.currency,
		paidByParticipantId: expense.payer.id,
		participantIds: expense.shares.map((share) => share.participant.id),
		shareAllocations:
			expense.splitMode === "equal"
				? undefined
				: expense.shares.map((share) => ({
						participantId: share.participant.id,
						shareAmountMinor: share.shareAmountMinor,
					})),
		splitMode: expense.splitMode,
	};
}

/**
 * A division is saved whole, except for a receipt that also changed since it was opened. Then only
 * the lines the person changed replace the stored ones.
 */
function resolveDivision(
	expense: ExpenseDetail,
	{ opened, ...mine }: NonNullable<ExpenseCorrection["division"]>,
	stale: boolean,
) {
	const stored = receiptVersion(expense);
	const { itemization, paidByParticipantId, participantIds } = mine;
	if (!stale || !opened || !stored) return mine;
	if (!itemization && opened.revisit?.payer)
		return { ...storedDivision(expense), paidByParticipantId };
	if (!itemization?.items.every((item) => item.id)) return mine;
	return {
		...mine,
		...applyReceiptEdits(opened, { itemization, participantIds }, stored, opened.revisit),
		paidByParticipantId:
			!opened.revisit?.payer && paidByParticipantId === opened.paidByParticipantId
				? expense.payer.id
				: paidByParticipantId,
	};
}

/** Puts the person's changes on top of the current expense, so nobody else's correction is lost. */
function applyCorrection(
	expense: ExpenseDetail,
	{ details, division }: ExpenseCorrection,
	stale: boolean,
) {
	return ExpensePatchSchema.safeParse({
		description: expense.description,
		expenseDate: expense.expenseDate,
		folio: expense.folio,
		kindId: expense.kind.id,
		merchantName: expense.merchantName,
		merchantRut: expense.merchantRut,
		name: expense.name,
		receiptType: expense.receiptType,
		...details,
		...(division ? resolveDivision(expense, division, stale) : storedDivision(expense)),
	});
}

function factsBefore(expense: ExpenseDetail, household: HouseholdBalance[]) {
	return expenseFacts(expense, new Map(household.map(({ id, name }) => [id, name])));
}

function factsAfter(
	before: ExpenseFacts,
	input: ExpensePatch,
	changes: Map<string, PersonChange>,
	kindName: string,
	household: HouseholdBalance[],
): ExpenseFacts {
	const recorded = new Map(before.people.map((person) => [person.id, person]));
	const { attachment, receiptLines } = before;
	return {
		amountMinor: input.amountMinor,
		attachment,
		currency: input.currency,
		description: input.description || null,
		expenseDate: input.expenseDate,
		kindName,
		merchantName: input.merchantName ?? null,
		merchantRut: normalizeReceiptIdentity(input).merchantRut,
		name: input.name,
		payerId: input.paidByParticipantId,
		payerName:
			household.find(({ id }) => id === input.paidByParticipantId)?.name ?? before.payerName,
		people: household.flatMap(({ id, name }) => {
			const change = changes.get(id);
			// A correction can only keep an active offset, never release it as a payment.
			const prior = recorded.get(id);
			return change?.shareAfterMinor === null || !change
				? []
				: [
						{
							id,
							name,
							paidMinor:
								id === input.paidByParticipantId
									? 0
									: change.shareAfterMinor -
										change.remainingAfterMinor -
										(prior?.settledMinor ?? 0),
							settledMinor: prior?.settledMinor,
							proof: change.proofRemoved ? null : prior?.proof,
							shareMinor: change.shareAfterMinor,
						},
					];
		}),
		receiptLines: input.itemization
			? receiptLineFacts(
					{
						itemization: input.itemization,
						participantIds: input.participantIds,
					},
					receiptLines,
				)
			: receiptLines,
		splitLabel:
			input.splitMode || input.itemization
				? splitLabel(input.splitMode ?? "custom", Boolean(input.itemization ?? receiptLines))
				: before.splitLabel,
	};
}

/** Why a correction cannot be applied, which may be because the expense is no longer the same. */
type CorrectionRefusal = InvalidSelection | { kind: "forbidden" | "itemization_required" };

type PlannedCorrection =
	| CorrectionRefusal
	| StorageError
	| { kind: "departure_agreed" | "not_found" | "settlement_linked" | "unsupported_currency" }
	| { kind: "review"; review: ExpenseCorrectionReview };

export type CorrectionReviewResult =
	| PlannedCorrection
	| { before: ExpenseFacts; kind: "version_conflict"; refusal: CorrectionRefusal; version: number };

/**
 * Shows what a correction does to everyone involved, against the expense as it is right now. With
 * the version the person opened, a correction that no longer fits is reported as a conflict with
 * the current expense and not as a mistake in what they wrote.
 */
export async function reviewExpenseCorrection(
	actor: AuthenticatedActor,
	expenseId: string,
	correction: ExpenseCorrection,
	database: D1Database = getDatabase(),
	openedVersion?: number,
): Promise<CorrectionReviewResult> {
	const found = await findExpenseForCalculation(actor.householdId, expenseId, database);
	if (found.err) return { kind: "storage_error" };
	const expense = found.val;
	if (!expense) return { kind: "not_found" };
	if (expense.currency !== DEFAULT_CURRENCY) return { kind: "unsupported_currency" };
	const stale = openedVersion !== undefined && openedVersion !== expense.version;
	let household: HouseholdBalance[];
	try {
		household = await listHouseholdBalances(actor.householdId, expense, database);
	} catch {
		return { kind: "storage_error" };
	}
	const planned = await planCorrection(actor, expense, correction, stale, household, database);
	if (
		stale &&
		(planned.kind === "forbidden" ||
			planned.kind === "invalid" ||
			planned.kind === "itemization_required")
	)
		return {
			before: factsBefore(expense, household),
			kind: "version_conflict",
			refusal: planned,
			version: expense.version!,
		};
	return planned;
}

async function planCorrection(
	actor: AuthenticatedActor,
	expense: ExpenseDetail,
	correction: ExpenseCorrection,
	stale: boolean,
	household: HouseholdBalance[],
	database: D1Database,
): Promise<PlannedCorrection> {
	const { householdId } = actor;
	const opened = correction.division?.opened;
	if (stale && expense.itemization && opened?.revisit?.firstReceipt) {
		// The initial conversion might never have arrived. Do not merge two unrelated receipts,
		// or claim we can turn a recorded receipt back into a plain split.
		if (!correction.division?.itemization) return { kind: "itemization_required" };
		// A later unanswered save may have replaced every line of the first one.
		const attempted = new Set([
			...opened.itemization.items.map((line) => line.id),
			...opened.revisit.lineIds,
		]);
		if (!expense.itemization.items.some((line) => line.id && attempted.has(line.id)))
			return {
				kind: "invalid",
				errors: {
					itemization: [
						"El recibo actual no conserva ninguna de las líneas de tus intentos anteriores.",
					],
				},
			};
	}
	const parsed = applyCorrection(expense, correction, stale);
	if (!parsed.success) {
		const errors: Record<string, string[]> = {};
		for (const { message, path } of parsed.error.issues)
			(errors[String(path[0] ?? "form")] ??= []).push(message);
		return { errors, kind: "invalid" };
	}
	const input = parsed.data;

	// Someone who left keeps their place in past expenses, but cannot be added to one.
	const unavailable = unavailableSelection(input, household, expense);
	if (unavailable.participantIds.length || unavailable.payerId)
		return {
			errors: selectionErrors(input, unavailable, new Map(household.map((p) => [p.id, p.name]))),
			kind: "invalid",
			unavailable,
		};

	const kind =
		input.kindId === expense.kind.id
			? null
			: await findExpenseKindById(householdId, input.kindId, database);
	if (kind?.err) return { kind: "storage_error" };
	if (kind && !kind.val)
		return { errors: { kindId: ["Selecciona una categoría válida."] }, kind: "invalid" };

	const previewed = await previewExpenseUpdate(householdId, expense, input, actor, database);
	if (previewed.err) return { kind: "storage_error" };
	const preview = previewed.val;
	if (preview.kind !== "preview") return { kind: preview.kind };

	const changes = new Map(
		preview.changes.map((change): [string, PersonChange] => [
			change.participantId,
			{
				paymentMinor: change.releasedMinor,
				proofRemoved: change.proofRemoved,
				remainingAfterMinor: change.remainingAfterMinor,
				shareAfterMinor: change.afterAmountMinor,
				shareBeforeMinor: change.beforeAmountMinor,
			},
		]),
	);
	const identityBefore = normalizeReceiptIdentity(expense);
	const identityAfter = normalizeReceiptIdentity(input);
	const unchanged =
		input.name === expense.name &&
		(input.description || null) === (expense.description || null) &&
		input.expenseDate === expense.expenseDate &&
		input.kindId === expense.kind.id &&
		input.currency === expense.currency &&
		input.amountMinor === expense.amountMinor &&
		input.paidByParticipantId === expense.payer.id &&
		(input.itemization ? "custom" : (input.splitMode ?? "equal")) === expense.splitMode &&
		JSON.stringify(identityBefore) === JSON.stringify(identityAfter) &&
		!preview.itemizationChanged &&
		preview.changes.every((change) => change.beforeAmountMinor === change.afterAmountMinor);
	const before = factsBefore(expense, household);
	return {
		kind: "review",
		review: {
			after: factsAfter(before, input, changes, kind?.val?.name ?? expense.kind.name, household),
			attachment: before.attachment,
			before,
			input: {
				...input,
				expectedCredits: [...preview.credits],
				resetPaidReimbursements: preview.requiresPaidReset,
			},
			people: describeImpact(
				expense,
				input.paidByParticipantId,
				changes,
				household,
				actor.participantId,
			),
			resetsPayments: preview.requiresPaidReset,
			unchanged,
			version: preview.version,
		},
	};
}

export type DeletionReviewResult =
	| StorageError
	| { kind: "departure_agreed" | "not_found" | "settlement_linked" | "unsupported_currency" }
	| { kind: "review"; review: ExpenseDeletionReview };

/** Shows who stops owing, or being owed, when an expense no longer counts. */
export async function reviewExpenseDeletion(
	actor: Pick<AuthenticatedActor, "householdId" | "participantId">,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<DeletionReviewResult> {
	const found = await findExpenseForReview(actor.householdId, expenseId, database);
	if (found.err) return { kind: "storage_error" };
	const expense = found.val;
	if (!expense) return { kind: "not_found" };
	if (expense.currency !== DEFAULT_CURRENCY) return { kind: "unsupported_currency" };
	// The write refuses these too. Saying it first avoids reviewing figures that can never happen.
	const agreed = await safeDbCall(() => isDepartureExpense(database, actor.householdId, expenseId));
	if (agreed.err) return { kind: "storage_error" };
	if (agreed.val) return { kind: "departure_agreed" };
	if (expense.shares.some((share) => (share.settledMinor ?? 0) > 0))
		return { kind: "settlement_linked" };
	let household: HouseholdBalance[];
	try {
		household = await listHouseholdBalances(actor.householdId, expense, database);
	} catch {
		return { kind: "storage_error" };
	}
	const changes = new Map(
		expense.shares.map((share): [string, PersonChange] => [
			share.participant.id,
			{
				paymentMinor: share.reimbursedMinor ?? 0,
				proofRemoved: false,
				remainingAfterMinor: 0,
				shareAfterMinor: null,
				shareBeforeMinor: share.shareAmountMinor,
			},
		]),
	);
	return {
		kind: "review",
		review: {
			before: factsBefore(expense, household),
			people: describeImpact(expense, expense.payer.id, changes, household, actor.participantId),
			version: expense.version!,
		},
	};
}
