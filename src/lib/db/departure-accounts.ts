import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { billTermsChanged } from "@/lib/db/bill-links";
import { foreignAccountsStatement, TRANSFER_CURRENCY } from "@/lib/db/departure-currency";
import { departureEventsStatement } from "@/lib/db/departures";
import { ledgerActorBatch } from "@/lib/db/expense-history";
import { activeParticipantIdSql, actorParticipantIdSql } from "@/lib/db/membership-sql";
import { CLP_CONFIRMATION_KEY } from "@/lib/db/payment-currency";
import { originalAmount } from "@/lib/db/transfers";
import { prepareMonthlyStatement, UnsupportedStatementCurrency } from "@/lib/db/monthly-statement";
import { participantNamesStatement, participantRoster } from "@/lib/db/participants";
import { safeDbCall } from "@/lib/db/safe-db-call";
import { openAgreementExpenses } from "@/lib/db/settlements";
import { availableCreditSql } from "@/lib/db/payment-credit";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { FormerActor, MemberActor } from "@/lib/types/actor";
import type {
	AccountAgreement,
	AccountLine,
	AccountPerson,
	AccountTransfer,
	AccountTransferUse,
	ChargePart,
	ChargeState,
	Departure,
	DepartureAccounts,
	DepartureCharge,
	DepartureEvent,
	FinalStatement,
	FinalStatementSnapshot,
	StatementReview,
} from "@/lib/types/departure";
import { createId } from "@/lib/util/ids";
import { type MonthlyStatement, santiagoDay } from "@/lib/util/monthly-statement";

/**
 * What is open between one person and the others, and the final statements that document it.
 *
 * Everything comes from the live ledger. It only covers amounts between the person and someone
 * else, so it can be shown to a former member: never another pair's debts, receipts, or expenses
 * the person had no part in.
 */

// In every query below, ?1 is the household and ?2 the person. Each one works out its own rows
// instead of taking them from an earlier answer, so that all of them fit in a single batch.

const ACCESS_ENDED = `(SELECT COALESCE(p.left_at, h.archived_at) FROM participants p
	JOIN households h ON h.id = p.household_id WHERE p.id = ?2 AND p.household_id = ?1)`;

// A share settled after access ended still explains payments made before leaving.
// paid_at records when the last part was applied, even for a backdated transfer.
const PERSONAL_SHARES = `FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	LEFT JOIN expense_share_settlements x ON x.share_id = s.id
	LEFT JOIN departure_charges c ON c.expense_id = e.id
	WHERE e.household_id = ?1 AND e.deleted_at IS NULL AND s.share_amount_minor > 0
	  AND s.paid_to_participant_id IS NOT NULL AND ?2 IN (s.participant_id, s.paid_to_participant_id)`;
const OPEN_OR_PAID_SINCE_EXIT = `s.remaining_minor > 0 OR s.paid_at >= ${ACCESS_ENDED}`;

// Keep every documented line available to compare old statements with today's balances.
const LINES_FROM = `${PERSONAL_SHARES}
	  AND (${OPEN_OR_PAID_SINCE_EXIT} OR c.id IS NOT NULL OR s.id IN (
	    SELECT line.value ->> 'shareId' FROM departures d
	    JOIN departure_statements f ON f.departure_id = d.id, json_each(f.snapshot, '$.lines') line
	    WHERE d.participant_id = ?2))`;

// A new copy only inherits closed lines from this departure's own charges and statements.
const STATEMENT_SHARES = `SELECT s.id AS shareId ${PERSONAL_SHARES}
	  AND (${OPEN_OR_PAID_SINCE_EXIT} OR c.departure_id = ?3 OR s.id IN (
	    SELECT line.value ->> 'shareId' FROM departure_statements f, json_each(f.snapshot, '$.lines') line
	    WHERE f.departure_id = ?3))`;

const LINES = `SELECT s.id AS shareId, e.id AS expenseId, e.version AS expenseVersion, e.name,
	e.expense_date AS expenseDate, e.amount_minor AS totalMinor, s.participant_id AS debtorId,
	s.paid_to_participant_id AS creditorId, s.share_amount_minor AS shareMinor,
	s.reimbursed_minor - COALESCE(x.settled_minor, 0) AS paidMinor,
	COALESCE(x.settled_minor, 0) AS settledMinor, s.remaining_minor AS remainingMinor, e.currency,
	c.id AS chargeId
	${LINES_FROM} ORDER BY e.expense_date, e.created_at, e.id, s.id`;

