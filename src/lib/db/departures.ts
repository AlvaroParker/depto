import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { ledgerActorBatch } from "@/lib/db/expense-history";
import { actorParticipantIdSql, formerMembershipSql } from "@/lib/db/membership-sql";
import { safeDbCall } from "@/lib/db/safe-db-call";
import type { FormerActor, MemberActor } from "@/lib/types/actor";
import type {
	Departure,
	DepartureDateInput,
	DepartureEvent,
	FormerHousehold,
} from "@/lib/types/departure";
import { createId } from "@/lib/util/ids";
import { santiagoDay } from "@/lib/util/monthly-statement";

/**
 * The day someone says they left. It never changes access, balances, or anything already recorded:
 * it dates the final statement and prorates the bills that everyone agrees to.
 */

const EARLIEST_DAY = "2000-01-01";
const MAX_DAYS_AHEAD = 366;

// While someone is out, participants.left_at says when their access ended. Returning clears it, so
// the departure keeps a copy. Null means that nobody recorded it.
const DEPARTURE = `SELECT d.id, d.participant_id AS participantId, d.departure_on AS departureOn,
	d.version, d.cancelled_at AS cancelledAt, p.joined_at IS NOT d.member_since AS returned,
	CASE WHEN p.joined_at IS d.member_since THEN COALESCE(p.left_at, h.archived_at)
	     ELSE d.access_ended_at END AS accessEndedAt
	FROM departures d
	JOIN participants p ON p.id = d.participant_id
	JOIN households h ON h.id = d.household_id`;

type DepartureRow = Omit<Departure, "returned"> & { returned: number };

function mapDeparture(row: DepartureRow): Departure {
	return { ...row, returned: Boolean(row.returned) };
}

/** A current member acts on anyone's departure only as an admin. Someone who left, on their own. */
function mayManage(actor: MemberActor, participantIdColumn: string): string {
	return `EXISTS (SELECT 1 FROM expense_history_actor a JOIN participants m ON m.id = a.participant_id
		WHERE a.singleton = 1 AND (a.participant_id = ${participantIdColumn}
			${actor.former ? "" : "OR m.role = 'admin'"}))`;
}

export type DepartureChange =
	| { departure: Departure; kind: "done" }
	/** Someone changed it first. Nothing was written. */
	| { kind: "changed" }
	| { kind: "invalid_date" }
	| { kind: "not_found" };

async function readDeparture(
	database: D1Database,
	householdId: string,
	id: string,
): Promise<Departure | null> {
	const row = await database
		.prepare(`${DEPARTURE} WHERE d.household_id = ? AND d.id = ?`)
		.bind(householdId, id)
		.first<DepartureRow>();
	return row && mapDeparture(row);
}

export function findDeparture(householdId: string, id: string, database = getDatabase()) {
	return safeDbCall(() => readDeparture(database, householdId, id));
}

/** The departure of the person's latest stay, if someone recorded it. */
export function findCurrentDeparture(
	householdId: string,
	participantId: string,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`${DEPARTURE} WHERE d.household_id = ? AND d.participant_id = ?
				   AND d.member_since = p.joined_at AND d.cancelled_at IS NULL`,
			)
			.bind(householdId, participantId)
			.first<DepartureRow>();
		return row && mapDeparture(row);
	});
}

/** Every departure still standing, latest first. Any current member can see them. */
export function listDepartures(householdId: string, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`${DEPARTURE} WHERE d.household_id = ? AND d.cancelled_at IS NULL
				 ORDER BY d.departure_on DESC, d.opened_at DESC`,
			)
			.bind(householdId)
			.all<DepartureRow>();
		return rows.results.map(mapDeparture);
	});
}

export function departureEventsStatement(database: D1Database, departureId: string) {
	return database
		.prepare(
			`SELECT id, action, actor_id AS actorId, occurred_at AS at, before_on AS beforeOn,
				        after_on AS afterOn
				 FROM departure_events WHERE departure_id = ? ORDER BY id DESC`,
		)
		.bind(departureId);
}

export function listDepartureEvents(departureId: string, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await departureEventsStatement(database, departureId).all<DepartureEvent>();
		return rows.results;
	});
}

export interface DeparturePerson {
	active: boolean;
	id: string;
	name: string;
}

