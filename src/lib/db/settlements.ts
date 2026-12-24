import "server-only";

import type { MemberActor } from "@/lib/types/actor";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql, activeMembershipSql, formerMembershipSql } from "./membership-sql";
import { participantNamesStatement, participantRoster } from "./participants";
import { safeDbCall } from "./safe-db-call";
import { sha256Base64Url } from "@/lib/oauth/crypto";

export interface Agreement {
	id: string;
	payerId: string | null;
	recipientId: string | null;
	approvedAt: string | null;
	paymentDecision: "applied" | "unapplied" | "not_sent" | "recorded" | null;
	/** Only the actual sender and recipient see the linked payment. */
	paymentId: string | null;
	requestHash: string;
	kind: "offset" | "reversal";
	reversesId: string | null;
	reversalId: string | null;
	proposedBy: string;
	proposedAt: string;
	appliedAt: string | null;
	reversedAt: string | null;
	closedBy: string | null;
	closedAt: string | null;
	closeReason: "withdrawn" | "declined" | "outdated" | null;
	amountMinor: number;
	agreedAt: string | null;
	blocker: string | null;
}

export interface AgreementLine {
	shareId: string;
	reserved: number;
	expenseId: string;
	expenseName: string;
	expenseDate: string;
	debtorId: string;
	creditorId: string;
	owedMinor: number;
	amountMinor: number;
	deletedAt: string | null;
}

export interface AgreementParticipant {
	participantId: string;
	agreedAt: string | null;
	joinedAt: string | null;
	active: number;
	canReverse: number;
}

// A payment changes the whole expense version. Reserve it only while a proposal
// can still change it. Reversals use the lines of the original agreement.
export const openAgreementExpenses = `SELECT a.household_id AS householdId, l.expense_id AS expenseId
	FROM settlements a JOIN settlement_lines l ON l.settlement_id=COALESCE(a.reverses_id,a.id)
	WHERE a.applied_at IS NULL AND a.closed_at IS NULL
	AND NOT EXISTS (SELECT 1 FROM settlement_blockers b WHERE b.settlement_id=a.id)`;

// The agreement page is for signatories only. Admins can also export the full household history.
const visible = `FROM settlements a
	JOIN settlement_participants me ON me.settlement_id=a.id
	LEFT JOIN redirect_status d ON d.settlement_id=COALESCE(a.reverses_id,a.id)
	WHERE a.household_id=?1 AND me.participant_id=?2
	  AND me.participant_id=(${activeParticipantIdSql("?1", "?3")})`;

const agreements = `SELECT a.id, a.kind,a.request_hash AS requestHash, a.reverses_id AS reversesId, a.proposed_by AS proposedBy,
	d.payer_id AS payerId, d.recipient_id AS recipientId, d.last_signature_at AS approvedAt,
	CASE WHEN me.participant_id IN (d.payer_id,d.recipient_id) THEN d.resolution END AS paymentDecision,
	CASE WHEN me.participant_id IN (d.payer_id,d.recipient_id) THEN d.reimbursement_id END AS paymentId,
	a.proposed_at AS proposedAt, a.applied_at AS appliedAt, a.reversed_at AS reversedAt,
	a.closed_by AS closedBy, a.closed_at AS closedAt, a.close_reason AS closeReason,
	me.agreed_at AS agreedAt, (SELECT id FROM settlements r
		WHERE r.reverses_id=a.id AND r.closed_at IS NULL) AS reversalId,
	(SELECT amount_minor FROM settlement_lines WHERE settlement_id=COALESCE(a.reverses_id,a.id)
		AND step=1) AS amountMinor,
	(SELECT reason FROM settlement_blockers WHERE settlement_id=a.id LIMIT 1) AS blocker
	${visible}`;

/** Only the payer must reconcile an approved transfer, even when the debts have changed. */
export function pendingRedirect(actor: MemberActor, db = getDatabase()) {
	return db
		.prepare(
			`SELECT settlement_id AS id FROM pending_redirects
		WHERE household_id=?1 AND payer_id=?2 AND payer_id=(${activeParticipantIdSql("?1", "?3")})
		ORDER BY settlement_id LIMIT 1`,
		)
		.bind(actor.householdId, actor.participantId, actor.userId)
		.first<{ id: string }>();
}

export function agreementsStatement(db: D1Database, actor: MemberActor) {
	return db
		.prepare(
			`${agreements}
			ORDER BY (a.closed_at IS NULL AND a.applied_at IS NULL) DESC, a.proposed_at DESC,a.id`,
		)
		.bind(actor.householdId, actor.participantId, actor.userId);
}

/** Read the terms as signed, regardless of later changes to a released purchase. */
export function findAgreement(actor: MemberActor, id: string, db = getDatabase()) {
	return safeDbCall(async () => {
		const params = [actor.householdId, actor.participantId, actor.userId, id];
		const [summary, participants, lines, people] = await db.batch([
			db.prepare(`${agreements} AND a.id=?4`).bind(...params),
			db
				.prepare(
					`SELECT sp.participant_id AS participantId, sp.agreed_at AS agreedAt,
					p.joined_at AS joinedAt, (${activeMembershipSql("p")}) AS active,
					((${activeMembershipSql("p")}) OR (${formerMembershipSql("p")})) AS canReverse
				FROM settlement_participants sp JOIN participants p ON p.id=sp.participant_id
				WHERE sp.settlement_id IN (SELECT a.id ${visible} AND a.id=?4) ORDER BY sp.participant_id`,
				)
				.bind(...params),
			db
				.prepare(
					`SELECT l.share_id AS shareId,l.expense_id AS expenseId,l.expense_name AS expenseName,
				l.expense_date AS expenseDate, l.debtor_id AS debtorId,l.creditor_id AS creditorId,
				l.owed_minor AS owedMinor,l.amount_minor AS amountMinor,e.deleted_at AS deletedAt,
				l.expense_id IN (SELECT expenseId FROM (${openAgreementExpenses}) WHERE householdId=?1) AS reserved
				FROM settlement_lines l JOIN expenses e ON e.id=l.expense_id AND e.household_id=?1
				WHERE l.settlement_id IN (SELECT COALESCE(a.reverses_id,a.id) ${visible} AND a.id=?4)
				ORDER BY l.step`,
				)
				.bind(...params),
			participantNamesStatement(db, actor.householdId),
		]);
		if (!summary.results.length) return null;
		const agreement = summary.results[0] as Agreement;
		const terms = lines.results as AgreementLine[];
		const signers = participants.results as AgreementParticipant[];
		const names = participantRoster(people).participants;
		// Undo only restores the original adjustment. Later payments stay in place.
		const reversalToken =
			agreement.kind === "offset" &&
			agreement.appliedAt &&
			!agreement.reversedAt &&
			!agreement.reversalId &&
			!terms.some((line) => line.reserved) &&
			signers.every((p) => p.canReverse)
				? await sha256Base64Url(
						JSON.stringify([
							"reversal",
							actor.householdId,
							id,
							signers.map((p) => [p.participantId, p.joinedAt, names.get(p.participantId)]),
						]),
					)
				: undefined;
		return {
			agreement,
			participants: signers,
			lines: terms,
			names,
			reversalToken,
		};
	});
}