// The transfers behind those lines. Also keeps what was recorded after access ended, even if it was
// voided, and the payment of an agreement in force, because it is the money behind that agreement.
const TRANSFERS_FROM = `FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
	WHERE r.household_id = ?1 AND ?2 IN (r.debtor_id, r.creditor_id) AND (
	  t.unapplied_minor > 0 OR t.held_minor > 0 OR t.settled_minor > 0
	  OR EXISTS (SELECT 1 FROM reimbursement_allocations a WHERE a.reimbursement_id = r.id
	    AND a.reversed_at IS NULL AND a.share_id IN (SELECT s.id ${LINES_FROM}))
	  OR r.created_at >= ${ACCESS_ENDED})`;

const TRANSFERS = `SELECT r.id, r.debtor_id AS debtorId, r.creditor_id AS creditorId,
	r.evidence, ${CLP_CONFIRMATION_KEY} AS idempotencyKey,
	r.amount_minor AS amountMinor, r.paid_on AS paidOn, r.created_at AS recordedAt,
	r.user_id AS recordedByUserId, r.voided_at AS voidedAt, t.held_minor AS heldMinor,
	t.unapplied_minor AS unappliedMinor, t.settled_minor AS settledMinor,
	${availableCreditSql} AS creditMinor,
	CASE WHEN r.voided_at IS NULL THEN r.amount_minor-t.applied_minor-t.held_minor-t.unapplied_minor ELSE 0 END AS retiredMinor,
	(SELECT d.settlement_id FROM settlement_redirects d WHERE d.reimbursement_id=r.id
	  AND d.resolution IN ('applied','unapplied')) AS settlementId, ${TRANSFER_CURRENCY} AS currency,
	(SELECT json_group_array(p.id) FROM reimbursement_proofs p WHERE p.reimbursement_id = r.id) AS proofIds
	${TRANSFERS_FROM} ORDER BY r.created_at, r.id`;

const USES = `SELECT a.id AS allocationId, a.reimbursement_id AS transferId, a.share_id AS shareId,
	e.id AS expenseId, e.name AS expenseName, a.amount_minor AS amountMinor,
	e.deleted_at IS NOT NULL AS held, s.reimbursed_minor AS reimbursedMinor, s.remaining_minor AS remainingMinor
	FROM reimbursement_allocations a JOIN expenses e ON e.id = a.expense_id
	JOIN expense_shares s ON s.id = a.share_id
	WHERE a.reversed_at IS NULL AND a.reimbursement_id IN (SELECT r.id ${TRANSFERS_FROM})
	ORDER BY a.id`;

// The person's own departures, and proposals for someone else's departure that include them.
const CHARGES = `SELECT c.id, c.departure_id AS departureId, d.participant_id AS departingId, c.kind,
	c.label, c.creditor_id AS creditorId, c.total_minor AS totalMinor, c.period_start AS periodStart,
	c.period_end AS periodEnd, c.departure_on AS departureOn, c.days_present AS daysPresent,
	c.days_total AS daysTotal, c.people_count AS peopleCount, c.expense_on AS expenseOn,
	c.proposed_by AS proposedBy, c.proposed_at AS proposedAt, c.expense_id AS expenseId,
	CASE WHEN c.applied_at IS NOT NULL THEN 'applied' WHEN c.closed_at IS NOT NULL THEN c.close_reason
	  WHEN d.cancelled_at IS NOT NULL OR c.departure_version <> d.version OR ${billTermsChanged} THEN 'outdated'
	  WHEN c.total_minor IS NULL THEN 'expected' ELSE 'proposed' END AS state,
	(SELECT json_group_array(json_object('participantId', p.participant_id, 'amountMinor',
	   p.amount_minor, 'agreedAt', p.agreed_at)) FROM departure_charge_parts p WHERE p.charge_id = c.id) AS parts
	FROM departure_charges c JOIN departures d ON d.id = c.departure_id
	WHERE d.household_id = ?1 AND (d.participant_id = ?2 OR EXISTS (
	  SELECT 1 FROM departure_charge_parts p WHERE p.charge_id = c.id AND p.participant_id = ?2))
	ORDER BY c.proposed_at DESC, c.id`;

