import "server-only";

import type { Result } from "ts-results";
import { TRANSFERS_PAGE_SIZE } from "@/lib/const/transfers";
import { getDatabase } from "@/lib/db/bindings";
import { availableCreditSql } from "./payment-credit";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import {
	participantNamesStatement,
	participantRoster,
	type ParticipantRoster,
	readParticipantNames,
} from "@/lib/db/participants";
import { CLP_CONFIRMATION_KEY, HAS_FOREIGN_ALLOCATION } from "@/lib/db/payment-currency";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { similarCandidatesSql } from "@/lib/db/transfer-warnings";
import { listUnappliedTransfers, originalAmount, readTransferSnapshot } from "@/lib/db/transfers";
import type { MemberActor } from "@/lib/types/actor";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import type {
	SimilarTransfer,
	Transfer,
	TransferDetail,
	TransferListPage,
	TransferListQuery,
	TransferPerson,
	TransferSummary,
	UnappliedMoney,
} from "@/lib/types/transfer";
import { addDays, santiagoDate } from "@/lib/util/calendar";

/**
 * What a person can read about the transfers they sent or received. Nobody else in the household
 * reaches a transfer through here, administrators included.
 */

const LISTED_EXPENSES = 3;

function transferPerson(roster: ParticipantRoster, id: string): TransferPerson {
	return { id, member: !roster.inactiveIds.has(id), name: roster.participants.get(id)! };
}

/** ?1 household, ?2 participant, ?3 filter. */
const LISTED_TRANSFERS = `FROM reimbursements r
	JOIN reimbursement_totals t ON t.reimbursement_id = r.id
	WHERE r.household_id = ?1 AND CASE ?3
	  WHEN 'sent' THEN r.debtor_id = ?2
	  WHEN 'received' THEN r.creditor_id = ?2
	  ELSE ?2 IN (r.debtor_id, r.creditor_id)
	END`;

type SummaryRow = Omit<
	TransferSummary,
	| "counterparty"
	| "direction"
	| "expenseNames"
	| "hasProof"
	| "originalAmountMinor"
	| "unsupportedCurrency"
> & {
	counterpartyId: string;
	evidence: Transfer["evidence"];
	expenseNames: string;
	hasProof: number;
	idempotencyKey: string | null;
	sent: number;
	unsupportedCurrency: number;
};

/** A person's transfers in both directions, the last one recorded first. */
export async function listTransfers(
	{ householdId, participantId }: Pick<MemberActor, "householdId" | "participantId">,
	{ filter, page }: TransferListQuery,
	database: D1Database = getDatabase(),
): Promise<Result<TransferListPage, DbError>> {
	return safeDbCall(async () => {
		const [counted, listed, people] = await database.batch([
			database
				.prepare(`SELECT COUNT(*) AS total ${LISTED_TRANSFERS}`)
				.bind(householdId, participantId, filter),
			database
				.prepare(
					`WITH listed AS (
					   SELECT r.*, t.held_minor, t.unapplied_minor, t.settled_minor, ${availableCreditSql} AS creditMinor,
					          r.amount_minor-t.applied_minor-t.held_minor-t.unapplied_minor AS retiredMinor,
					          ${CLP_CONFIRMATION_KEY} AS idempotencyKey,
					          ${HAS_FOREIGN_ALLOCATION} AS unsupportedCurrency ${LISTED_TRANSFERS}
					   ORDER BY r.created_at DESC, r.id LIMIT ?4 OFFSET ?5
					 )
					 SELECT l.id, l.amount_minor AS amountMinor, l.source, l.paid_on AS paidOn,
					        l.created_at AS recordedAt, l.voided_at AS voidedAt, l.unsupportedCurrency,
					        l.evidence, l.idempotencyKey, l.creditMinor,l.retiredMinor,
					        l.held_minor AS heldMinor, l.unapplied_minor AS unappliedMinor, l.settled_minor AS redirectedMinor,
					        l.debtor_id = ?2 AS sent,
					        CASE WHEN l.debtor_id = ?2 THEN l.creditor_id ELSE l.debtor_id END AS counterpartyId,
					        EXISTS (SELECT 1 FROM reimbursement_proofs f WHERE f.reimbursement_id = l.id)
					          AS hasProof,
					        (SELECT COUNT(DISTINCT a.expense_id) FROM reimbursement_allocations a
					         WHERE a.reimbursement_id = l.id AND a.reversed_at IS NULL) AS expenseCount,
					        (SELECT json_group_array(name) FROM (
					           SELECT e.name FROM reimbursement_allocations a
					           JOIN expenses e ON e.id = a.expense_id
					           WHERE a.reimbursement_id = l.id AND a.reversed_at IS NULL
					           GROUP BY e.id ORDER BY MIN(a.id) LIMIT ?6
					         )) AS expenseNames
					 FROM listed l
					 ORDER BY l.created_at DESC, l.id`,
				)
				.bind(
					householdId,
					participantId,
					filter,
					TRANSFERS_PAGE_SIZE,
					(page - 1) * TRANSFERS_PAGE_SIZE,
					LISTED_EXPENSES,
				),
			participantNamesStatement(database, householdId),
		]);
		const roster = participantRoster(people);
		return {
			page,
			pageSize: TRANSFERS_PAGE_SIZE,
			total: (counted.results[0] as { total: number }).total,
			transfers: (listed.results as unknown as SummaryRow[]).map(
				({ counterpartyId, evidence, expenseNames, hasProof, idempotencyKey, sent, ...row }) => ({
					...row,
					...originalAmount({ ...row, evidence, idempotencyKey }),
					counterparty: transferPerson(roster, counterpartyId),
					direction: sent ? "sent" : "received",
					expenseNames: JSON.parse(expenseNames) as string[],
					hasProof: Boolean(hasProof),
					unsupportedCurrency: Boolean(row.unsupportedCurrency),
				}),
			),
		};
	});
}

