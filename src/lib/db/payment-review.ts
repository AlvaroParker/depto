import "server-only";

import type { ExpenseShare } from "@/lib/types/expense";
import { unappliedAmountSql } from "./transfer-warnings";

export const shareSettlementSql = `COALESCE((SELECT settled_minor FROM expense_share_settlements
	WHERE share_id=s.id),0)`;

/**
 * Allocations and proofs are retained, and an allocation can be released only once.
 * Their counts advance even when a correction restores the very same balance.
 * Reuse also depends on whether the money has since been applied to other
 * expenses. The review and ledger_share_marked_paid use the same view.
 * Before the ledger, a reopening or replaced proof could survive only in
 * expense history. That evidence requires a review, but adds no money.
 */
export function paymentStateSql(
	share: "s" | "expense_shares",
	viewer: "shared" | "owner" | "participant" = "shared",
) {
	// No other member gets the debtor's unused money in a shared list or detail.
	// The same amount is checked in the write, including a review that showed zero.
	const unapplied =
		viewer === "shared"
			? "NULL"
			: `CASE WHEN ${share}.status = 'pending'
		        ${viewer === "participant" ? `AND ${share}.participant_id = ?` : ""}
		        THEN ${unappliedAmountSql(
							`(SELECT household_id FROM expenses WHERE id = ${share}.expense_id)`,
							`${share}.participant_id`,
							`${share}.paid_to_participant_id`,
						)} END`;
	return `json_array(
		(SELECT COUNT(*) FROM reimbursement_allocations a WHERE a.share_id = ${share}.id),
		(SELECT COUNT(a.reversed_at) FROM reimbursement_allocations a WHERE a.share_id = ${share}.id),
		(SELECT COUNT(*) FROM reimbursement_proofs p
		 WHERE p.expense_id = ${share}.expense_id AND p.share_id = ${share}.id),
		CASE WHEN ${share}.status = 'paid' THEN 'release'
		     WHEN ${share}.status = 'pending' AND ${share}.remaining_minor > 0 AND
		       ${share}.remaining_minor = (SELECT amount_minor FROM expense_share_reusable_payment
		         WHERE share_id = ${share}.id) THEN 'reuse'
		     ELSE 'record' END,
		CASE WHEN ${share}.status <> 'paid' THEN ${share}.remaining_minor
		     WHEN ${share}.partial_paid_minor = ${share}.share_amount_minor THEN ${share}.share_amount_minor
		       - COALESCE((SELECT settled_minor FROM expense_share_settlements WHERE share_id=${share}.id),0)
		     ELSE ${share}.share_amount_minor - ${share}.partial_paid_minor END,
		EXISTS (
			SELECT 1 FROM expense_history h
			WHERE h.expense_id = ${share}.expense_id
			  AND (h.action IN ('proof_replaced', 'proof_removed')
			       OR (h.action = 'share_updated' AND json_extract(h.before_json, '$.status') = 'paid'
			           AND json_extract(h.after_json, '$.status') = 'pending'))
			  AND json_extract(h.before_json, '$.shareId') = ${share}.id
		),
		EXISTS (
			SELECT 1 FROM expense_history h
			WHERE h.expense_id = ${share}.expense_id AND h.action = 'share_updated'
			  AND json_extract(h.before_json, '$.shareId') = ${share}.id
			  AND json_extract(h.before_json, '$.shareAmountMinor') > 0
			  AND json_extract(h.before_json, '$.shareAmountMinor') <> json_extract(h.after_json, '$.shareAmountMinor')
		),
		${unapplied},
		(SELECT COUNT(*) + COUNT(t.reversed_at) FROM settlement_lines l JOIN settlements t ON t.id = l.settlement_id
		  WHERE l.share_id = ${share}.id AND t.applied_at IS NOT NULL)
	)`;
}

export function paymentEffect(row: {
	payment_state: string;
	share_amount_minor: number;
	settled_minor: number;
	status: ExpenseShare["status"];
}): ExpenseShare["paymentEffect"] {
	if (row.status === "settled" || !row.share_amount_minor) return undefined;
	if (row.settled_minor === row.share_amount_minor) return undefined;
	const [
		allocations,
		releases,
		proofs,
		kind,
		amountMinor,
		corrected,
		amountEdited,
		unapplied,
		adjustments,
	]: [
		number,
		number,
		number,
		NonNullable<ExpenseShare["paymentEffect"]>["kind"],
		number,
		number,
		number,
		number | null,
		number,
	] = JSON.parse(row.payment_state);
	const recording = kind === "record";
	return {
		kind,
		amountMinor,
		revision: allocations + releases + proofs + adjustments,
		requiresReview:
			adjustments > 0 ||
			releases > 0 ||
			proofs > 0 ||
			corrected === 1 ||
			(recording && !!unapplied),
		...(recording && (amountEdited || amountMinor !== row.share_amount_minor)
			? { requiresAmount: true }
			: {}),
		...(recording && unapplied !== null ? { unappliedMinor: unapplied } : {}),
	};
}