// Keep the signers and only this person's own lines. Do not fetch another
// pair's purchases or payment details into the account returned after departure.
const AGREEMENTS = `SELECT a.id, a.proposed_at AS proposedAt, a.applied_at AS appliedAt,
	a.reversed_at AS reversedAt, a.closed_at AS closedAt, d.last_signature_at AS approvedAt,
	EXISTS (SELECT 1 FROM settlement_blockers WHERE settlement_id=a.id) AS blocked,
	EXISTS (SELECT 1 FROM settlement_lines original
	  JOIN (${openAgreementExpenses}) busy ON busy.expenseId=original.expense_id
	  WHERE busy.householdId=?1 AND original.settlement_id=a.id) AS reserved,
	CASE WHEN ?2 IN (d.payer_id,d.recipient_id) THEN d.payer_id END AS payerId,
	CASE WHEN ?2 IN (d.payer_id,d.recipient_id) THEN d.recipient_id END AS recipientId,
	(SELECT r.paid_on FROM reimbursements r WHERE r.id=d.reimbursement_id
	  AND ?2 IN (r.debtor_id,r.creditor_id)) AS paidOn,
	(SELECT amount_minor FROM settlement_lines WHERE settlement_id=a.id AND step=1) AS amountMinor,
	(SELECT COUNT(*) FROM settlement_lines WHERE settlement_id=a.id
	  AND ?2 NOT IN (debtor_id,creditor_id)) AS otherDebts,
	(SELECT json_group_array(json_object('shareId',l.share_id, 'amountMinor',l.amount_minor,
		'expenseName',l.expense_name, 'expenseDate',l.expense_date,
		'debtorId',l.debtor_id,'creditorId',l.creditor_id))
	 FROM settlement_lines l WHERE l.settlement_id=a.id AND ?2 IN (l.debtor_id,l.creditor_id)) AS lines,
	(SELECT json_group_array(json_object('id',p.participant_id,'agreedAt',p.agreed_at))
	 FROM settlement_participants p WHERE p.settlement_id=a.id) AS people,
	u.id AS undoId, u.proposed_by AS proposedBy,
	EXISTS (SELECT 1 FROM settlement_blockers WHERE settlement_id=u.id) AS undoStale,
	(SELECT json_group_array(json_object('id',p.participant_id,'agreedAt',p.agreed_at))
	 FROM settlement_participants p WHERE p.settlement_id=u.id) AS answers
	FROM settlements a
	JOIN settlement_participants me ON me.settlement_id=a.id AND me.participant_id=?2
	LEFT JOIN redirect_status d ON d.settlement_id=a.id
	LEFT JOIN settlements u ON u.reverses_id=a.id AND u.closed_at IS NULL AND u.applied_at IS NULL
	WHERE a.household_id=?1 AND a.kind='offset'
	  AND (a.closed_at IS NULL OR (d.resolution='unapplied' AND ?2 IN (d.payer_id,d.recipient_id)))
	ORDER BY a.proposed_at DESC,a.id`;

// Anyone who ever shared an amount with the person, which both of them already knew.
const PEOPLE = `SELECT p.id, p.name, u.id IS NOT NULL AS canAgree,
	CASE WHEN p.active = 0 THEN COALESCE(p.left_at, h.archived_at) ELSE h.archived_at END AS endedAt,
	EXISTS (SELECT 1 FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
	  WHERE e.household_id = ?1 AND s.share_amount_minor > 0 AND (
	    (s.participant_id = ?2 AND s.paid_to_participant_id = p.id)
	    OR (s.participant_id = p.id AND s.paid_to_participant_id = ?2)))
	OR EXISTS (SELECT 1 FROM reimbursements r WHERE r.household_id=?1
	  AND ((r.creditor_id=p.id AND r.debtor_id=?2) OR (r.debtor_id=p.id AND r.creditor_id=?2))) AS known
	FROM participants p JOIN households h ON h.id = p.household_id
	LEFT JOIN app_users u ON u.id = p.user_id AND u.disabled_at IS NULL
	WHERE p.household_id = ?1 ORDER BY p.sort_order, p.id`;

type ChargeRow = Omit<DepartureCharge, "otherParts" | "parts" | "state"> & {
	parts: string;
	state: ChargeState;
};

interface PersonRow {
	canAgree: number;
	endedAt: string | null;
	id: string;
	known: number;
	name: string;
}

interface AgreementRow {
	id: string;
	proposedAt: string;
	appliedAt: string | null;
	reversedAt: string | null;
	closedAt: string | null;
	approvedAt: string | null;
	blocked: number;
	reserved: number;
	payerId: string | null;
	recipientId: string | null;
	paidOn: string | null;
	amountMinor: number;
	otherDebts: number;
	lines: string;
	people: string;
	undoId: string | null;
	proposedBy: string | null;
	undoStale: number;
	answers: string;
}

