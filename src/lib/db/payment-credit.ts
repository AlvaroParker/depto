import "server-only";
import { HAS_FOREIGN_ALLOCATION, hasForeignDebtSql } from "./payment-currency";
import { createId } from "@/lib/util/ids";

// Only an unused part of a real payment can be spent. A historical reversal
// without a reason can be a duplicate of a later payment.
const reliableCredit = `NOT r.original_currency_uncertain AND NOT ${HAS_FOREIGN_ALLOCATION}`;

// Reopening a paid share means the user may mark that same share paid again.
// Only explicit credits and surplus from edits may pay a different purchase.
// Cap by the ledger's remaining amount, including any older manual corrections.
export const availableCreditSql = `CASE WHEN t.unapplied_minor>0 AND ${reliableCredit}
  THEN MIN(t.unapplied_minor, MAX(0,(SELECT COALESCE(SUM(
    CASE WHEN decision='credit' OR x.release_reason='expense_edited' THEN x.amount_minor ELSE 0 END
    - CASE WHEN x.operation_token LIKE 'credit:%' THEN x.amount_minor ELSE 0 END
  ),0) FROM reimbursement_allocations x LEFT JOIN payment_decisions pd ON pd.allocation_id=x.id
  WHERE x.reimbursement_id=r.id))) ELSE 0 END`;

// A restore can reclaim only what this deletion left available. Never take
// money back from another expense, even when the original payment paid both.
export function restorationCredits(id: string, deletedAt: string) {
	return `SELECT a.share_id, a.reimbursement_id,
    MIN(SUM(a.amount_minor), ${availableCreditSql}) AS available
  FROM payment_decisions d JOIN reimbursement_allocations a ON a.id=d.allocation_id
  JOIN reimbursements r ON r.id=a.reimbursement_id
  JOIN reimbursement_totals t ON t.reimbursement_id=r.id
  WHERE a.expense_id=${id} AND d.decision='credit' AND d.decided_at=${deletedAt}
    AND t.unapplied_minor>0 AND ${reliableCredit}
    AND NOT ${hasForeignDebtSql("r.household_id", "r.debtor_id", "r.creditor_id")}
  GROUP BY a.share_id, a.reimbursement_id`;
}

/** Only the increase is new debt. Older unpaid amounts stay as they were. */
export async function previewIncreaseCredits(
	db: D1Database,
	householdId: string,
	payer: string,
	increases: Map<string, number>,
) {
	if (!increases.size) return new Map<string, number>();
	const rows = await db
		.prepare(
			`SELECT r.debtor_id AS debtor, MIN(i.value,SUM(${availableCreditSql})) AS amount
	  FROM json_each(?3) i JOIN reimbursements r ON r.debtor_id=i.key
	  JOIN reimbursement_totals t ON t.reimbursement_id=r.id
	  WHERE r.household_id=?1 AND r.creditor_id=?2 AND t.unapplied_minor>0
	    AND NOT ${hasForeignDebtSql("r.household_id", "r.debtor_id", "r.creditor_id")}
	  GROUP BY r.debtor_id HAVING amount>0 ORDER BY r.debtor_id`,
		)
		.bind(householdId, payer, JSON.stringify(Object.fromEntries(increases)))
		.all<{ debtor: string; amount: number }>();
	return new Map(rows.results.map((row) => [row.debtor, row.amount]));
}

type Target =
	| { kind: "create" }
	| { kind: "increase"; increases: Map<string, number> }
	| { kind: "open"; shareId: string; increase: number }
	| { kind: "edit"; replacedIds: string[] }
	| { kind: "restore"; deletedAt: string };

