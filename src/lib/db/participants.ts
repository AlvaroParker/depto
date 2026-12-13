import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { Participant } from "@/lib/types/participant";
import { participantLabels } from "@/lib/util/participant-names";

/** Labels and departures from one read of the roster, so they always describe the same people. */
export interface ParticipantRoster {
	actors: ReadonlyMap<string, string>;
	inactiveIds: ReadonlySet<string>;
	participants: ReadonlyMap<string, string>;
}

/** Everyone who ever took part in the household, so old values keep their names. */
export async function readParticipantNames(
	database: D1Database,
	householdId: string,
): Promise<ParticipantRoster> {
	return participantRoster(await participantNamesStatement(database, householdId).all());
}

/** Include this in a batch when the records and their labels must come from the same revision. */
export function participantNamesStatement(database: D1Database, householdId: string) {
	return database
		.prepare(
			`SELECT id, name, slug, sort_order AS sortOrder, user_id AS userId, active
			 FROM participants WHERE household_id = ?`,
		)
		.bind(householdId);
}

export function participantRoster(result: D1Result<unknown>): ParticipantRoster {
	const rows = result.results as (Participant & { userId: string | null; active: number })[];
	const { participants, inactiveIds } = participantLabels(
		rows.map((person) => ({ ...person, active: person.active === 1 })),
	);
	const actors = new Map<string, string>();
	for (const { id, userId } of rows) {
		if (userId) actors.set(userId, participants.get(id)!);
	}
	return { actors, inactiveIds, participants };
}

interface ParticipantRow {
	id: string;
	name: string;
	slug: string;
	sort_order: number;
}

export interface ExpenseNotificationRecipient {
	email: string;
	name: string;
	participantId: string;
	shareAmountMinor: number;
}

function mapParticipant(row: ParticipantRow): Participant {
	return { id: row.id, name: row.name, slug: row.slug, sortOrder: row.sort_order };
}

function mapExpenseParticipant(row: ParticipantRow & { active: number }) {
	return { ...mapParticipant(row), active: row.active === 1 };
}

/** Current members of the household, who are the only people available for new splits. */
export async function findActiveParticipants(
	householdId: string,
	database: D1Database = getDatabase(),
): Promise<Result<Participant[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT id, name, slug, sort_order
				 FROM participants
				 WHERE household_id = ? AND active = 1
				 ORDER BY sort_order ASC`,
			)
			.bind(householdId)
			.all<ParticipantRow>();
		return result.results.map(mapParticipant);
	});
}

/**
 * Any participant of the household, including former members. Debts owed to someone who left are
 * still payable, so payment targets use this rather than the current roster.
 */
export async function findHouseholdParticipant(
	householdId: string,
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<Participant | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT id, name, slug, sort_order FROM participants WHERE household_id = ? AND id = ?`,
			)
			.bind(householdId, id)
			.first<ParticipantRow>();
		return row ? mapParticipant(row) : null;
	});
}

/** Current members plus former members who already hold a share of this expense. */
export async function findParticipantsForExpense(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<Result<(Participant & { active: boolean })[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT id, name, slug, sort_order, active
				 FROM participants
				 WHERE household_id = ?1 AND (active = 1 OR EXISTS (
				   SELECT 1 FROM expense_shares s
				   JOIN expenses e ON e.id = s.expense_id AND e.household_id = ?1
				   WHERE s.expense_id = ?2 AND s.participant_id = participants.id
				 ))
				 ORDER BY sort_order ASC`,
			)
			.bind(householdId, expenseId)
			.all<ParticipantRow & { active: number }>();
		return result.results.map(mapExpenseParticipant);
	});
}

export async function findAvailablePayersForExpense(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<Result<(Participant & { active: boolean })[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT id, name, slug, sort_order, active
				 FROM participants
				 WHERE household_id = ?1 AND (active = 1 OR EXISTS (
				   SELECT 1 FROM expenses
				   WHERE id = ?2 AND household_id = ?1 AND paid_by_participant_id = participants.id
				 ))
				 ORDER BY sort_order ASC`,
			)
			.bind(householdId, expenseId)
			.all<ParticipantRow & { active: number }>();
		return result.results.map(mapExpenseParticipant);
	});
}

export async function findExpenseNotificationRecipients(
	householdId: string,
	expenseId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ExpenseNotificationRecipient[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT p.id AS participant_id, p.name, u.email, s.share_amount_minor
				 FROM expense_shares s
				 JOIN expenses e ON e.id = s.expense_id AND e.household_id = ?
				 JOIN participants p ON p.id = s.participant_id AND p.active = 1
				 JOIN app_users u ON u.id = p.user_id AND u.disabled_at IS NULL
				 WHERE s.expense_id = ? AND u.email IS NOT NULL
				 ORDER BY p.sort_order ASC`,
			)
			.bind(householdId, expenseId)
			.all<{
				email: string;
				name: string;
				participant_id: string;
				share_amount_minor: number;
			}>();
		return result.results.map((row) => ({
			email: row.email,
			name: row.name,
			participantId: row.participant_id,
			shareAmountMinor: row.share_amount_minor,
		}));
	});
}