/** Everyone who ever joined with an account, so a departure can also be dated after the fact. */
export function listDeparturePeople(householdId: string, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT id, name, active FROM participants
				 WHERE household_id = ? AND user_id IS NOT NULL AND joined_at IS NOT NULL
				 ORDER BY active DESC, sort_order, id`,
			)
			.bind(householdId)
			.all<Omit<DeparturePerson, "active"> & { active: number }>();
		return rows.results.map((row) => ({
			...row,
			active: Boolean(row.active),
		}));
	});
}

/** Someone may have left before joining Depto, so joined_at sets no limit. This catches typos. */
function isValidDay(departureOn: string, now: Date): boolean {
	const latest = santiagoDay(new Date(now.getTime() + MAX_DAYS_AHEAD * 86_400_000));
	return departureOn >= EARLIEST_DAY && departureOn <= latest;
}

/**
 * States the last day someone lived in the household, or corrects it. `version` is null the first
 * time. Correcting it leaves the proposals that used the previous day without effect.
 */
export function setDepartureDay(
	actor: MemberActor,
	input: DepartureDateInput & { participantId: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return safeDbCall(async (): Promise<DepartureChange> => {
		const person = await database
			.prepare(
				`SELECT p.joined_at AS joinedAt, d.id AS departureId, d.departure_on AS departureOn, d.version
				 FROM participants p
				 LEFT JOIN departures d ON d.participant_id = p.id AND d.member_since = p.joined_at
				   AND d.cancelled_at IS NULL
				 JOIN participants m ON m.id=(${actorParticipantIdSql(actor, "?1", "?3")})
				 WHERE p.household_id = ?1 AND p.id = ?2 AND p.user_id IS NOT NULL AND p.joined_at IS NOT NULL
				   AND m.id=?4 AND (m.id=p.id ${actor.former ? "" : "OR m.role='admin'"})`,
			)
			.bind(actor.householdId, input.participantId, actor.userId, actor.participantId)
			.first<{
				departureId: string | null;
				departureOn: string | null;
				joinedAt: string;
				version: number | null;
			}>();
		if (!person) return { kind: "not_found" };
		if (!isValidDay(input.departureOn, now)) return { kind: "invalid_date" };
		// Versions start at one for every stay, including a replacement after cancellation.
		if (input.version !== null && (!input.departureId || input.departureId !== person.departureId))
			return { kind: "changed" };
		if (input.version === null && input.departureId) return { kind: "changed" };
		const done = async (id: string): Promise<DepartureChange> => {
			const departure = await readDeparture(database, actor.householdId, id);
			if (!departure) return { kind: "not_found" };
			return departure.returned ||
				departure.cancelledAt ||
				departure.departureOn !== input.departureOn
				? { kind: "changed" }
				: { departure, kind: "done" };
		};
		// Stating the same day again changes nothing, so a lost answer can be retried.
		if (person.departureId && person.departureOn === input.departureOn)
			return done(person.departureId);
		if (person.version !== input.version) return { kind: "changed" };

		const at = now.toISOString();
		const id = person.departureId ?? createId();
		const write = person.departureId
			? database
					.prepare(
						`UPDATE departures SET departure_on = ?1, version = version + 1, updated_at = ?2
						 WHERE id = ?3 AND version = ?4 AND cancelled_at IS NULL
						   AND EXISTS (SELECT 1 FROM participants p WHERE p.id=departures.participant_id
						     AND p.household_id=departures.household_id AND p.joined_at=departures.member_since)
						   AND ${mayManage(actor, "departures.participant_id")} RETURNING id`,
					)
					.bind(input.departureOn, at, id, input.version)
			: database
					.prepare(
						`INSERT INTO departures
						 (id, household_id, participant_id, member_since, departure_on, opened_by, opened_at, updated_at)
						 SELECT ?1, ?2, p.id, p.joined_at, ?3, a.participant_id, ?4, ?4
						 FROM participants p JOIN expense_history_actor a ON a.singleton = 1
						 WHERE p.id = ?5 AND p.household_id = ?2 AND p.user_id IS NOT NULL
						   AND p.joined_at = ?6 AND ${mayManage(actor, "p.id")} RETURNING id`,
					)
					.bind(id, actor.householdId, input.departureOn, at, input.participantId, person.joinedAt);
		try {
			const [written] = await ledgerActorBatch(database, actor, at, [
				write,
				recordEvent(database, {
					action: person.departureId ? "date_changed" : "opened",
					afterOn: input.departureOn,
					at,
					beforeOn: person.departureOn,
					departureId: id,
				}),
			]);
			// The same day may have won a race. Re-read this exact departure before replying.
			return written.results.length || person.departureId ? done(id) : { kind: "not_found" };
		} catch (cause) {
			// Two people stated a day at the same time, or the stay ended meanwhile.
			if (/UNIQUE constraint failed: departures|departure_changed/.test(String(cause)))
				return { kind: "changed" };
			throw cause;
		}
	});
}

/** Must immediately follow the write it describes: it records nothing if that write did nothing. */
function recordEvent(
	database: D1Database,
	event: {
		action: DepartureEvent["action"];
		afterOn: string | null;
		at: string;
		beforeOn: string | null;
		departureId: string;
	},
) {
	return database
		.prepare(
			`INSERT INTO departure_events (departure_id, actor_id, occurred_at, action, before_on, after_on)
			 SELECT ?1, participant_id, ?2, ?3, ?4, ?5 FROM expense_history_actor
			 WHERE singleton = 1 AND changes() > 0`,
		)
		.bind(event.departureId, event.at, event.action, event.beforeOn, event.afterOn);
}

/**
 * The person is staying after all. It only makes sense while they still have access, and nothing
 * that was already agreed or issued goes away.
 */
export function cancelDeparture(
	actor: MemberActor,
	input: { departureId: string; version: number },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return safeDbCall(async (): Promise<DepartureChange> => {
		const before = await readDeparture(database, actor.householdId, input.departureId);
		if (!before || actor.former) return { kind: "not_found" };
		if (before.cancelledAt) return { departure: before, kind: "done" };
		const at = now.toISOString();
		const [cancelled] = await ledgerActorBatch(database, actor, at, [
			database
				.prepare(
					`UPDATE departures SET cancelled_at = ?1, updated_at = ?1, version = version + 1,
					   cancelled_by = (SELECT participant_id FROM expense_history_actor WHERE singleton = 1)
					 WHERE id = ?2 AND version = ?3 AND cancelled_at IS NULL
					   AND ${mayManage(actor, "departures.participant_id")}
					   AND EXISTS (SELECT 1 FROM participants p WHERE p.id = departures.participant_id
					     AND p.active = 1 AND p.joined_at = departures.member_since)
					 RETURNING id`,
				)
				.bind(at, input.departureId, input.version),
			recordEvent(database, {
				action: "cancelled",
				afterOn: null,
				at,
				beforeOn: before.departureOn,
				departureId: input.departureId,
			}),
		]);
		const departure = await readDeparture(database, actor.householdId, input.departureId);
		if (!departure) return { kind: "not_found" };
		return cancelled.results.length || departure.cancelledAt
			? { departure, kind: "done" }
			: { kind: "changed" };
	});
}

/** Parts that someone has not answered yet. */
const WAITING = `departure_charge_parts w
	JOIN departure_charges c ON c.id = w.charge_id AND c.closed_at IS NULL AND c.applied_at IS NULL
	JOIN departures d ON d.id = c.departure_id AND d.cancelled_at IS NULL
	  AND (c.departure_version IS NULL OR c.departure_version = d.version)`;

/** The departures with a proposal that this person has not answered. */
export function listWaitingDepartures(participantId: string, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT DISTINCT d.id, leaver.name, leaver.id AS participantId FROM ${WAITING}
				 JOIN participants leaver ON leaver.id = d.participant_id
				 WHERE w.participant_id = ? AND w.agreed_at IS NULL
				 ORDER BY leaver.name`,
			)
			.bind(participantId)
			.all<{ id: string; name: string; participantId: string }>();
		return rows.results;
	});
}