function describeAgreements(
	rows: AgreementRow[],
	people: PersonRow[],
	participantId: string,
): AccountAgreement[] {
	const roster = new Map(people.map((person) => [person.id, person]));
	const ended = roster.get(participantId)?.endedAt;
	return rows.flatMap((row): AccountAgreement[] => {
		if (row.reversedAt && (!ended || row.reversedAt < ended)) return [];
		const {
			id,
			proposedAt,
			appliedAt,
			reversedAt,
			payerId,
			recipientId,
			amountMinor,
			paidOn,
			otherDebts,
		} = row;
		const status = reversedAt
			? "reversed"
			: appliedAt
				? "applied"
				: row.closedAt
					? "cancelled"
					: row.blocked
						? "stale"
						: row.approvedAt
							? "awaiting_payment"
							: "awaiting_agreement";
		const signers = (JSON.parse(row.people) as { id: string; agreedAt: string | null }[]).map(
			({ id, agreedAt }) => {
				const person = roster.get(id)!;
				return { id, name: person.name, agreedAt, canAgree: Boolean(person.canAgree) };
			},
		);
		return [
			{
				id,
				proposedAt,
				appliedAt,
				reversedAt,
				status,
				otherDebts,
				// Only CLP shares can be proposed or applied by the agreement ledger.
				currency: "CLP",
				lines: JSON.parse(row.lines),
				people: signers,
				payment: payerId && recipientId ? { amountMinor, paidOn, payerId, recipientId } : null,
				canUndo:
					status === "applied" && !row.undoId && !row.reserved && signers.every((p) => p.canAgree),
				undo:
					row.undoId && row.proposedBy
						? {
								id: row.undoId,
								proposedBy: row.proposedBy,
								stale: Boolean(row.undoStale),
								agreed: JSON.parse(row.answers),
							}
						: null,
			},
		];
	});
}

/** Run all of these in one batch, so that the amounts, agreements and names describe one instant. */
function accountQueries(database: D1Database, householdId: string, participantId: string) {
	return [
		...[LINES, TRANSFERS, USES, CHARGES, PEOPLE, AGREEMENTS].map((sql) =>
			database.prepare(sql).bind(householdId, participantId),
		),
		participantNamesStatement(database, householdId),
	];
}

type TransferRow = Omit<AccountTransfer, "proofIds" | "uses" | "canVoid"> & {
	proofIds: string;
	recordedByUserId: string | null;
	idempotencyKey: string | null;
};
type UseRow = Omit<AccountTransferUse, "held"> & { held: number; transferId: string };

export function canVoidFormerTransfer(
	actor: Pick<FormerActor, "accessEndedAt" | "participantId" | "userId">,
	transfer: { debtorId: string; recordedAt: string; recordedByUserId: string | null },
): boolean {
	return (
		transfer.debtorId === actor.participantId &&
		transfer.recordedByUserId === actor.userId &&
		actor.accessEndedAt !== null &&
		transfer.recordedAt >= actor.accessEndedAt
	);
}