// The first four bindings are common to all writes. ?5 selects the eligible
// payments and ?6 limits the new debt each person can pay.
function creditSources(target: Target) {
	if (target.kind === "restore")
		return { sources: restorationCredits("?1", "?5"), scope: target.deletedAt };
	if (target.kind === "edit")
		return {
			scope: JSON.stringify(target.replacedIds),
			sources: `SELECT s.id AS share_id, a.reimbursement_id, MIN(SUM(a.amount_minor),t.unapplied_minor) AS available
				FROM reimbursement_allocations a JOIN reimbursements r ON r.id=a.reimbursement_id
				JOIN reimbursement_totals t ON t.reimbursement_id=r.id
				JOIN expense_shares s ON s.expense_id=a.expense_id AND s.participant_id=r.debtor_id
				WHERE a.expense_id=?1 AND a.share_id IN (SELECT value FROM json_each(?5))
				AND a.reversed_at=?2 AND a.release_reason='expense_edited'
				GROUP BY s.id,a.reimbursement_id`,
		};
	return {
		scope: target.kind === "open" ? target.shareId : null,
		sources: `SELECT s.id AS share_id, r.id AS reimbursement_id, ${availableCreditSql} AS available
			FROM expense_shares s JOIN reimbursements r ON r.debtor_id=s.participant_id AND r.creditor_id=s.paid_to_participant_id
			JOIN reimbursement_totals t ON t.reimbursement_id=r.id
			WHERE s.expense_id=?1 AND (?5 IS NULL OR s.id=?5) AND t.unapplied_minor>0`,
	};
}

/** Run in the expense transaction. The ledger must cover the share before
 * marking it paid, or the compatibility trigger would record a new payment.
 * A single purchase has at most one share per debtor. */
export function applyPaymentCredit(
	db: D1Database,
	expenseId: string,
	at: string,
	actor: string,
	target: Target,
) {
	const token = "credit:" + createId();
	const { sources, scope } = creditSources(target);
	const limit =
		target.kind === "increase"
			? "COALESCE((SELECT value FROM json_each(?6) WHERE key=s.participant_id),0)"
			: "COALESCE(?6,s.remaining_minor)";
	const cap =
		target.kind === "increase"
			? JSON.stringify(Object.fromEntries(target.increases))
			: target.kind === "open"
				? target.increase
				: null;
	return [
		db
			.prepare(
				`WITH sources AS (${sources}), ordered AS (
			SELECT s.id AS share, r.id AS payment, available, s.remaining_minor AS owed, ${limit} AS capacity,
				SUM(available) OVER (PARTITION BY s.id ORDER BY r.created_at,r.id) - available AS prior
			FROM sources c JOIN expense_shares s ON s.id=c.share_id
			JOIN expenses e ON e.id=s.expense_id
			JOIN reimbursements r ON r.id=c.reimbursement_id AND r.household_id=e.household_id
				AND r.debtor_id=s.participant_id AND r.creditor_id=s.paid_to_participant_id
			WHERE e.id=?1 AND e.currency='CLP' AND e.deleted_at IS NULL AND s.status='pending'
			  AND s.remaining_minor>0 AND available>0 AND r.voided_at IS NULL
			  ${target.kind === "edit" ? "" : `AND NOT ${hasForeignDebtSql("r.household_id", "r.debtor_id", "r.creditor_id")}`}
			  ${target.kind === "restore" || target.kind === "open" ? "AND changes() = 1" : ""}
		), amounts AS (
			SELECT *, MIN(available, MIN(owed,capacity)-prior) AS used FROM ordered
		)
		INSERT INTO reimbursement_allocations
		  (reimbursement_id,expense_id,share_id,amount_minor,remaining_minor,applied_at,applied_by_user_id,operation_token)
		SELECT payment,?1,share,used,owed-prior-used,?2,?3,?4 FROM amounts WHERE used>0 ORDER BY share,prior`,
			)
			.bind(expenseId, at, actor, token, scope, cap),
		db
			.prepare(
				`UPDATE expense_shares AS s
			SET partial_paid_minor=s.partial_paid_minor+used,
			    status=CASE WHEN used=s.remaining_minor THEN 'paid' ELSE 'pending' END,
			    paid_at=CASE WHEN used=s.remaining_minor THEN ?2 END,
			    marked_by_user_id=CASE WHEN used=s.remaining_minor THEN ?3 END, updated_at=?2
			FROM (SELECT share_id,SUM(amount_minor) AS used FROM reimbursement_allocations
			      WHERE expense_id=?1 AND operation_token=?4 GROUP BY share_id)
			WHERE s.id=share_id`,
			)
			.bind(expenseId, at, actor, token),
	];
}
