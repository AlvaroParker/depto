import "server-only";

import type { Result } from "ts-results";
import type { z } from "zod";
import { getDatabase } from "@/lib/db/bindings";
import {
	type AuditedExpense,
	readAuditedExpense,
	readDeletionActors,
	readHistoryNames,
	readOutstandingDebts,
} from "@/lib/db/expense-audit";
import { type ParticipantRoster, readParticipantNames } from "@/lib/db/participants";
import { getExpenseHistory, isExpenseActorForbidden } from "@/lib/db/expense-history";
import { listExpenses } from "@/lib/db/expenses";
import { readRestorationParticipants, restoreExpense } from "@/lib/db/restore-expense";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type { ExpenseSummary } from "@/lib/types/expense";
import type {
	HistoryEntry,
	RestorationDebt,
	RestorationReview,
	RestoreExpenseInputSchema,
	RestoreExpenseResponse,
} from "@/lib/types/expense-history";
import { buildHistoryEntries, isSameOperation } from "@/lib/util/expense-history";

const HISTORY_PAGE_EVENTS = 50;
const DELETED_PAGE_SIZE = 25;

type HistoryActor = Pick<MemberActor, "householdId" | "userId">;

export interface ExpenseHistoryView {
	deletedBy: string | null;
	entries: HistoryEntry[];
	expense: AuditedExpense & { payerName: string };
	nextBeforeEventId: number | null;
	/** Only deleted expenses can be restored. */
	restoration: RestorationReview | null;
}

/** Works for active and deleted expenses. Another household's expense reads as missing. */
export function getExpenseHistoryView(
	actor: HistoryActor,
	expenseId: string,
	beforeEventId?: number,
	database = getDatabase(),
): Promise<Result<ExpenseHistoryView | null, DbError>> {
	return safeDbCall(async () => {
		const { householdId } = actor;
		// The version must be read before the impact. If the expense changes in between, the review
		// carries an old version and its confirmation is rejected instead of applying unseen changes.
		const expense = await readAuditedExpense(database, householdId, expenseId);
		if (!expense) return null;
		const [history, names] = await Promise.all([
			readWholeOperations(householdId, expenseId, beforeEventId, database),
			readHistoryNames(database, householdId, expenseId),
		]);
		const [deletionActors, restoration] = await Promise.all([
			readDeletionActors(database, householdId, [expenseId], names.actors),
			expense.deletedAt ? reviewRestoration(actor, expense, database, names) : null,
		]);
		return {
			deletedBy: deletionActors.get(expenseId) ?? null,
			entries: buildHistoryEntries(history.events, names, expense.currency),
			expense: { ...expense, payerName: names.participants.get(expense.payerId) ?? "Sin dato" },
			nextBeforeEventId: history.nextBeforeEventId,
			restoration,
		};
	});
}

/**
 * One correction can leave dozens of events. A page never ends in the middle of one, or a share
 * replaced by the correction would look like a person who left the expense.
 */
async function readWholeOperations(
	householdId: string,
	expenseId: string,
	beforeEventId: number | undefined,
	database: D1Database,
) {
	const read = async (cursor: number | undefined) => {
		const page = await getExpenseHistory(
			householdId,
			{ beforeEventId: cursor, expenseId, limit: HISTORY_PAGE_EVENTS },
			database,
		);
		if (page.err) throw page.val.cause;
		return page.val ?? { events: [], nextBeforeEventId: null };
	};
	let { events, nextBeforeEventId } = await read(beforeEventId);
	while (nextBeforeEventId && isSameOperation(events[0], events.at(-1)!)) {
		const more = await read(nextBeforeEventId);
		events = [...events, ...more.events];
		nextBeforeEventId = more.nextBeforeEventId;
	}
	if (nextBeforeEventId) {
		const last = events.at(-1)!;
		events = events.slice(
			0,
			events.findIndex((event) => isSameOperation(event, last)),
		);
		nextBeforeEventId = events.at(-1)!.eventId;
	}
	return { events, nextBeforeEventId };
}

/**
 * Names and departures must come from the same roster. If someone leaves or rejoins afterwards, the
 * reviewed inactive people no longer match the household and the confirmation is rejected.
 */
