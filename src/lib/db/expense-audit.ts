import "server-only";

import type { ExpenseKindIconKey } from "@/lib/const/expense-kinds";
import type { Participant } from "@/lib/types/participant";
import type { HistoryNames } from "@/lib/util/expense-history";
import { participantNames } from "@/lib/util/participant-names";

/** An expense that may be deleted, with only what its history and restoration need. */
export interface AuditedExpense {
	amountMinor: number;
	currency: string;
	deletedAt: string | null;
	expenseDate: string;
	id: string;
	kindIconKey: ExpenseKindIconKey;
	kindName: string;
	name: string;
	payerId: string;
	version: number;
}

export function readAuditedExpense(database: D1Database, householdId: string, id: string) {
	return database
		.prepare(
			`SELECT e.id, e.name, e.amount_minor AS amountMinor, e.currency, e.expense_date AS expenseDate,
			        e.deleted_at AS deletedAt, e.version, e.paid_by_participant_id AS payerId, k.name AS kindName,
			        k.icon_key AS kindIconKey
			 FROM expenses e
			 JOIN expense_kinds k ON k.id = e.kind_id
			 WHERE e.household_id = ? AND e.id = ?`,
		)
		.bind(householdId, id)
		.first<AuditedExpense>();
}

/** Labels and departures from one read of the roster, so they always describe the same people. */
export interface ParticipantRoster {
	actors: ReadonlyMap<string, string>;
	inactiveIds: ReadonlySet<string>;
	participants: ReadonlyMap<string, string>;
}

/** Everyone who ever took part in the household, so old values keep their names. */
export async function readParticipantNames(
	database: D1Database,
	householdId: string,
): Promise<ParticipantRoster> {
	const rows = await database
		.prepare(
			`SELECT id, name, slug, sort_order AS sortOrder, user_id AS userId, active
			 FROM participants WHERE household_id = ?`,
		)
		.bind(householdId)
		.all<Participant & { userId: string | null; active: number }>();
	const participants = participantNames(
		rows.results.map((person) => ({ ...person, active: person.active === 1 })),
	);
	const actors = new Map<string, string>();
	for (const { id, userId } of rows.results) {
		if (userId) actors.set(userId, participants.get(id)!);
	}
	const inactiveIds = new Set(rows.results.filter(({ active }) => !active).map(({ id }) => id));
	return { actors, inactiveIds, participants };
}

export async function readHistoryNames(
	database: D1Database,
	householdId: string,
	expenseId: string,
): Promise<HistoryNames & ParticipantRoster> {
	const [people, kinds, shares, transfers] = await Promise.all([
		readParticipantNames(database, householdId),
		database
			.prepare("SELECT id, name FROM expense_kinds WHERE household_id = ?")
			.bind(householdId)
			.all<{ id: string; name: string }>(),
		// Corrections replace shares, so earlier share IDs survive only in the audit trail.
		database
			.prepare(
				`SELECT id AS shareId, participant_id AS participantId FROM expense_shares WHERE expense_id = ?1
				 UNION
				 SELECT json_extract(before_json, '$.shareId'), json_extract(before_json, '$.participantId')
				 FROM expense_history WHERE expense_id = ?1 AND action = 'participant_removed'`,
			)
			.bind(expenseId)
			.all<{ participantId: string; shareId: string }>(),
		database
			.prepare(
				`SELECT r.id, r.debtor_id AS debtorId, r.creditor_id AS creditorId
				 FROM reimbursement_allocations a JOIN reimbursements r ON r.id = a.reimbursement_id
				 WHERE a.expense_id = ?`,
			)
			.bind(expenseId)
			.all<{ creditorId: string; debtorId: string; id: string }>(),
	]);
	return {
		kinds: new Map(kinds.results.map(({ id, name }) => [id, name])),
		...people,
		shares: new Map(shares.results.map((share) => [share.shareId, share.participantId])),
		transfers: new Map(transfers.results.map((transfer) => [transfer.id, transfer])),
	};
}

/** Who made each expense's latest deletion. Deletions from before tracking have no entry. */
export async function readDeletionActors(
	database: D1Database,
	householdId: string,
	expenseIds: string[],
	actors: ReadonlyMap<string, string>,
) {
	if (expenseIds.length === 0) return new Map<string, string>();
	const rows = await database
		.prepare(
			`SELECT h.expense_id AS expenseId, h.actor_user_id AS userId, MAX(h.id)
			 FROM expense_history h
			 JOIN expenses e ON e.id = h.expense_id AND e.household_id = ?1
			 WHERE h.action = 'deleted' AND h.expense_id IN (${expenseIds.map(() => "?").join(",")})
			 GROUP BY h.expense_id`,
		)
		.bind(householdId, ...expenseIds)
		.all<{ expenseId: string; userId: string | null }>();
	const deletedBy = new Map<string, string>();
	for (const { expenseId, userId } of rows.results) {
		const name = userId && actors.get(userId);
		if (name) deletedBy.set(expenseId, name);
	}
	return deletedBy;
}

/** Only active CLP obligations contribute to the peso figures in a restoration review. */
export async function readOutstandingDebts(database: D1Database, householdId: string) {
	const rows = await database
		.prepare(
			`SELECT s.participant_id AS fromId, s.paid_to_participant_id AS toId,
			        SUM(s.remaining_minor) AS amountMinor
			 FROM expense_shares s
			 JOIN expenses e ON e.id = s.expense_id
			 WHERE e.household_id = ? AND e.currency = 'CLP' AND e.deleted_at IS NULL AND s.remaining_minor > 0
			 GROUP BY s.participant_id, s.paid_to_participant_id`,
		)
		.bind(householdId)
		.all<{ amountMinor: number; fromId: string; toId: string }>();
	return rows.results;
}
