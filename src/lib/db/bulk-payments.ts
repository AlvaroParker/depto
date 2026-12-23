import "server-only";

import { expenseActorBatch } from "./expense-history";
import { HAS_FOREIGN_ALLOCATION, HAS_FOREIGN_DEBT } from "./payment-currency";
import { unappliedMoneySql } from "./transfer-warnings";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { activeParticipantIdSql, actorParticipantIdSql } from "@/lib/db/membership-sql";
import { readParticipantNames } from "@/lib/db/participants";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type {
	BulkPaymentObligation,
	BulkPaymentPreview,
	BulkPaymentResponse,
} from "@/lib/types/bulk-payment";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type { UnappliedMoney } from "@/lib/types/transfer";
import {
	createBulkPaymentConfirmation,
	parseBulkPaymentConfirmation,
} from "@/lib/util/bulk-payments";

interface ParticipantRow {
	id: string;
	name: string;
	slug: string;
	sort_order: number;
}

interface RecordedPaymentRow extends ParticipantRow {
	amount_minor: number;
	applied_minor: number;
	evidence: BulkPaymentResponse["evidence"];
	held_minor: number;
	paid_at: string;
	proof_attached: number;
	unapplied_minor: number;
	unsupported_currency: number;
	voided_at: string | null;
}

async function creditor(database: D1Database, householdId: string, row: ParticipantRow) {
	const { participants } = await readParticipantNames(database, householdId);
	return {
		id: row.id,
		name: participants.get(row.id) ?? row.name,
		slug: row.slug,
		sortOrder: row.sort_order,
	};
}

// Individual proofs can be replaced later. Remember whether the original confirmation included one.
function paymentIdWithProof(confirmationToken: string) {
	return `${confirmationToken}.proof`;
}

/** A preview with something to pay. Its confirmation identifies the exact reviewed set. */
export type PayableBulkPaymentPreview = BulkPaymentPreview & { confirmationToken: string };

/** The shares one person owes another. Expects ?1 household, ?2 debtor, and ?3 creditor. */
const PENDING_OBLIGATIONS = `FROM expense_shares s
	JOIN expenses e ON e.id = s.expense_id
	WHERE e.household_id = ?1 AND e.deleted_at IS NULL
	  AND s.participant_id = ?2 AND s.paid_to_participant_id = ?3
	  AND s.status = 'pending' AND s.remaining_minor > 0`;

export async function previewBulkPayment(
	householdId: string,
	participantId: string,
	paidToParticipantId: string,
	database: D1Database = getDatabase(),
	actor?: MemberActor,
): Promise<Result<BulkPaymentPreview | { kind: "unsupported_currency" } | null, DbError>> {
	return safeDbCall(async () => {
		const membership = actor ? actorParticipantIdSql(actor, "?1", "?4") : null;
		const identity = actor ? [actor.userId] : [];
		const [targets, pending] = await database.batch([
			database
				.prepare(
					`SELECT id, name, slug, sort_order,
					        CASE WHEN ${HAS_FOREIGN_DEBT} THEN NULL ELSE
					          (SELECT COALESCE(SUM(s.remaining_minor), 0) ${PENDING_OBLIGATIONS})
					        END AS due_to_me,
					        ${unappliedMoneySql("?1", "?3", "?2")} AS unapplied
					 FROM participants WHERE id = ?2 AND household_id = ?1
					   ${membership ? `AND ?3 IN (${membership})` : ""}`,
				)
				// The opposite direction is informational only. It never reduces the payment.
				.bind(householdId, paidToParticipantId, participantId, ...identity),
			database
				.prepare(
					`SELECT s.id AS shareId, e.id AS expenseId, e.version AS expenseVersion, e.name,
					        e.expense_date AS expenseDate, s.remaining_minor AS remainingMinor
					 ${PENDING_OBLIGATIONS}
					   ${membership ? `AND ?2 IN (${membership})` : ""}
					 ORDER BY e.expense_date DESC, e.created_at DESC, e.id DESC`,
				)
				.bind(householdId, participantId, paidToParticipantId, ...identity),
		]);
		const target = targets.results[0] as unknown as
			(ParticipantRow & { due_to_me: number | null; unapplied: string | null }) | undefined;
		if (!target) return null;
		if (target.due_to_me === null) return { kind: "unsupported_currency" } as const;
		if (!Number.isSafeInteger(target.due_to_me)) throw new Error("Unsafe reciprocal balance.");
		const obligations = pending.results as unknown as BulkPaymentObligation[];
		const unapplied = target.unapplied ? (JSON.parse(target.unapplied) as UnappliedMoney) : null;
		return {
			amountDueToMeMinor: target.due_to_me,
			confirmationToken: obligations.length
				? await createBulkPaymentConfirmation({
						creditorId: paidToParticipantId,
						debtorId: participantId,
						householdId,
						obligations,
						unapplied,
					})
				: null,
			expenseCount: obligations.length,
			obligations,
			paidToParticipant: await creditor(database, householdId, target),
			totalAmountMinor: obligations.reduce((sum, { remainingMinor }) => sum + remainingMinor, 0),
			unapplied,
		};
	});
}

