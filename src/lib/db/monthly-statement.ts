import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { availableCreditSql } from "./payment-credit";
import { actorParticipantIdSql } from "@/lib/db/membership-sql";
import { participantRoster } from "@/lib/db/participants";
import { CLP_CONFIRMATION_KEY, HAS_FOREIGN_ALLOCATION } from "@/lib/db/payment-currency";
import { safeDbCall } from "@/lib/db/safe-db-call";
import { originalAmount } from "@/lib/db/transfers";
import type { MemberActor } from "@/lib/types/actor";
import { ExpenseDateSchema } from "@/lib/types/expense";
import { santiagoDate } from "@/lib/util/calendar";
import {
	calculateMonthlyStatement,
	type ExpenseChange,
	StatementMonth,
	type StatementOffset,
	type StatementPayment,
	type StatementShare,
} from "@/lib/util/monthly-statement";

// Include both sides when the caller paid, but only their own share otherwise.
// The payer need not have consumed a share of their own purchase.
const SHARES = `SELECT e.id AS expenseId, e.expense_date AS expenseDate, e.name, e.currency,
	e.amount_minor AS totalMinor, e.paid_by_participant_id AS payerId,
	s.id AS shareId, s.participant_id AS participantId, s.share_amount_minor AS shareMinor,
	s.remaining_minor AS remainingMinor, s.paid_to_participant_id AS creditorId
	FROM expenses e JOIN expense_shares s ON s.expense_id = e.id
	WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND e.expense_date <= ?3 || '-31'
	  AND (?2 IN (s.participant_id, e.paid_by_participant_id)
	    OR (s.share_amount_minor > 0 AND ?2 = s.paid_to_participant_id))
	ORDER BY e.expense_date DESC, e.id, s.id`;

const PAYMENTS = `SELECT r.id, r.debtor_id AS debtorId, r.creditor_id AS creditorId,
	r.amount_minor AS amountMinor, r.paid_on AS paidOn, r.created_at AS recordedAt,
	r.source, r.evidence, r.voided_at AS voidedAt,
	${CLP_CONFIRMATION_KEY} AS idempotencyKey, ${HAS_FOREIGN_ALLOCATION} AS unsupportedCurrency,
	t.applied_minor AS appliedMinor, t.held_minor AS heldMinor, t.unapplied_minor AS unappliedMinor,
	t.settled_minor AS redirectedMinor,
	(SELECT s.id FROM settlement_redirects d JOIN settlements s ON s.id = d.settlement_id
	 WHERE d.reimbursement_id = r.id AND s.household_id = r.household_id
	   AND d.resolution = 'applied' AND s.applied_at IS NOT NULL AND s.reversed_at IS NULL) AS redirectId,
	${availableCreditSql} AS creditMinor
	FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
	WHERE r.household_id = ?1 AND ?2 IN (r.debtor_id, r.creditor_id)
	ORDER BY r.paid_on DESC, r.created_at DESC, r.id`;

const ALLOCATIONS = `SELECT a.id, a.reimbursement_id AS transferId, a.share_id AS shareId, e.currency,
	e.id AS expenseId, e.name AS expenseName, e.expense_date AS expenseDate, e.deleted_at AS deletedAt,
	a.amount_minor AS amountMinor, a.applied_at AS appliedAt, a.reversed_at AS releasedAt,
	a.release_reason AS releaseReason, d.decision
	FROM reimbursements r JOIN reimbursement_allocations a ON a.reimbursement_id = r.id
	LEFT JOIN payment_decisions d ON d.allocation_id=a.id
	JOIN expenses e ON e.id = a.expense_id AND e.household_id = r.household_id
	WHERE r.household_id = ?1 AND ?2 IN (r.debtor_id, r.creditor_id)
	ORDER BY a.id`;

// Date the member's debts using every purchase in the agreement. Only the endpoint
// query above reads the actual transfer, never the intermediate participants' lines.
// Keep the original snapshots after reversal, even if the shares are later replaced.
const OFFSETS = `SELECT s.id AS settlementId, s.applied_at AS appliedAt, s.reversed_at AS reversedAt,
	CASE WHEN d.payer_id = ?2 THEN 'payer' WHEN d.recipient_id = ?2 THEN 'recipient'
	     WHEN d.settlement_id IS NOT NULL THEN 'intermediary' END AS redirectRole,
	(SELECT max(expense_date) FROM settlement_lines WHERE settlement_id = s.id) AS latestExpenseDate,
	l.share_id AS shareId, l.expense_id AS expenseId, l.expense_name AS expenseName,
	l.debtor_id AS debtorId, l.creditor_id AS creditorId, l.amount_minor AS amountMinor
	FROM settlements s JOIN settlement_lines l ON l.settlement_id = s.id
	LEFT JOIN settlement_redirects d ON d.settlement_id = s.id
	WHERE s.household_id = ?1 AND s.kind = 'offset' AND s.applied_at IS NOT NULL
	  AND ?2 IN (l.debtor_id, l.creditor_id)
	ORDER BY coalesce(s.reversed_at, s.applied_at) DESC, s.id, l.step`;

