import "server-only";

import { billTermsChanged, followReplacedCharge, linkAppliedCharge } from "@/lib/db/bill-links";
import { getDatabase } from "@/lib/db/bindings";
import { ledgerActorBatch } from "@/lib/db/expense-history";
import { applyPaymentCredit } from "@/lib/db/payment-credit";
import { safeDbCall } from "@/lib/db/safe-db-call";
import { getAccounts } from "@/lib/db/departure-accounts";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { MemberActor } from "@/lib/types/actor";
import type { ChargeAnswer, ChargeInput } from "@/lib/types/departure";
import { type BillProration, prorateBill, withCreditor } from "@/lib/util/departure";
import { formatExpenseDate } from "@/lib/util/format";
import { createId } from "@/lib/util/ids";
import { santiagoDay } from "@/lib/util/monthly-statement";

/**
 * Bills of the last period and adjustments, proposed by one person and agreed by everyone with a
 * part in them.
 *
 * A proposal never counts as debt. The last agreement creates an ordinary expense in the same
 * transaction, and from then on only the ledger says what is owed. The database checks again who
 * agrees, to which terms, and that the expense matches them exactly.
 */

export type ChargeChange =
	| { chargeId: string; kind: "done"; replayed: boolean }
	/** The terms, the departure day, or the proposal changed. Nothing was written. */
	| { kind: "changed" }
	/** The same key was already used for something else. */
	| { kind: "conflict" }
	| { kind: "invalid"; message: string }
	| { kind: "not_found" };

interface Terms {
	creditorId: string | null;
	departureOn: string | null;
	expenseOn: string | null;
	kindId: string | null;
	parts: { amountMinor: number; participantId: string }[];
	periodEnd: string | null;
	periodStart: string | null;
	proration: BillProration | null;
	totalMinor: number | null;
}

const invalid = (message: string) => ({ kind: "invalid", message }) as const;

const wasChanged = (cause: unknown) =>
	/departure_changed|UNIQUE constraint failed: departure_charges|household_bills\.revision/.test(
		String(cause),
	);

/** Works out the parts from the request, or says why they cannot be proposed. */
function resolveTerms(
	input: ChargeInput,
	departure: { departureOn: string; participantId: string },
	kindId: string,
): Terms | Extract<ChargeChange, { kind: "changed" | "invalid" }> {
	if (input.kind === "adjustment") {
		if (![input.creditorId, input.debtorId].includes(departure.participantId))
			return invalid("El ajuste debe incluir a la persona que sale.");
		return {
			creditorId: input.creditorId,
			departureOn: null,
			expenseOn: null,
			kindId,
			parts: [
				{ amountMinor: input.amountMinor, participantId: input.debtorId },
				{ amountMinor: 0, participantId: input.creditorId },
			],
			periodEnd: null,
			periodStart: null,
			proration: null,
			totalMinor: input.amountMinor,
		};
	}
	const { periodEnd, periodStart } = input;
	const pending = {
		creditorId: input.creditorId ?? null,
		departureOn: null,
		expenseOn: null,
		kindId: null,
		parts: [],
		periodEnd,
		periodStart,
		proration: null,
		totalMinor: null,
	};
	if (input.kind === "expected") return pending;
	if (input.othersIds.includes(departure.participantId))
		return invalid("La persona que sale ya está incluida.");
	const proration = prorateBill({
		departingId: departure.participantId,
		departureOn: departure.departureOn,
		othersIds: input.othersIds,
		periodEnd,
		periodStart,
		totalMinor: input.totalMinor,
	});
	if (!proration)
		return invalid(
			"La persona ya no vivía en la casa durante ese periodo. No hay días que cobrar.",
		);
	const parts = withCreditor(proration.parts, input.creditorId);
	const reviewed = new Map(input.parts.map((part) => [part.participantId, part.amountMinor]));
	if (
		input.parts.length !== parts.length ||
		reviewed.size !== parts.length ||
		parts.some(({ amountMinor, participantId }) => reviewed.get(participantId) !== amountMinor)
	)
		return { kind: "changed" };
	if (parts.every((part) => part.participantId === input.creditorId || part.amountMinor === 0))
		return invalid("Con ese monto nadie queda debiendo. Revisa el total.");
	return {
		...pending,
		creditorId: input.creditorId,
		departureOn: departure.departureOn,
		expenseOn: input.expenseOn,
		kindId: input.kindId ?? kindId,
		parts,
		proration,
		totalMinor: input.totalMinor,
	};
}