/**
 * Finds the payment this confirmation already recorded for this actor, even if all of it was
 * reopened, recalculated, or voided since. A late retry must never look like a new payment.
 *
 * The confirmation remembers what was paid, but the transfer of an older payment holds only what
 * was still paid when the ledger was built. Both are returned, and the gap is never explained away.
 */
export async function findRecordedBulkPayment(
	actor: MemberActor,
	paidToParticipantId: string,
	confirmationToken: string,
	database: D1Database = getDatabase(),
): Promise<Result<BulkPaymentResponse | null, DbError>> {
	return safeDbCall(async () => {
		const confirmed = parseBulkPaymentConfirmation(confirmationToken);
		if (!confirmed) return null;
		const row = await database
			.prepare(
				// Triggers record each bulk payment as one transfer under its confirmation. The space
				// keeps that key apart from the keys clients send.
				`SELECT p.id, p.name, p.slug, p.sort_order, r.created_at AS paid_at,
				        r.idempotency_key = ' bulk:' || ?6 AS proof_attached,
				        r.amount_minor, r.evidence, r.voided_at,
				        t.applied_minor, t.held_minor, t.unapplied_minor,
				        r.original_currency_uncertain OR ${HAS_FOREIGN_ALLOCATION} AS unsupported_currency
				 FROM reimbursements r
				 JOIN reimbursement_totals t ON t.reimbursement_id = r.id
				 JOIN participants p ON p.id = r.creditor_id
				 WHERE r.user_id = ?5 AND r.idempotency_key IN (' bulk:' || ?1, ' bulk:' || ?6)
				   AND r.debtor_id = ?2 AND r.creditor_id = ?3 AND r.household_id = ?4
				   AND r.debtor_id = (${activeParticipantIdSql("?4", "?5")})`,
			)
			.bind(
				confirmationToken,
				actor.participantId,
				paidToParticipantId,
				actor.householdId,
				actor.userId,
				paymentIdWithProof(confirmationToken),
			)
			.first<RecordedPaymentRow>();
		if (!row) return null;
		return {
			amountPaidMinor: confirmed.amountMinor,
			appliedMinor: row.applied_minor,
			evidence: row.evidence,
			heldMinor: row.held_minor,
			paidAt: row.paid_at,
			paidExpenseCount: confirmed.expenseCount,
			paidToParticipant: await creditor(database, actor.householdId, row),
			proofAttached: Boolean(row.proof_attached),
			recordedMinor: row.amount_minor,
			replayed: true,
			unappliedMinor: row.unapplied_minor,
			...(row.unsupported_currency ? { unsupportedCurrency: true } : {}),
			voidedAt: row.voided_at,
		};
	});
}

