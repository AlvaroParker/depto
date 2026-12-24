import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { safeDbCall } from "@/lib/db/safe-db-call";

// For a departure charge c. Check the same condition when displaying a proposal and
// when signing it. Former members only learn that the amounts no longer match.
export const billTermsChanged = `EXISTS (
	SELECT 1 FROM household_bills b WHERE b.charge_id = c.id AND b.expense_id IS NULL
	AND (c.kind <> 'bill' OR (c.total_minor IS NOT NULL AND b.actual_minor IS NOT c.total_minor))
)`;

/**
 * Keeps a monthly bill pointing at the expense it leads to. Each statement joins the transaction of
 * the service that owns the expense, so a bill never misses its expense nor waits for a second one.
 * They change nothing when no bill is waiting.
 *
 * They also replace the revision: whoever was looking at the bill has to review it again.
 */

/** The bill that waits for a draft, for whoever can already see the draft. */
export function findDraftBill(
	householdId: string,
	draftId: string,
	database: D1Database = getDatabase(),
) {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT period AS month, snapshot ->> 'label' AS label, actual_minor AS amountMinor
				 FROM household_bills WHERE household_id = ? AND draft_id = ? AND expense_id IS NULL`,
			)
			.bind(householdId, draftId)
			.first<DraftBill>(),
	);
}

export interface DraftBill {
	amountMinor: number | null;
	label: string;
	month: string;
}

interface Author {
	at: string;
	userId: string;
}

// ?1 expense, ?2 time, ?3 account. The expense and its shares must already be written.
const SET_EXPENSE = `UPDATE household_bills SET expense_id = ?1,
	expense_version = (SELECT e.version FROM expenses e WHERE e.id = ?1),
	expense_event_id = (SELECT COALESCE(MAX(h.id), 0) FROM expense_history h WHERE h.expense_id = ?1),
	revision = lower(hex(randomblob(16))), updated_at = ?2, updated_by = ?3`;

/** The draft someone started from the bill is now this expense. */
export function linkPublishedDraft(
	database: D1Database,
	draftId: string,
	expenseId: string,
	{ at, userId }: Author,
): D1PreparedStatement {
	return database
		.prepare(`${SET_EXPENSE} WHERE draft_id = ?4 AND expense_id IS NULL`)
		.bind(expenseId, at, userId, draftId);
}

/** Everyone accepted the proposal that the bill was waiting for, and it became this expense. */
export function linkAppliedCharge(
	database: D1Database,
	chargeId: string,
	expenseId: string,
	{ at, userId }: Author,
): D1PreparedStatement {
	return database
		.prepare(
			`${SET_EXPENSE} WHERE charge_id = ?4 AND expense_id IS NULL
			   AND EXISTS (SELECT 1 FROM departure_charges c WHERE c.id = ?4 AND c.expense_id = ?1)`,
		)
		.bind(expenseId, at, userId, chargeId);
}

/** Correcting a proposal replaces it with another one, and the bill follows the new one. */
export function followReplacedCharge(
	database: D1Database,
	replacedId: string,
	chargeId: string,
	{ at, userId }: Author,
): D1PreparedStatement {
	return database
		.prepare(
			`UPDATE household_bills SET charge_id = ?1, revision = lower(hex(randomblob(16))),
			   updated_at = ?2, updated_by = ?3
			 WHERE charge_id = ?4 AND expense_id IS NULL`,
		)
		.bind(chargeId, at, userId, replacedId);
}