/**
 * Proposes a bill or an adjustment. Whoever proposes and has a part agrees by proposing. Correcting
 * a proposal closes it and starts the agreement again. The request key makes a retry return the
 * original proposal.
 *
 * `attach` adds the writes of whoever asked for the proposal, such as a monthly bill, to the same
 * transaction. It returns null when that changed meanwhile, and then nothing is proposed.
 */
export function proposeCharge(
	actor: MemberActor,
	departureId: string,
	input: ChargeInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	attach?: (chargeId: string) => Promise<D1PreparedStatement[] | null>,
) {
	return safeDbCall(async (): Promise<ChargeChange> => {
		const requestHash = await sha256Base64Url(JSON.stringify([departureId, input]));
		const replay = async (): Promise<ChargeChange | null> => {
			const row = await database
				.prepare(
					`SELECT c.id, c.request_hash AS hash FROM departure_charges c
					 JOIN departures d ON d.id = c.departure_id
					 WHERE c.proposed_by = ? AND c.request_key = ? AND d.household_id = ?`,
				)
				.bind(actor.participantId, input.requestKey, actor.householdId)
				.first<{ hash: string; id: string }>();
			if (!row) return null;
			return row.hash === requestHash
				? { chargeId: row.id, kind: "done", replayed: true }
				: { kind: "conflict" };
		};
		const existing = await replay();
		if (existing) return existing;

		const departure = await database
			.prepare(
				`SELECT d.departure_on AS departureOn, d.version, d.participant_id AS participantId,
				        (SELECT k.id FROM expense_kinds k WHERE k.household_id = d.household_id
				         ORDER BY k.icon_key = 'other' DESC, k.sort_order DESC LIMIT 1) AS kindId
				 FROM departures d WHERE d.id = ? AND d.household_id = ? AND d.cancelled_at IS NULL`,
			)
			.bind(departureId, actor.householdId)
			.first<{ departureOn: string; version: number; kindId: string; participantId: string }>();
		if (!departure || (actor.former && departure.participantId !== actor.participantId))
			return { kind: "not_found" };
		const terms = resolveTerms(input, departure, departure.kindId);
		if ("kind" in terms) return terms;

		const involved = new Set(terms.parts.map(({ participantId }) => participantId));
		if (terms.creditorId) involved.add(terms.creditorId);
		const allowed = actor.former
			? (await getAccounts(actor, database)).unwrap()?.people
			: await agreeable(database, actor.householdId);
		// They returned, or their account was disabled, after the request was authorized.
		if (!allowed) return { kind: "not_found" };
		const able = new Set(allowed.filter(({ canAgree }) => canAgree).map(({ id }) => id));
		if ([...involved].some((id) => !able.has(id)))
			return invalid("Alguna de esas personas no puede confirmar en Depto. Revisa la selección.");

		const id = createId();
		const at = now.toISOString();
		const attached = attach ? await attach(id) : [];
		if (!attached) return (await replay()) ?? { kind: "changed" };
		const statements = [
			database
				.prepare(
					`INSERT INTO departure_charges
					 (id, departure_id, kind, label, creditor_id, total_minor, period_start, period_end,
					  departure_on, departure_version, days_present, days_total, people_count, expense_on, kind_id,
					  proposed_by, proposed_at, request_key, request_hash, replaces_id)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					id,
					departureId,
					input.kind === "adjustment" ? "adjustment" : "bill",
					input.label,
					terms.creditorId,
					terms.totalMinor,
					terms.periodStart,
					terms.periodEnd,
					terms.departureOn,
					terms.departureOn ? departure.version : null,
					terms.proration?.daysPresent ?? null,
					terms.proration?.daysTotal ?? null,
					terms.proration?.peopleCount ?? null,
					terms.expenseOn,
					terms.kindId,
					actor.participantId,
					at,
					input.requestKey,
					requestHash,
					input.replacesId ?? null,
				),
			database
				.prepare(
					`INSERT INTO departure_charge_parts (charge_id, participant_id, amount_minor)
					 SELECT ?, value ->> 'participantId', value ->> 'amountMinor' FROM json_each(?)`,
				)
				.bind(id, JSON.stringify(terms.parts)),
			prepareAgreement(database, id, actor, at),
			...attached,
		];
		if (input.replacesId) {
			statements.unshift(prepareClose(database, input.replacesId, actor, "replaced", at));
			statements.push(
				followReplacedCharge(database, input.replacesId, id, { at, userId: actor.userId }),
			);
		}
		try {
			await ledgerActorBatch(database, actor, at, statements);
		} catch (cause) {
			if (!wasChanged(cause)) throw cause;
			return (await replay()) ?? { kind: "changed" };
		}
		return { chargeId: id, kind: "done", replayed: false };
	});
}

async function agreeable(database: D1Database, householdId: string) {
	const rows = await database
		.prepare(
			`SELECT p.id, 1 AS canAgree FROM participants p
			 JOIN app_users u ON u.id = p.user_id AND u.disabled_at IS NULL WHERE p.household_id = ?`,
		)
		.bind(householdId)
		.all<{ canAgree: number; id: string }>();
	return rows.results;
}

function prepareAgreement(database: D1Database, chargeId: string, actor: MemberActor, at: string) {
	return database
		.prepare(
			`UPDATE departure_charge_parts SET agreed_at = ?
			 WHERE charge_id = ? AND participant_id = ? AND agreed_at IS NULL
			   AND NOT EXISTS (SELECT 1 FROM departure_charges c
			     WHERE c.id = departure_charge_parts.charge_id AND ${billTermsChanged})
			 RETURNING participant_id`,
		)
		.bind(at, chargeId, actor.participantId);
}

/**
 * Anyone with a part, or with the departure, can stop a proposal. Members can also clear a bill
 * without an amount, which involves nobody yet.
 */
function prepareClose(
	database: D1Database,
	chargeId: string,
	actor: MemberActor,
	reason: "declined" | "replaced" | "withdrawn",
	at: string,
) {
	return database
		.prepare(
			`UPDATE departure_charges SET closed_at = ?1, closed_by = ?2, close_reason = ?3
			 WHERE id = ?4 AND closed_at IS NULL AND applied_at IS NULL
			   AND EXISTS (SELECT 1 FROM departures d WHERE d.id = departure_id AND d.household_id = ?5
			     AND (d.participant_id = ?2 OR proposed_by = ?2 OR creditor_id = ?2
			       ${actor.former ? "" : "OR total_minor IS NULL"}
			       OR EXISTS (SELECT 1 FROM departure_charge_parts p
			         WHERE p.charge_id = departure_charges.id AND p.participant_id = ?2)))
			 RETURNING id`,
		)
		.bind(at, actor.participantId, reason, chargeId, actor.householdId);
}

interface ChargeRow {
	agreedAt: string | null;
	closedAt: string | null;
	daysPresent: number | null;
	daysTotal: number | null;
	departingName: string;
	hasPart: number;
	kind: "bill" | "adjustment";
	peopleCount: number | null;
	periodEnd: string | null;
	periodStart: string | null;
	proposedBy: string;
}

function describe(charge: ChargeRow): string {
	if (charge.kind === "adjustment")
		return `Ajuste acordado en la salida de ${charge.departingName}.`;
	const period = `${formatExpenseDate(charge.periodStart!)} al ${formatExpenseDate(charge.periodEnd!)}`;
	return (
		`Acordado en la salida de ${charge.departingName}: ${charge.daysPresent} de ` +
		`${charge.daysTotal} días, entre ${charge.peopleCount} personas. Periodo del ${period}.`
	);
}

/**
 * Agrees to a proposal or stops it. Both only speak for whoever is acting. When nobody else is
 * missing, agreeing also creates the expense, so a proposal is never half applied.
 */
export function answerCharge(
	actor: MemberActor,
	chargeId: string,
	answer: ChargeAnswer,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return safeDbCall(async (): Promise<ChargeChange> => {
		const read = () =>
			database
				.prepare(
					`SELECT c.kind, c.proposed_by AS proposedBy, c.closed_at AS closedAt,
					        c.days_present AS daysPresent, c.days_total AS daysTotal, c.people_count AS peopleCount,
					        c.period_start AS periodStart, c.period_end AS periodEnd, leaver.name AS departingName,
					        mine.participant_id IS NOT NULL AS hasPart, mine.agreed_at AS agreedAt
					 FROM departure_charges c JOIN departures d ON d.id = c.departure_id
					 JOIN participants leaver ON leaver.id = d.participant_id
					 LEFT JOIN departure_charge_parts mine ON mine.charge_id = c.id AND mine.participant_id = ?3
					 WHERE c.id = ?1 AND d.household_id = ?2
					   ${actor.former ? "AND (d.participant_id = ?3 OR mine.participant_id IS NOT NULL)" : ""}`,
				)
				.bind(chargeId, actor.householdId, actor.participantId)
				.first<ChargeRow>();
		const charge = await read();
		if (!charge) return { kind: "not_found" };
		const at = now.toISOString();
		const replayed = { chargeId, kind: "done", replayed: true } as const;

		if (answer === "decline") {
			if (charge.closedAt) return replayed;
			const reason = charge.proposedBy === actor.participantId ? "withdrawn" : "declined";
			const [closed] = await ledgerActorBatch(database, actor, at, [
				prepareClose(database, chargeId, actor, reason, at),
			]);
			if (closed.results.length) return { ...replayed, replayed: false };
			return (await read())?.closedAt ? replayed : { kind: "changed" };
		}

		if (!charge.hasPart) return { kind: "not_found" };
		if (charge.closedAt) return { kind: "changed" };
		if (charge.agreedAt) return replayed;
		const expenseId = createId();
		try {
			const [agreement] = await ledgerActorBatch(database, actor, at, [
				prepareAgreement(database, chargeId, actor, at),
				database
					.prepare(
						`INSERT INTO expenses
						 (id, household_id, name, description, amount_minor, currency, expense_date, kind_id,
						  split_mode, paid_by_participant_id, created_by_user_id, created_at, updated_at)
						 SELECT ?1, d.household_id, c.label, ?2, c.total_minor, 'CLP', COALESCE(c.expense_on, ?3),
						        c.kind_id, 'custom', c.creditor_id, ?4, ?5, ?5
						 FROM departure_charges c JOIN departures d ON d.id = c.departure_id
						 WHERE c.id = ?6 AND c.applied_at IS NULL AND c.closed_at IS NULL AND NOT EXISTS (
						   SELECT 1 FROM departure_charge_parts p WHERE p.charge_id = c.id AND p.agreed_at IS NULL)`,
					)
					.bind(expenseId, describe(charge), santiagoDay(now), actor.userId, at, chargeId),
				database
					.prepare(
						`INSERT INTO expense_shares
						 (id, expense_id, participant_id, share_amount_minor, status, paid_to_participant_id,
						  created_at, updated_at)
						 SELECT e.id || ':' || p.participant_id, e.id, p.participant_id, p.amount_minor,
						        CASE WHEN p.participant_id = e.paid_by_participant_id THEN 'settled' ELSE 'pending' END,
						        NULLIF(e.paid_by_participant_id, p.participant_id), ?3, ?3
						 FROM expenses e JOIN departure_charge_parts p ON p.charge_id = ?2 WHERE e.id = ?1`,
					)
					.bind(expenseId, chargeId, at),
				// The generated ID only has shares on the final agreement. The same ledger
				// writes as an ordinary purchase apply existing credit exactly once.
				...applyPaymentCredit(database, expenseId, at, actor.userId, { kind: "create" }),
				database
					.prepare(
						`UPDATE departure_charges SET applied_at = ?1, expense_id = ?2
						 WHERE id = ?3 AND EXISTS (SELECT 1 FROM expenses WHERE id = ?2)`,
					)
					.bind(at, expenseId, chargeId),
				linkAppliedCharge(database, chargeId, expenseId, { at, userId: actor.userId }),
			]);
			if (agreement.results.length) return { ...replayed, replayed: false };
		} catch (cause) {
			if (!wasChanged(cause)) throw cause;
			return { kind: "changed" };
		}
		const after = await read();
		return after?.agreedAt && !after.closedAt ? replayed : { kind: "changed" };
	});
}
