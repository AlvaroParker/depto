import { DEFAULT_EXPENSE_KINDS } from "@/lib/const/expense-kinds";
import { TEST_HOUSEHOLD_ID } from "./constants";

const FIXTURE_TIME = "2026-01-01T00:00:00.000Z";

/**
 * Creates a household with the default categories. The primary test household keeps the legacy
 * `kind-<key>` IDs that existing tests reference; other households pass a prefix to stay unique.
 */
export async function insertTestHousehold(
	database: D1Database,
	id: string,
	name: string,
	kindIdPrefix: string,
): Promise<void> {
	await database.batch([
		database
			.prepare("INSERT INTO households (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
			.bind(id, name, FIXTURE_TIME, FIXTURE_TIME),
		...DEFAULT_EXPENSE_KINDS.map((kind, index) =>
			database
				.prepare(
					`INSERT INTO expense_kinds
					 (id, retired_name_key, retired_sort_key, household_id, name, icon_key, sort_order, created_at, updated_at)
					 SELECT ?1, ?1, COALESCE(MAX(retired_sort_key), 0) + 1, ?2, ?3, ?4, ?5, ?6, ?6 FROM expense_kinds`,
				)
				.bind(
					`${kindIdPrefix}kind-${kind.key}`,
					id,
					kind.name,
					kind.iconKey,
					index + 1,
					FIXTURE_TIME,
				),
		),
	]);
}

export interface TestAccountInput {
	disabledAt?: string | null;
	displayName?: string;
	email?: string | null;
	id: string;
	telegramUserId?: string | null;
	username?: string;
}

export function prepareTestAccount(database: D1Database, input: TestAccountInput) {
	return database
		.prepare(
			`INSERT INTO app_users
			 (id, username, password_hash, display_name, email, telegram_user_id, created_at, updated_at, disabled_at)
			 VALUES (?, ?, 'hash', ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			input.id,
			input.username ?? input.id.toLowerCase(),
			input.displayName ?? input.id,
			input.email ?? null,
			input.telegramUserId ?? null,
			FIXTURE_TIME,
			FIXTURE_TIME,
			input.disabledAt ?? null,
		);
}

export interface TestMembershipInput {
	active?: boolean;
	householdId?: string;
	name?: string;
	/** Links an existing account-less fixture participant, or names the new participant. */
	participantId: string;
	role?: "admin" | "member";
	userId: string;
}

/** Links an existing fixture participant to the account, or creates a new membership row. */
export function prepareTestMembership(database: D1Database, input: TestMembershipInput) {
	const householdId = input.householdId ?? TEST_HOUSEHOLD_ID;
	const role = input.role ?? "member";
	const active = input.active === false ? 0 : 1;
	return database
		.prepare(
			`INSERT INTO participants
			 (id, name, slug, sort_order, active, created_at, updated_at, household_id, user_id, role, joined_at)
			 SELECT ?1, ?2, lower(?1), COALESCE(MAX(sort_order), 0) + 1, ?3, ?4, ?4, ?5, ?6, ?7, ?4
			 FROM participants
			 WHERE true
			 ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, role = excluded.role,
			   active = excluded.active, joined_at = excluded.joined_at`,
		)
		.bind(
			input.participantId,
			input.name ?? input.participantId,
			active,
			FIXTURE_TIME,
			householdId,
			input.userId,
			role,
		);
}

export interface TestUserInput extends TestAccountInput {
	householdId?: string;
	participantId: string;
	role?: "admin" | "member";
}

/** Creates an account with one household membership, the common case in integration tests. */
export async function insertTestUser(database: D1Database, input: TestUserInput): Promise<void> {
	await database.batch([
		prepareTestAccount(database, input),
		prepareTestMembership(database, {
			active: !input.disabledAt,
			householdId: input.householdId,
			name: input.displayName,
			participantId: input.participantId,
			role: input.role,
			userId: input.id,
		}),
	]);
}