/**
 * Pays the reviewed obligations only if they are still exactly what the actor owes, and the money
 * already sent that pays nothing is still what they were warned about. The checks and the writes
 * share one D1 transaction. Returns null, with nothing written, when anything changed.
 */
export async function payReviewedObligations(
	actor: MemberActor,
	reviewed: PayableBulkPaymentPreview,
	proof: PaymentProofStorageMetadata | null,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<BulkPaymentResponse | null, DbError>> {
	return safeDbCall(async () => {
		const paidAt = now.toISOString();
		const paymentId = proof
			? paymentIdWithProof(reviewed.confirmationToken)
			: reviewed.confirmationToken;
		const statements = [
			// Shares have update triggers, so SQLite finishes choosing rows before it changes any.
			// The version bumps made while paying therefore cannot disturb the comparison.
			database
				.prepare(
					`WITH reviewed (share_id, expense_id, version, remaining_minor) AS (
					   SELECT json_extract(value, '$.shareId'), json_extract(value, '$.expenseId'),
					          json_extract(value, '$.expenseVersion'), json_extract(value, '$.remainingMinor')
					   FROM json_each(?4)
					 ), live (share_id, expense_id, version, remaining_minor) AS (
					   SELECT s.id, s.expense_id, e.version, s.remaining_minor ${PENDING_OBLIGATIONS}
					 )
					 UPDATE expense_shares
					 SET status = 'paid', paid_at = ?5, marked_by_user_id = ?6, updated_at = ?5,
					     bulk_paid_minor = remaining_minor, bulk_payment_id = ?7
					 WHERE id IN (SELECT share_id FROM reviewed)
					   AND NOT ${HAS_FOREIGN_DEBT}
					   AND (SELECT COUNT(*) FROM live) = (SELECT COUNT(*) FROM reviewed)
					   AND NOT EXISTS (SELECT * FROM live EXCEPT SELECT * FROM reviewed)
					   AND ${unappliedMoneySql("?1", "?2", "?3")} IS ?8
					 RETURNING id`,
				)
				.bind(
					actor.householdId,
					actor.participantId,
					reviewed.paidToParticipant.id,
					JSON.stringify(reviewed.obligations),
					paidAt,
					actor.userId,
					paymentId,
					reviewed.unapplied && JSON.stringify(reviewed.unapplied),
				),
		];
		if (proof) {
			statements.push(
				// A repeated confirmation pays nothing above, so changes() also keeps it from
				// attaching its own upload to the payment that won.
				database
					.prepare(
						`INSERT INTO expense_share_payment_proofs
						 (share_id, object_key, filename, content_type, size_bytes,
						  uploaded_by_user_id, uploaded_at)
						 SELECT s.id, ?, ?, ?, ?, ?, ?
						 FROM expense_shares s
						 WHERE changes() > 0 AND s.bulk_payment_id = ? AND s.status = 'paid'`,
					)
					.bind(
						proof.objectKey,
						proof.filename,
						proof.contentType,
						proof.sizeBytes,
						actor.userId,
						paidAt,
						paymentId,
					),
			);
		}
		const [paid] = await expenseActorBatch(
			database,
			actor.householdId,
			actor.userId,
			paidAt,
			statements,
		);
		if (paid.results.length === 0) return null;
		return {
			amountPaidMinor: reviewed.totalAmountMinor,
			appliedMinor: reviewed.totalAmountMinor,
			evidence: "recorded",
			heldMinor: 0,
			paidAt,
			paidExpenseCount: reviewed.expenseCount,
			paidToParticipant: reviewed.paidToParticipant,
			proofAttached: Boolean(proof),
			recordedMinor: reviewed.totalAmountMinor,
			replayed: false,
			unappliedMinor: 0,
			voidedAt: null,
		};
	});
}