/** Puts together the answers to `accountQueries`, in the same order. */
function assembleAccounts(
	[lineRows, transferRows, useRows, chargeRows, peopleRows, agreementRows, roster]: D1Result[],
	participantId: string,
	everyone = false,
	formerUserId?: string,
): DepartureAccounts {
	const names = participantRoster(roster).participants;
	const everybody = (peopleRows.results as PersonRow[]).map((person) => ({
		...person,
		name: names.get(person.id) ?? person.name,
	}));
	const agreements = describeAgreements(
		agreementRows.results as AgreementRow[],
		everybody,
		participantId,
	);
	const lines = lineRows.results as AccountLine[];
	const uses = Map.groupBy(useRows.results as UseRow[], ({ transferId }) => transferId);
	const endedAt = everybody.find((person) => person.id === participantId)?.endedAt ?? null;
	const transfers = (transferRows.results as TransferRow[]).map(
		({ idempotencyKey, recordedByUserId, ...row }) => ({
			...row,
			...originalAmount({ ...row, idempotencyKey, unsupportedCurrency: row.currency !== "CLP" }),
			canVoid:
				!!formerUserId &&
				canVoidFormerTransfer(
					{ accessEndedAt: endedAt, participantId, userId: formerUserId },
					{ ...row, recordedByUserId },
				),
			proofIds: JSON.parse(row.proofIds) as number[],
			uses: (uses.get(row.id) ?? []).map((use) => ({
				allocationId: use.allocationId,
				amountMinor: use.amountMinor,
				expenseId: use.expenseId,
				expenseName: use.expenseName,
				held: Boolean(use.held),
				reimbursedMinor: use.reimbursedMinor,
				remainingMinor: use.remainingMinor,
				shareId: use.shareId,
			})),
		}),
	);

	const charges = chargeRows.results as ChargeRow[];
	// Only shared amounts establish a relationship. Neither proposing a bill
	// nor agreeing to pay in the future can expand a former member's roster.
	const known = new Set([participantId]);
	const people: AccountPerson[] = [];
	for (const row of everybody) {
		if (row.known || everyone) known.add(row.id);
		if (known.has(row.id))
			people.push({ canAgree: Boolean(row.canAgree), id: row.id, name: row.name });
	}
	// Whoever leaves goes first, then everyone in the household's own order.
	const order = new Map(everybody.map(({ id }, index) => [id, index]));
	const position = ({ participantId: id }: ChargePart, departingId: string) =>
		id === departingId ? -1 : order.get(id)!;
	return {
		agreements,
		charges: charges.map((row) => {
			const parts = (JSON.parse(row.parts) as ChargePart[]).sort(
				(a, b) => position(a, row.departingId) - position(b, row.departingId),
			);
			// A signer must see who will pay them or whom they will owe. Keep
			// that identity on this proposal only. Other bill shares stay grouped.
			const own = parts.find((p) => p.participantId === participantId);
			const direct = new Set<string>();
			if (own && row.creditorId) {
				if (row.creditorId === participantId) {
					for (const p of parts) if (p.amountMinor > 0) direct.add(p.participantId);
				} else if (own.amountMinor > 0) direct.add(row.creditorId);
			}
			const counterparties = [...direct]
				.filter((id) => !known.has(id))
				.map((id) => ({ id, name: names.get(id) ?? "Otra persona" }));
			const visible = (id: string) => known.has(id) || direct.has(id);
			const others = parts.filter((part) => !visible(part.participantId));
			return {
				...row,
				...(counterparties.length && { counterparties }),
				proposedBy: row.proposedBy && known.has(row.proposedBy) ? row.proposedBy : null,
				creditorId: row.creditorId && visible(row.creditorId) ? row.creditorId : null,
				otherParts: {
					amountMinor: others.reduce((sum, { amountMinor }) => sum + amountMinor, 0),
					count: others.length,
					pending: others.filter(({ agreedAt }) => agreedAt === null).length,
				},
				parts: parts.filter((part) => visible(part.participantId)),
			};
		}),
		lines,
		participantId,
		people,
		transfers,
	};
}

/**
 * Everything open between someone who left and the others, plus what was already documented. It names
 * only people the person already had something in common with; the rest of a bill is just counted.
 *
 * Access is checked in the same snapshot. Returns null if the person is back in the household, or if
 * their account is disabled, even when `actor` was resolved just before.
 */
export function getAccounts(actor: MemberActor, database = getDatabase()) {
	return safeDbCall(async () => {
		const { householdId, participantId, userId } = actor;
		const [access, ...rows] = await database.batch([
			database
				.prepare(`SELECT 1 WHERE ?2 IN (${actorParticipantIdSql({ former: true }, "?1", "?3")})`)
				.bind(householdId, participantId, userId),
			...accountQueries(database, householdId, participantId),
		]);
		return access.results.length ? assembleAccounts(rows, participantId, false, userId) : null;
	});
}

/** Other current members need the roster and shared proposals, never private transfers. */
export function getAccountsForMembers(
	actor: MemberActor,
	participantId: string,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const [access, ...rows] = await database.batch([
			database
				.prepare(`SELECT 1 WHERE ?2 IN (${activeParticipantIdSql("?1", "?3")})`)
				.bind(actor.householdId, actor.participantId, actor.userId),
			...accountQueries(database, actor.householdId, participantId),
		]);
		if (!access.results.length) return null;
		const { people, charges } = assembleAccounts(rows, participantId, true);
		return { people, charges };
	});
}