/**
 * Households the account no longer has access to, whether it left, was removed, or the household
 * closed. Only their name and the person's own pending answers are shown.
 */
export function listFormerHouseholds(userId: string, database = getDatabase()) {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT p.id AS participantId, h.name AS householdName,
				        COALESCE(p.left_at, h.archived_at) AS accessEndedAt,
				        (SELECT COUNT(*) FROM ${WAITING}
				         WHERE w.participant_id = p.id AND w.agreed_at IS NULL)
				        + (SELECT COUNT(*) FROM settlement_participants a
				           JOIN settlements s ON s.id = a.settlement_id AND s.kind = 'reversal'
				             AND s.closed_at IS NULL AND s.applied_at IS NULL
				           WHERE a.participant_id = p.id AND a.agreed_at IS NULL AND NOT EXISTS (
				             SELECT 1 FROM settlement_blockers b WHERE b.settlement_id = s.id))
				        + (SELECT COUNT(*) FROM pending_redirects d WHERE d.payer_id=p.id) AS waitingCount
				 FROM participants p JOIN households h ON h.id = p.household_id
				 WHERE p.user_id = ? AND ${formerMembershipSql("p")}
				 ORDER BY accessEndedAt DESC, p.id`,
			)
			.bind(userId)
			.all<FormerHousehold>();
		return rows.results;
	});
}

/** Resolves the account's own ended membership. Anyone else's reads exactly like a missing one. */
export function findFormerActor(userId: string, participantId: string, database = getDatabase()) {
	return safeDbCall(async (): Promise<FormerActor | null> => {
		const row = await database
			.prepare(
				`SELECT p.household_id AS householdId, h.name AS householdName,
				        COALESCE(p.left_at, h.archived_at) AS accessEndedAt
				 FROM participants p JOIN households h ON h.id = p.household_id
				 WHERE p.id = ? AND p.user_id = ? AND ${formerMembershipSql("p")}`,
			)
			.bind(participantId, userId)
			.first<Pick<FormerActor, "accessEndedAt" | "householdId" | "householdName">>();
		return row && { ...row, former: true, participantId, userId };
	});
}