async function reviewRestoration(
	actor: HistoryActor,
	expense: AuditedExpense,
	database: D1Database,
	{ inactiveIds, participants: names }: ParticipantRoster,
): Promise<RestorationReview | null> {
	if (expense.currency !== "CLP") return null;
	const [people, outstanding] = await Promise.all([
		readRestorationParticipants(database, actor.householdId, expense.id),
		readOutstandingDebts(database, actor.householdId),
	]);
	const payer = people.find(({ id }) => id === expense.payerId);
	if (!payer) return null;
	const person = ({ id }: { id: string }) => ({ id, name: names.get(id) ?? id });
	const obligations = people.flatMap(({ id, creditorId, remainingMinor }) =>
		creditorId && remainingMinor
			? [{ fromParticipantId: id, toParticipantId: creditorId, amountMinor: remainingMinor }]
			: [],
	);
	const debts = describeDebts(obligations, outstanding, names);
	return {
		// The deleted expense is not in the outstanding debts yet.
		credits: people.filter((row) => row.credit > 0).map((row) => [row.id, row.credit]),
		debts: debts.map((debt) => ({
			...debt,
			resultingMinor: debt.resultingMinor + debt.addedMinor,
		})),
		expenseTotalMinor: expense.amountMinor,
		inactiveParticipants: people.filter(({ id }) => inactiveIds.has(id)).map(person),
		payer: { ...person(payer), shareMinor: payer.shareMinor },
		// Current shares cover manual, partial and full payments even before tracking began.
		// Previously reversed amounts are no longer part of reimbursed_minor.
		payments: people.flatMap((row) =>
			row.creditorId && row.paidMinor
				? [{ from: person(row), amountMinor: row.paidMinor, fullyPaid: row.remainingMinor === 0 }]
				: [],
		),
		version: expense.version,
	};
}

function describeDebts(
	obligations: { amountMinor: number; fromParticipantId: string; toParticipantId: string }[],
	outstanding: Awaited<ReturnType<typeof readOutstandingDebts>>,
	names: ReadonlyMap<string, string>,
): RestorationDebt[] {
	const person = (id: string) => ({ id, name: names.get(id) ?? id });
	return obligations.map(({ amountMinor, fromParticipantId, toParticipantId }) => ({
		addedMinor: amountMinor,
		from: person(fromParticipantId),
		resultingMinor:
			outstanding.find(
				({ fromId, toId }) => fromId === fromParticipantId && toId === toParticipantId,
			)?.amountMinor ?? 0,
		to: person(toParticipantId),
	}));
}

export type RestoreExpenseOutcome =
	| ({ kind: "done" } & RestoreExpenseResponse)
	| {
			kind:
				| "forbidden"
				| "membership_conflict"
				| "not_found"
				| "storage_error"
				| "unsupported_currency"
				| "version_conflict";
	  };

/** Restores only the version and membership state reviewed in the browser. */
export async function restoreExpenseForActor(
	actor: HistoryActor,
	expenseId: string,
	input: z.infer<typeof RestoreExpenseInputSchema>,
	database = getDatabase(),
): Promise<RestoreExpenseOutcome> {
	const { householdId, userId } = actor;
	const restored = await restoreExpense(
		householdId,
		expenseId,
		userId,
		false,
		database,
		input.expectedVersion,
		input.expectedInactiveParticipantIds,
		input.expectedCredits,
	);
	if (restored.err)
		return { kind: isExpenseActorForbidden(restored.val.cause) ? "forbidden" : "storage_error" };
	if (!restored.val) return { kind: "not_found" };
	if (restored.val.status === "unsupported_currency") return { kind: "unsupported_currency" };
	const { balanceImpact, status } = restored.val;
	if (status === "version_conflict" || status === "membership_conflict") return { kind: status };
	if (status !== "restored") return { debts: [], kind: "done", status: "already_active" };
	const balances = await safeDbCall(async () =>
		describeDebts(
			balanceImpact.obligations,
			await readOutstandingDebts(database, householdId),
			(await readParticipantNames(database, householdId)).participants,
		),
	);
	// The restoration is already committed, so a failed read here must not look like a failure.
	return { debts: balances.ok ? balances.val : [], kind: "done", status: "restored" };
}

export interface DeletedExpensesView {
	deletedBy: ReadonlyMap<string, string>;
	expenses: ExpenseSummary[];
	page: number;
	total: number;
	totalPages: number;
}

export function listDeletedExpenses(
	actor: MemberActor,
	page: number,
	database = getDatabase(),
): Promise<Result<DeletedExpensesView, DbError>> {
	return safeDbCall(async () => {
		const result = await listExpenses(
			{ page, pageSize: DELETED_PAGE_SIZE, state: "deleted" },
			{ database, householdId: actor.householdId, latestDeletionFirst: true },
		);
		if (result.err) throw result.val.cause;
		const { expenses, total } = result.val;
		const { actors, participants } = await readParticipantNames(database, actor.householdId);
		return {
			deletedBy: await readDeletionActors(
				database,
				actor.householdId,
				expenses.map(({ id }) => id),
				actors,
			),
			expenses: expenses.map((expense) => ({
				...expense,
				payer: {
					...expense.payer,
					name: participants.get(expense.payer.id) ?? expense.payer.name,
				},
			})),
			page,
			total,
			totalPages: Math.max(1, Math.ceil(total / DELETED_PAGE_SIZE)),
		};
	});
}