// Changes whenever anything a final statement shows could have changed in the household. Every
// change to an expense, a share, or a payment writes expense_history.
const STAMP = `SELECT json_array(
	(SELECT MAX(x.id) FROM expenses e JOIN expense_history x ON x.expense_id = e.id WHERE e.household_id = ?1),
	(SELECT json_array(COUNT(*), COUNT(r.voided_at)) FROM reimbursements r WHERE r.household_id = ?1),
	(SELECT SUM(d.version) FROM departures d WHERE d.household_id = ?1),
	(SELECT json_group_array(c.id) FROM departure_charges c JOIN departures d ON d.id=c.departure_id
	 WHERE d.household_id=?1 AND c.closed_at IS NULL AND c.applied_at IS NULL AND ${billTermsChanged}),
	(SELECT json_array(COUNT(*), COUNT(c.closed_at), COUNT(c.applied_at)) FROM departure_charges c
	 JOIN departures d ON d.id = c.departure_id WHERE d.household_id = ?1),
	(SELECT COUNT(p.agreed_at) FROM departure_charge_parts p JOIN departure_charges c ON c.id = p.charge_id
	 JOIN departures d ON d.id = c.departure_id WHERE d.household_id = ?1),
	(SELECT json_array(COUNT(*), COUNT(s.closed_at), COUNT(s.applied_at), COUNT(s.reversed_at))
	 FROM settlements s WHERE s.household_id = ?1),
	(SELECT json_array(COUNT(p.agreed_at), SUM(EXISTS (
	   SELECT 1 FROM settlement_blockers b WHERE b.settlement_id = s.id)))
	 FROM settlements s JOIN settlement_participants p ON p.settlement_id = s.id
	 WHERE s.household_id = ?1 AND s.closed_at IS NULL AND s.applied_at IS NULL))`;

async function buildReview(
	departure: Departure,
	accounts: DepartureAccounts,
	monthly: MonthlyStatement,
	shares: Set<string>,
): Promise<StatementReview> {
	const { participantId } = departure;
	const lines = accounts.lines.filter(({ remainingMinor }) => remainingMinor > 0);
	const total = (mine: "creditorId" | "debtorId") =>
		lines.reduce((sum, line) => sum + (line[mine] === participantId ? line.remainingMinor : 0), 0);
	const transfers = accounts.transfers
		.filter(
			({ heldMinor, settledMinor, unappliedMinor, uses, voidedAt }) =>
				!voidedAt &&
				(heldMinor > 0 ||
					settledMinor > 0 ||
					unappliedMinor > 0 ||
					uses.some(({ shareId }) => shares.has(shareId))),
		)
		// Never persist proof or account identifiers in a statement an admin can open.
		.map((t) => ({
			id: t.id,
			debtorId: t.debtorId,
			creditorId: t.creditorId,
			recordedAt: t.recordedAt,
			evidence: t.evidence,
			...(t.originalAmountMinor === undefined
				? {}
				: { originalAmountMinor: t.originalAmountMinor }),
			amountMinor: t.amountMinor,
			currency: t.currency,
			paidOn: t.paidOn,
			heldMinor: t.heldMinor,
			settledMinor: t.settledMinor,
			settlementId: t.settlementId,
			creditMinor: t.creditMinor,
			retiredMinor: t.retiredMinor,
			unappliedMinor: t.unappliedMinor,
			uses: t.uses,
			voidedAt: t.voidedAt,
		}));
	// One that was undone, or closed without effect, changes no amount in the statement.
	const agreements = accounts.agreements
		.filter(({ status }) => status !== "cancelled" && status !== "reversed")
		.map((agreement) => ({
			appliedAt: agreement.appliedAt,
			currency: agreement.currency,
			id: agreement.id,
			lines: agreement.lines,
			otherDebts: agreement.otherDebts,
			payment: agreement.payment,
			people: agreement.people.map(({ agreedAt, id, name }) => ({ agreedAt, id, name })),
			proposedAt: agreement.proposedAt,
			reversedAt: agreement.reversedAt,
			status: agreement.status,
			undoRequested: agreement.undo !== null,
		}));
	const charges = accounts.charges.filter(
		({ departureId, state }) =>
			departureId === departure.id && !["declined", "replaced", "withdrawn"].includes(state),
	);
	const named = new Set([participantId]);
	for (const { creditorId, debtorId } of [...lines, ...transfers])
		named.add(creditorId).add(debtorId);
	for (const { creditorId, parts } of charges) {
		if (creditorId) named.add(creditorId);
		for (const part of parts) named.add(part.participantId);
	}
	const snapshot: FinalStatementSnapshot = {
		agreements,
		charges,
		departureOn: departure.departureOn,
		dueMinor: total("creditorId"),
		format: 1,
		lines,
		month: { due: monthly.due, month: monthly.month, owed: monthly.owed },
		owedMinor: total("debtorId"),
		participantId,
		people: accounts.people.filter(({ id }) => named.has(id)).map(({ id, name }) => ({ id, name })),
		transfers,
	};
	const digest = await sha256Base64Url(
		JSON.stringify(["final-statement", departure.id, departure.version, snapshot]),
	);
	return { kind: "review", reviewToken: `f1.${digest}`, snapshot };
}

