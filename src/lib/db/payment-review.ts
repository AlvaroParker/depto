import "server-only";

import type { ExpenseShare } from "@/lib/types/expense";

/**
 * Allocations and proofs are retained, and an allocation can be released only once.
 * Their counts advance even when a correction restores the very same balance.
 * Reuse also depends on whether the money has since been applied to other
 * expenses. The review and ledger_share_marked_paid use the same view.
 * Before the ledger, a reopening or replaced proof could survive only in
 * expense history. That evidence requires a review, but adds no money.
 */
export function paymentStateSql(share: "s" | "expense_shares") {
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
		     ELSE ${share}.share_amount_minor - ${share}.partial_paid_minor END,
		EXISTS (
			SELECT 1 FROM expense_history h
			WHERE h.expense_id = ${share}.expense_id
			  AND (h.action IN ('proof_replaced', 'proof_removed')
			       OR (h.action = 'share_updated' AND json_extract(h.before_json, '$.status') = 'paid'
			           AND json_extract(h.after_json, '$.status') = 'pending'))
			  AND json_extract(h.before_json, '$.shareId') = ${share}.id
		)
	)`;
}

export function paymentEffect(row: {
	payment_state: string;
	share_amount_minor: number;
	status: ExpenseShare["status"];
}): ExpenseShare["paymentEffect"] {
	if (row.status === "settled" || !row.share_amount_minor) return undefined;
	const [allocations, releases, proofs, kind, amountMinor, corrected]: [
		number,
		number,
		number,
		NonNullable<ExpenseShare["paymentEffect"]>["kind"],
		number,
		number,
	] = JSON.parse(row.payment_state);
	return {
		kind,
		amountMinor,
		revision: allocations + releases + proofs,
		requiresReview: releases > 0 || proofs > 1 || corrected === 1,
	};
}
