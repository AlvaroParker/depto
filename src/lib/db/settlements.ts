import "server-only";

import type { MemberActor } from "@/lib/types/actor";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { participantNamesStatement, participantRoster } from "./participants";
import { safeDbCall } from "./safe-db-call";

export interface Agreement {
	id: string;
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
}

// Only signatories can see the history of consent, including on reversal proposals.
const visible = `FROM settlements a
	JOIN settlement_participants me ON me.settlement_id=a.id
	WHERE a.household_id=?1 AND me.participant_id=?2
	  AND me.participant_id=(${activeParticipantIdSql("?1", "?3")})`;

const agreements = `SELECT a.id, a.kind, a.reverses_id AS reversesId, a.proposed_by AS proposedBy,
	a.proposed_at AS proposedAt, a.applied_at AS appliedAt, a.reversed_at AS reversedAt,
	a.closed_by AS closedBy, a.closed_at AS closedAt, a.close_reason AS closeReason,
	me.agreed_at AS agreedAt, (SELECT id FROM settlements r
		WHERE r.reverses_id=a.id AND r.closed_at IS NULL) AS reversalId,
	(SELECT amount_minor FROM settlement_lines WHERE settlement_id=COALESCE(a.reverses_id,a.id)
		AND step=1) AS amountMinor,
	(SELECT reason FROM settlement_blockers WHERE settlement_id=a.id LIMIT 1) AS blocker
	${visible}`;

export function listAgreements(actor: MemberActor, db = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await db
			.prepare(
				`${agreements}
			ORDER BY (a.closed_at IS NULL AND a.applied_at IS NULL) DESC, a.proposed_at DESC,a.id`,
			)
			.bind(actor.householdId, actor.participantId, actor.userId)
			.all<Agreement>();
		return rows.results;
	});
}

/** Read the terms as signed, regardless of later changes to a released purchase. */
export function findAgreement(actor: MemberActor, id: string, db = getDatabase()) {
	return safeDbCall(async () => {
		const params = [actor.householdId, actor.participantId, actor.userId, id];
		const [summary, participants, lines, people] = await db.batch([
			db.prepare(`${agreements} AND a.id=?4`).bind(...params),
			db
				.prepare(
					`SELECT participant_id AS participantId, agreed_at AS agreedAt
				FROM settlement_participants WHERE settlement_id IN
				(SELECT a.id ${visible} AND a.id=?4) ORDER BY participant_id`,
				)
				.bind(...params),
			db
				.prepare(
					`SELECT l.share_id AS shareId,l.expense_id AS expenseId,l.expense_name AS expenseName,
				l.expense_date AS expenseDate, l.debtor_id AS debtorId,l.creditor_id AS creditorId,
				l.owed_minor AS owedMinor,l.amount_minor AS amountMinor,e.deleted_at AS deletedAt
				FROM settlement_lines l JOIN expenses e ON e.id=l.expense_id AND e.household_id=?1
				WHERE l.settlement_id IN (SELECT COALESCE(a.reverses_id,a.id) ${visible} AND a.id=?4)
				ORDER BY l.step`,
				)
				.bind(...params),
			participantNamesStatement(db, actor.householdId),
		]);
		if (!summary.results.length) return null;
		return {
			agreement: summary.results[0] as Agreement,
			participants: participants.results as AgreementParticipant[],
			lines: lines.results as AgreementLine[],
			names: participantRoster(people).participants,
		};
	});
}