/** What a final statement would say right now. Issue it with the token to keep exactly this. */
export function reviewFinalStatement(
	actor: MemberActor,
	departure: Departure,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return safeDbCall(
		async () =>
			(await readDepartureDetails(actor, departure, database, now, "review"))?.review ?? null,
	);
}

const STATEMENTS = `SELECT f.id, f.departure_id AS departureId, f.number, f.issued_at AS issuedAt,
	issuer.name AS issuedByName, f.review_token AS reviewToken, f.snapshot
	FROM departure_statements f JOIN departures d ON d.id = f.departure_id
	JOIN participants issuer ON issuer.id = f.issued_by`;

type StatementRow = Omit<FinalStatement, "snapshot"> & { snapshot: string };

function mapStatement(row: StatementRow): FinalStatement {
	return { ...row, snapshot: JSON.parse(row.snapshot) as FinalStatementSnapshot };
}

/** Only the subject or an active administrator may see a final statement. */
function statementReader(actor: MemberActor) {
	return `SELECT 1 FROM participants me WHERE me.id = ?2
		AND me.id IN (${actorParticipantIdSql(actor, "?1", "?3")})
		AND (me.id = ?4 ${actor.former ? "" : "OR me.role = 'admin'"})`;
}

/** A departure determines which month to read. Check that it is still the same stay and
 * version in the batch that supplies the accounts, events, stored copies and monthly figures.
 * A person can have open debts after access ends without ever having set a departure date. */
async function readDepartureDetails(
	actor: MemberActor,
	departure: Departure | null,
	database: D1Database,
	now: Date,
	mode: "page" | "review",
) {
	const { householdId, userId } = actor;
	const participantId = departure?.participantId ?? actor.participantId;
	const identity = [householdId, actor.participantId, userId, participantId];
	const access = database
		.prepare(
			`${statementReader(actor)}
		AND CASE WHEN ?5 IS NULL THEN NOT EXISTS (
			SELECT 1 FROM departures d JOIN participants p ON p.id = d.participant_id
			WHERE p.id = ?4 AND d.member_since = p.joined_at AND d.cancelled_at IS NULL
		) ELSE EXISTS (
			SELECT 1 FROM departures d JOIN participants p ON p.id = d.participant_id
			WHERE d.household_id = ?1 AND d.participant_id = ?4 AND d.id = ?5 AND d.version = ?6
			  AND d.departure_on = ?7 AND d.cancelled_at IS ?8 AND (p.joined_at IS NOT d.member_since) = ?9
		) END`,
		)
		.bind(
			...identity,
			departure?.id ?? null,
			departure?.version ?? null,
			departure?.departureOn ?? null,
			departure?.cancelledAt ?? null,
			Number(departure?.returned ?? false),
		);
	const today = santiagoDay(now);
	const month = departure && departure.departureOn < today ? departure.departureOn : today;
	const monthly =
		departure && !departure.returned && !departure.cancelledAt
			? prepareMonthlyStatement(actor, month.slice(0, 7), database, participantId)
			: null;
	const accounts = accountQueries(database, householdId, participantId);
	const page = mode === "page";
	const [reader, ...rows] = await database.batch([
		access,
		...accounts,
		...(monthly && departure
			? [
					foreignAccountsStatement(database, householdId, participantId),
					database.prepare(STATEMENT_SHARES).bind(householdId, participantId, departure.id),
					...monthly.queries,
				]
			: []),
		...(page
			? [
					database
						.prepare(
							`${STATEMENTS} WHERE d.household_id = ? AND d.participant_id = ?
				ORDER BY f.issued_at DESC, f.number DESC`,
						)
						.bind(householdId, participantId),
					...(departure ? [departureEventsStatement(database, departure.id)] : []),
				]
			: []),
	]);
	if (!reader.results.length) return null;
	const ledger = rows.splice(0, accounts.length);
	// Both the page and the write must sign the same personal snapshot, even
	// when a current administrator sees more names in the proposal form.
	const balances = assembleAccounts(
		ledger,
		participantId,
		false,
		actor.former ? actor.userId : undefined,
	);
	let review: StatementReview | null = null;
	if (monthly && departure) {
		const [foreign, related, ...period] = rows.splice(0, 2 + monthly.queries.length);
		try {
			if (foreign.results.length) throw new UnsupportedStatementCurrency();
			const statement = monthly.assemble(period);
			if (!statement) return null;
			const shares = new Set((related.results as { shareId: string }[]).map((row) => row.shareId));
			review = await buildReview(departure, balances, statement, shares);
		} catch (error) {
			// A deleted purchase can still appear in the month's changes.
			if (!(error instanceof UnsupportedStatementCurrency)) throw error;
			review = { kind: "unsupported_currency" };
		}
	}
	const [saved, changes] = rows;
	const displayed =
		page && !actor.former ? assembleAccounts(ledger, participantId, true) : balances;
	if (!actor.former) {
		for (const transfer of displayed.transfers) {
			if (actor.participantId !== transfer.creditorId && actor.participantId !== transfer.debtorId)
				transfer.proofIds = [];
		}
	}
	return {
		accounts: displayed,
		events: (changes?.results ?? []) as DepartureEvent[],
		review,
		statements: ((saved?.results ?? []) as StatementRow[]).map(mapStatement),
	};
}