/** Null unless the person sent or received it. */
export async function findTransferDetail(
	{ householdId, participantId }: Pick<MemberActor, "householdId" | "participantId">,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<TransferDetail | null, DbError>> {
	return safeDbCall(async () => {
		const snapshot = await readTransferSnapshot(database, householdId, id);
		if (!snapshot) return null;
		const { transfer, shares } = snapshot;
		if (![transfer.debtorId, transfer.creditorId].includes(participantId)) return null;
		const roster = await readParticipantNames(database, householdId);
		return {
			...transfer,
			creditor: transferPerson(roster, transfer.creditorId),
			debtor: transferPerson(roster, transfer.debtorId),
			shares,
			userNames: Object.fromEntries(roster.actors),
		};
	});
}

/** Any file ever attached to the transfer, for the two people it concerns. */
export async function findTransferProof(
	{ householdId, participantId, userId }: MemberActor,
	transferId: string,
	proofId: number,
	database: D1Database = getDatabase(),
): Promise<Result<PaymentProofStorageMetadata | null, DbError>> {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT p.object_key AS objectKey, p.filename, p.content_type AS contentType,
				        p.size_bytes AS sizeBytes
				 FROM reimbursement_proofs p JOIN reimbursements r ON r.id = p.reimbursement_id
				 WHERE p.id = ?1 AND r.id = ?2 AND r.household_id = ?3
				   AND ?4 IN (r.debtor_id, r.creditor_id)
				   AND ?4 = (${activeParticipantIdSql("?3", "?5")})`,
			)
			.bind(proofId, transferId, householdId, participantId, userId)
			.first<PaymentProofStorageMetadata>(),
	);
}

/**
 * Adds a file to a transfer that is already recorded. The object key names the file's content, so
 * repeating an upload adds nothing. Recheck linked expenses before saving the proof.
 */
export async function attachTransferProof(
	actor: MemberActor,
	transferId: string,
	proof: PaymentProofStorageMetadata,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<"attached" | "not_found" | "unsupported_currency" | "voided", DbError>> {
	return safeDbCall(async () => {
		const [, attached] = await database.batch([
			database
				.prepare(
					`INSERT INTO reimbursement_proofs
					   (reimbursement_id, object_key, filename, content_type, size_bytes,
					    uploaded_by_user_id, uploaded_at)
					 SELECT r.id, ?4, ?5, ?6, ?7, ?2, ?8 FROM reimbursements r
					 WHERE r.id = ?3 AND r.household_id = ?1 AND r.voided_at IS NULL
					   AND NOT ${HAS_FOREIGN_ALLOCATION}
					   AND r.debtor_id = (${activeParticipantIdSql("?1", "?2")})
					   AND NOT EXISTS (SELECT 1 FROM reimbursement_proofs WHERE object_key = ?4)`,
				)
				.bind(
					actor.householdId,
					actor.userId,
					transferId,
					proof.objectKey,
					proof.filename,
					proof.contentType,
					proof.sizeBytes,
					now.toISOString(),
				),
			database
				.prepare(
					`SELECT EXISTS (SELECT 1 FROM reimbursement_proofs p
					               WHERE p.reimbursement_id = r.id AND p.object_key = ?4) AS saved,
					        ${HAS_FOREIGN_ALLOCATION} AS unsupported
					 FROM reimbursements r WHERE r.id = ?3 AND r.household_id = ?1
					   AND r.debtor_id = (${activeParticipantIdSql("?1", "?2")})`,
				)
				.bind(actor.householdId, actor.userId, transferId, proof.objectKey),
		]);
		const row = attached.results[0] as { saved: number; unsupported: number } | undefined;
		if (!row) return "not_found";
		if (row.saved) return "attached";
		return row.unsupported ? "unsupported_currency" : "voided";
	});
}

export function paymentCreditsStatement(
	{ householdId, participantId }: Pick<MemberActor, "householdId" | "participantId">,
	db: D1Database,
) {
	return db
		.prepare(
			`SELECT r.creditor_id AS id, SUM(${availableCreditSql}) AS amountMinor
			FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id=r.id
			WHERE r.household_id=? AND r.debtor_id=? AND t.unapplied_minor>0
			GROUP BY r.creditor_id HAVING amountMinor>0 ORDER BY amountMinor DESC,r.creditor_id`,
		)
		.bind(householdId, participantId);
}

/** Credit stays visible even when there is no debt row for that person. */
export async function paymentCredits(
	actor: Pick<MemberActor, "householdId" | "participantId">,
	db = getDatabase(),
) {
	const [credits, people] = await db.batch([
		paymentCreditsStatement(actor, db),
		participantNamesStatement(db, actor.householdId),
	]);
	const { participants } = participantRoster(people);
	return (credits.results as { id: string; amountMinor: number }[]).map((row) => ({
		...row,
		name: participants.get(row.id)!,
	}));
}

/** What a person already sent that no expense uses, by recipient. */
export async function findUnappliedMoney(
	{ householdId, participantId }: Pick<MemberActor, "householdId" | "participantId">,
	database: D1Database = getDatabase(),
): Promise<Result<Record<string, UnappliedMoney>, DbError>> {
	return safeDbCall(async () => {
		const transfers = (await listUnappliedTransfers(householdId, participantId, database)).unwrap();
		const byCreditor: Record<string, UnappliedMoney> = {};
		for (const { creditorId, debtorId, id, unappliedMinor } of transfers) {
			if (debtorId !== participantId) continue;
			const money = (byCreditor[creditorId] ??= { amountMinor: 0, transferIds: [] });
			money.amountMinor += unappliedMinor;
			money.transferIds.push(id);
		}
		return byCreditor;
	});
}

const SIMILAR_WITHIN_DAYS = 7;

/**
 * Transfers for the same amount to the same person that could be the one being entered: stated for
 * the same day or, if nobody stated the day, recorded within a week after it. This also covers a
 * form that lost its connection and was opened again, and payments an assistant recorded.
 *
 * An older payment counts for what was confirmed, even if less of it is known. When nothing says
 * what that was, the part that is known is the best hint left.
 */
export async function findSimilarTransfers(
	{ householdId, participantId }: Pick<MemberActor, "householdId" | "participantId">,
	input: { amountMinor: number; paidOn?: string; paidToParticipantId: string },
	database: D1Database = getDatabase(),
): Promise<Result<{ candidateIds: string[]; similar: SimilarTransfer[] }, DbError>> {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(similarCandidatesSql("?4", "?5"))
			.bind(
				householdId,
				participantId,
				input.paidToParticipantId,
				input.amountMinor,
				input.paidOn ?? null,
			)
			.all<
				SimilarTransfer & {
					amountMinor: number;
					evidence: Transfer["evidence"];
					idempotencyKey: string | null;
				}
			>();
		const from = input.paidOn ?? addDays(santiagoDate(), -SIMILAR_WITHIN_DAYS);
		const until = addDays(from, SIMILAR_WITHIN_DAYS);
		const similar = rows.results
			.filter((row) => {
				const { originalAmountMinor } = originalAmount({ ...row, unsupportedCurrency: false });
				if ((originalAmountMinor ?? row.amountMinor) !== input.amountMinor) return false;
				if (row.paidOn && input.paidOn) return row.paidOn === input.paidOn;
				const day = row.paidOn ?? santiagoDate(row.recordedAt);
				return day >= from && day <= until;
			})
			.map(({ id, paidOn, recordedAt }) => ({ id, paidOn, recordedAt }));
		return { candidateIds: rows.results.map(({ id }) => id), similar };
	});
}

/** The transfer a retry key already belongs to, only if it is the actor's own in this household. */
export async function findTransferByKey(
	actor: MemberActor,
	idempotencyKey: string,
	database: D1Database = getDatabase(),
): Promise<Result<string | null, DbError>> {
	return safeDbCall(() =>
		database
			.prepare(
				`SELECT id FROM reimbursements
				 WHERE user_id = ? AND idempotency_key = ? AND household_id = ? AND debtor_id = ?`,
			)
			.bind(actor.userId, idempotencyKey, actor.householdId, actor.participantId)
			.first<string>("id"),
	);
}