// The first subsequent split change for this person tells us whether they were
// involved at the time. The expense header precedes the split in a correction,
// so include people added in that same edit too. Without another change the
// current share is also the historical one, even for pre-tracking purchases.
const CHANGES = `WITH events AS (
	SELECT h.id AS eventId, e.id AS expenseId, e.name, e.currency, h.action, h.occurred_at AS at,
		h.actor_user_id AS actor,
		-- A legacy mark could disappear on reopening or correction without a transfer.
		-- Subtract any allocations already reported by that same operation.
		CASE WHEN h.action IN ('participant_removed','share_updated')
			-- A settlement reversal reduces coverage without canceling a payment.
			AND (h.after_json ->> 'settlementId') IS NULL
			AND (h.before_json ->> 'reimbursedMinor') > coalesce(h.after_json ->> 'reimbursedMinor', 0)
		THEN max(0, (h.before_json ->> 'reimbursedMinor') - coalesce(h.after_json ->> 'reimbursedMinor', 0)
			- coalesce((
				SELECT sum(r.before_json ->> 'amountMinor') FROM expense_history r
				WHERE r.expense_id = h.expense_id AND r.action = 'reimbursement_reversed'
					AND r.occurred_at = h.occurred_at AND r.actor_user_id IS h.actor_user_id
					AND r.before_json ->> 'shareId' = h.before_json ->> 'shareId'
			), 0))
		ELSE 0 END AS revertedMinor,
		coalesce(h.before_json ->> 'shareAmountMinor', h.before_json ->> 'amountMinor') AS beforeMinor,
		coalesce(h.after_json ->> 'shareAmountMinor', h.after_json ->> 'amountMinor') AS afterMinor,
		h.before_json ->> 'expenseDate' AS beforeDate, h.after_json ->> 'expenseDate' AS afterDate,
		coalesce(h.before_json ->> 'participantId', h.after_json ->> 'participantId') AS participantId,
		h.before_json ->> 'paidByParticipantId' AS oldPayer,
		h.after_json ->> 'paidByParticipantId' AS newPayer,
		coalesce(h.before_json ->> 'paidToParticipantId', h.after_json ->> 'paidToParticipantId') AS creditor
	FROM expenses e JOIN expense_history h ON h.expense_id = e.id
	WHERE e.household_id = ?1 AND h.occurred_at >= ?3 || '-01'
	  AND h.occurred_at < date(?3 || '-01', '+1 month', '+1 day')
	  AND h.action IN ('expense_updated','deleted','restored','participant_added','participant_removed','share_updated')
	  AND (h.action <> 'participant_added' OR h.occurred_at <> e.created_at)
)
SELECT eventId, expenseId, name, currency, action, at, beforeMinor, afterMinor, beforeDate, afterDate,
	participantId, oldPayer, newPayer, revertedMinor, actor
FROM events
WHERE (action IN ('deleted','restored') OR beforeMinor IS NOT afterMinor OR beforeDate IS NOT afterDate
	OR oldPayer IS NOT newPayer OR revertedMinor > 0)
  AND (?2 IN (participantId, creditor, oldPayer, newPayer) OR
       (participantId IS NULL AND COALESCE((
           SELECT n.action = 'participant_removed' OR (
             events.action = 'expense_updated' AND n.occurred_at = events.at
             AND n.actor_user_id IS events.actor AND NOT EXISTS (
               SELECT 1 FROM expense_history h WHERE h.expense_id = events.expenseId
               AND h.id > events.eventId AND h.id < n.id
               AND h.action IN ('expense_updated', 'deleted', 'restored')
             )
           )
           FROM expense_history n
           WHERE n.expense_id = events.expenseId AND n.id > events.eventId
             AND n.action IN ('participant_removed','participant_added')
             AND COALESCE(n.before_json ->> 'participantId', n.after_json ->> 'participantId') = ?2
           ORDER BY n.id LIMIT 1
       ), EXISTS (
           SELECT 1 FROM expense_shares s WHERE s.expense_id = events.expenseId AND s.participant_id = ?2
       ))))
ORDER BY at DESC, eventId DESC`;

type HistoryRow = ExpenseChange & { actor: string | null };