export function getDepartureDetails(
	actor: MemberActor,
	departure: Departure | null,
	database = getDatabase(),
	now = new Date(),
) {
	return safeDbCall(() => readDepartureDetails(actor, departure, database, now, "page"));
}

/**
 * Keeps what was reviewed as a numbered statement that never changes. It moves no money and closes
 * nothing. Issuing the same review again returns the statement it already produced.
 */
export function issueFinalStatement(
	actor: MemberActor,
	departure: Departure,
	reviewToken: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return safeDbCall(async () => {
		const issued = async () => {
			const row = await database
				.prepare(
					`${STATEMENTS} WHERE d.household_id = ?1 AND d.participant_id = ?4
					   AND f.departure_id = ?5 AND f.review_token = ?6 AND EXISTS (${statementReader(actor)})
					 ORDER BY f.number DESC LIMIT 1`,
				)
				.bind(
					actor.householdId,
					actor.participantId,
					actor.userId,
					departure.participantId,
					departure.id,
					reviewToken,
				)
				.first<StatementRow>();
			return row && ({ kind: "issued", statement: mapStatement(row) } as const);
		};
		const existing = await issued();
		if (existing) return existing;
		const { stamp } = (await database
			.prepare(`SELECT (${STAMP}) AS stamp`)
			.bind(actor.householdId)
			.first<{ stamp: string }>())!;
		const review = (await readDepartureDetails(actor, departure, database, now, "review"))?.review;
		if (review?.kind === "unsupported_currency") return review;
		if (review?.reviewToken !== reviewToken) return { kind: "changed" } as const;
		const at = now.toISOString();
		await ledgerActorBatch(database, actor, at, [
			database
				.prepare(
					`INSERT INTO departure_statements
					 (id, departure_id, number, review_token, snapshot, issued_by, issued_at)
					 SELECT ?2, d.id, 1 + (SELECT COUNT(*) FROM departure_statements f WHERE f.departure_id = d.id),
					        ?3, ?4, m.id, ?5
					 FROM departures d
					 JOIN participants p ON p.id = d.participant_id AND p.joined_at = d.member_since
					 JOIN expense_history_actor a ON a.singleton = 1
					 JOIN participants m ON m.id = a.participant_id
					 WHERE d.id = ?6 AND d.household_id = ?1 AND d.cancelled_at IS NULL
					   AND (m.id = d.participant_id ${actor.former ? "" : "OR m.role = 'admin'"})
					   AND (${STAMP}) = ?7
					   AND NOT EXISTS (SELECT 1 FROM departure_statements f
					     WHERE f.departure_id = d.id AND f.review_token = ?3)`,
				)
				.bind(
					actor.householdId,
					createId(),
					reviewToken,
					JSON.stringify(review.snapshot),
					at,
					departure.id,
					stamp,
				),
		]);
		return (await issued()) ?? ({ kind: "changed" } as const);
	});
}