// A split correction deletes and reinserts each changed share. In newest-first
// order its addition arrives first. Pair only the two sides visible to this member.
function personalChanges(rows: HistoryRow[]) {
	const added = new Map<string, ExpenseChange>();
	const changes: ExpenseChange[] = [];
	for (const { actor, ...change } of rows) {
		const key = JSON.stringify([change.expenseId, change.at, actor, change.participantId]);
		if (change.action === "participant_added") added.set(key, change);
		if (change.action === "participant_removed") {
			const replacement = added.get(key);
			if (replacement) {
				added.delete(key);
				replacement.action = "share_updated";
				replacement.beforeMinor = change.beforeMinor;
				replacement.revertedMinor = change.revertedMinor;
				continue;
			}
		}
		changes.push(change);
	}
	return changes.filter(
		(change) =>
			change.action !== "share_updated" ||
			change.beforeMinor !== change.afterMinor ||
			change.revertedMinor > 0,
	);
}

type AllocationRow = StatementPayment["allocations"][number] & { transferId: string };
type PaymentRow = Omit<
	StatementPayment,
	"allocations" | "unsupportedCurrency" | "originalAmountMinor"
> & {
	idempotencyKey: string | null;
	unsupportedCurrency: number;
};

export class UnsupportedStatementCurrency extends Error {}
export class InconsistentStatementCreditor extends Error {}

// An allocation or a historical entry can still reference a deleted purchase.
// Check each input from the same snapshot before combining it with peso balances.
function clpRows<T>(rows: unknown[]): T[] {
	return rows.map((entry) => {
		const { currency, ...row } = entry as Record<string, unknown>;
		if (currency !== "CLP") throw new UnsupportedStatementCurrency();
		return row as T;
	});
}

/** Departure reviews check the stay and month in the same batch as these figures.
 * Only a current admin may review a different member's departure. */
export function prepareMonthlyStatement(
	actor: MemberActor,
	month: string,
	db: D1Database,
	participantId: string,
) {
	StatementMonth.parse(month);
	const { householdId, userId } = actor;
	const queries = [
		db
			.prepare(
				`SELECT id, name, slug, sort_order AS sortOrder, user_id AS userId, active
				FROM participants WHERE household_id = ?1
				AND ?2 = (${actorParticipantIdSql(actor, "?1", "?3")})
				AND (?2 = ?4 ${actor.former ? "" : "OR EXISTS (SELECT 1 FROM participants me WHERE me.id = ?2 AND me.role = 'admin')"})
				ORDER BY sort_order, id`,
			)
			.bind(householdId, actor.participantId, userId, participantId),
		db.prepare(SHARES).bind(householdId, participantId, month),
		db.prepare(PAYMENTS).bind(householdId, participantId),
		db.prepare(ALLOCATIONS).bind(householdId, participantId),
		db.prepare(OFFSETS).bind(householdId, participantId),
		db.prepare(CHANGES).bind(householdId, participantId, month),
	];
	function assemble([
		members,
		shares,
		transfers,
		allocations,
		offsets,
		changes,
	]: D1Result<unknown>[]) {
		if (!members.results.length) return null;
		const roster = participantRoster(members);
		if (!roster.participants.has(participantId)) return null;
		const people = Array.from(roster.participants, ([id, name]) => ({
			id,
			name,
			active: !roster.inactiveIds.has(id),
		}));
		const byTransfer = Map.groupBy(
			clpRows<AllocationRow>(allocations.results),
			(a) => a.transferId,
		);
		const payments = (transfers.results as PaymentRow[]).map((row): StatementPayment => {
			const { idempotencyKey, unsupportedCurrency, ...payment } = row;
			if (unsupportedCurrency) throw new UnsupportedStatementCurrency();
			return {
				...payment,
				...originalAmount({ ...payment, idempotencyKey, unsupportedCurrency }),
				unsupportedCurrency: false,
				paidOn: row.paidOn && ExpenseDateSchema.safeParse(row.paidOn).success ? row.paidOn : null,
				allocations: byTransfer.get(row.id) ?? [],
			};
		});
		// The query includes an extra UTC day to cover month end in Santiago.
		// Check the currency only after excluding the neighboring month's events.
		const localChanges = (changes.results as ExpenseChange[]).filter((change) =>
			santiagoDate(change.at).startsWith(month),
		);
		return calculateMonthlyStatement({
			month,
			householdId,
			participantId,
			people,
			payments,
			offsets: offsets.results as StatementOffset[],
			shares: clpRows<StatementShare & { creditorId: string | null }>(shares.results).map(
				({ creditorId, ...share }) => {
					// Current writes keep these identities aligned. An older import may not.
					const expected = share.participantId === share.payerId ? null : share.payerId;
					if (share.shareMinor && creditorId !== expected)
						throw new InconsistentStatementCreditor();
					return share;
				},
			),
			changes: personalChanges(clpRows<HistoryRow>(localChanges)),
		});
	}
	return { queries, assemble };
}

/** Ordinary monthly reports require an active membership, even for the departure month. */
export function getMonthlyStatement(actor: MemberActor, month: string, db = getDatabase()) {
	return safeDbCall(async () => {
		if (actor.former) return null;
		const statement = prepareMonthlyStatement(actor, month, db, actor.participantId);
		return statement.assemble(await db.batch(statement.queries));
	});
}
