import "server-only";

import type { Result } from "ts-results";
import { DEFAULT_EXPENSE_KINDS } from "@/lib/const/expense-kinds";
import { isHouseholdRole, type HouseholdRole } from "@/lib/const/roles";
import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql, activeMembershipSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import {
	findAccountConflict,
	normalizeEmail,
	normalizeUsername,
	prepareAccountInsert,
	type AccountConflict,
} from "@/lib/db/users";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import type { BankAccountType, ParticipantBankAccount } from "@/lib/types/bank-account";
import type {
	CreatedHouseholdInvitation,
	HouseholdInvitationSummary,
	HouseholdMembership,
	HouseholdSummary,
	InvitationPreview,
} from "@/lib/types/household";
import type {
	AccountInput,
	BootstrapInput,
	CreateManagedUserInput,
	ManagedUser,
	UpdateManagedUserInput,
} from "@/lib/types/user";
import { createId } from "@/lib/util/ids";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;

// SQLite reports trigger aborts only through the error message.
function isLastAdminViolation(cause: unknown): boolean {
	const text =
		cause instanceof Error ? `${cause.message} ${String(cause.cause ?? "")}` : String(cause);
	return text.includes("last_active_admin");
}

interface MembershipRow {
	household_id: string;
	household_name: string;
	participant_id: string;
	role: string;
}

function mapMembership(row: MembershipRow): HouseholdMembership {
	if (!isHouseholdRole(row.role)) throw new Error(`Unknown household role: ${row.role}`);
	return {
		householdId: row.household_id,
		householdName: row.household_name,
		participantId: row.participant_id,
		role: row.role,
	};
}

const ACTIVE_MEMBERSHIP_SELECT = `
	SELECT h.id AS household_id, h.name AS household_name, p.id AS participant_id, p.role
	FROM participants p
	JOIN households h ON h.id = p.household_id
	WHERE p.user_id = ? AND ${activeMembershipSql("p")}`;

async function readMembership(
	database: D1Database,
	userId: string,
	householdId: string,
): Promise<HouseholdMembership | null> {
	const row = await database
		.prepare(`${ACTIVE_MEMBERSHIP_SELECT} AND p.household_id = ?`)
		.bind(userId, householdId)
		.first<MembershipRow>();
	return row ? mapMembership(row) : null;
}

export async function listActiveMemberships(
	userId: string,
	database: D1Database = getDatabase(),
): Promise<Result<HouseholdMembership[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(`${ACTIVE_MEMBERSHIP_SELECT} ORDER BY lower(h.name), h.id`)
			.bind(userId)
			.all<MembershipRow>();
		return result.results.map(mapMembership);
	});
}

export async function findActiveMembership(
	userId: string,
	householdId: string,
	database: D1Database = getDatabase(),
): Promise<Result<HouseholdMembership | null, DbError>> {
	return safeDbCall(() => readMembership(database, userId, householdId));
}

/** Inserts or revives the account's membership. A rejoining account keeps its old participant. */
function prepareMembershipUpsert(
	database: D1Database,
	input: { householdId: string; name: string; role: HouseholdRole; userId: string },
	timestamp: string,
	condition = "1 = 1",
	conditionBindings: unknown[] = [],
): D1PreparedStatement {
	const participantId = createId();
	return database
		.prepare(
			`INSERT INTO participants
			 (id, name, slug, sort_order, active, created_at, updated_at, household_id, user_id, role, joined_at)
			 SELECT ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM participants), 1, ?, ?, ?, ?, ?, ?
			 WHERE EXISTS (SELECT 1 FROM app_users WHERE id = ? AND disabled_at IS NULL)
			   AND EXISTS (SELECT 1 FROM households WHERE id = ? AND archived_at IS NULL)
			   AND ${condition}
			 ON CONFLICT(household_id, user_id) WHERE user_id IS NOT NULL DO UPDATE SET
			   active = 1,
			   left_at = NULL,
			   role = CASE WHEN participants.active = 1 THEN participants.role ELSE excluded.role END,
			   joined_at = CASE WHEN participants.active = 1 THEN participants.joined_at ELSE excluded.joined_at END,
			   name = excluded.name,
			   updated_at = excluded.updated_at`,
		)
		.bind(
			participantId,
			input.name.trim(),
			`member-${participantId}`,
			timestamp,
			timestamp,
			input.householdId,
			input.userId,
			input.role,
			timestamp,
			input.userId,
			input.householdId,
			...conditionBindings,
		);
}

/**
 * Ends a batch that created an account: if no membership was created with it (a lost race or a
 * closed household), the account is removed in the same transaction so no login is left behind.
 */
function prepareOrphanAccountCleanup(database: D1Database, userId: string): D1PreparedStatement {
	return database
		.prepare(
			"DELETE FROM app_users WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM participants WHERE user_id = ?1)",
		)
		.bind(userId);
}

function prepareDefaultKinds(
	database: D1Database,
	householdId: string,
	timestamp: string,
): D1PreparedStatement[] {
	return DEFAULT_EXPENSE_KINDS.map((kind, index) => {
		const id = createId();
		return database
			.prepare(
				`INSERT INTO expense_kinds
				 (id, retired_name_key, retired_sort_key, household_id, name, icon_key, sort_order, created_at, updated_at)
				 SELECT ?1, ?1, (SELECT COALESCE(MAX(retired_sort_key), 0) + 1 FROM expense_kinds),
				        ?2, ?3, ?4, ?5, ?6, ?6
				 WHERE EXISTS (SELECT 1 FROM households WHERE id = ?2)`,
			)
			.bind(id, householdId, kind.name, kind.iconKey, index + 1, timestamp);
	});
}

type BootstrapOutcome =
	| { kind: "created"; householdId: string; userId: string }
	| { kind: "already_completed" }
	| { kind: AccountConflict };

/**
 * Creates the first account and makes it the admin of a household, in one transaction that only
 * succeeds on an installation without accounts. A legacy installation that has data but never
 * finished setup already has an unclaimed household; the first account adopts it.
 */
export async function bootstrapInstallation(
	input: BootstrapInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<BootstrapOutcome, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const account = await prepareAccountInsert(input, database, now, { onlyIfEmpty: true });
		const unclaimed = await database
			.prepare(
				`SELECT id, EXISTS (SELECT 1 FROM expense_kinds WHERE household_id = households.id) AS has_kinds
				 FROM households
				 WHERE archived_at IS NULL
				   AND NOT EXISTS (
				     SELECT 1 FROM participants WHERE household_id = households.id AND user_id IS NOT NULL
				   )
				 ORDER BY created_at LIMIT 1`,
			)
			.first<{ has_kinds: number; id: string }>();
		const householdId = unclaimed?.id ?? createId();
		const [inserted] = await database.batch([
			account.insert,
			database
				.prepare(
					`INSERT INTO households (id, name, created_by_user_id, created_at, updated_at)
					 SELECT ?1, ?2, ?3, ?4, ?4 WHERE EXISTS (SELECT 1 FROM app_users WHERE id = ?3)
					 ON CONFLICT(id) DO UPDATE SET name = excluded.name,
					   created_by_user_id = excluded.created_by_user_id, updated_at = excluded.updated_at`,
				)
				.bind(householdId, input.householdName.trim(), account.id, timestamp),
			prepareMembershipUpsert(
				database,
				{ householdId, name: account.displayName, role: "admin", userId: account.id },
				timestamp,
			),
			...(unclaimed?.has_kinds ? [] : prepareDefaultKinds(database, householdId, timestamp)),
		]);
		if (inserted.meta.changes === 0) return { kind: "already_completed" };
		return { householdId, kind: "created", userId: account.id };
	});
}

/** Any signed-in account can start a household; its creator becomes the first admin. */
export async function createHousehold(
	input: { displayName: string; name: string; userId: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdMembership, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const householdId = createId();
		await database.batch([
			database
				.prepare(
					`INSERT INTO households (id, name, created_by_user_id, created_at, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?4)`,
				)
				.bind(householdId, input.name.trim(), input.userId, timestamp),
			prepareMembershipUpsert(
				database,
				{ householdId, name: input.displayName, role: "admin", userId: input.userId },
				timestamp,
			),
			...prepareDefaultKinds(database, householdId, timestamp),
		]);
		const membership = await readMembership(database, input.userId, householdId);
		if (!membership) throw new Error("Created household could not be read.");
		return membership;
	});
}

export async function renameHousehold(
	householdId: string,
	adminUserId: string,
	name: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdSummary | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`UPDATE households SET name = ?3, updated_at = ?4
				 WHERE id = ?1 AND archived_at IS NULL AND ${activeAdminSql("?1", "?2")}
				 RETURNING id, name`,
			)
			.bind(householdId, adminUserId, name.trim(), now.toISOString())
			.first<HouseholdSummary>();
		return row ?? null;
	});
}

interface ManagedUserRow {
	bank_account_number: string | null;
	bank_account_type: BankAccountType | null;
	bank_created_at: string | null;
	bank_name: string | null;
	bank_rut: string | null;
	bank_updated_at: string | null;
	can_edit_account: number;
	created_at: string;
	display_name: string;
	email: string | null;
	id: string;
	participant_id: string;
	role: string;
	username: string;
}

// An admin may change another account's name and email only when they administer every household
// that account belongs to; otherwise one household could rewrite a profile used elsewhere.
// Usernames and passwords always belong to the account owner. Binds ?1 viewer and the target id.
function canEditAccountSql(targetColumn: string): string {
	return `(${targetColumn} = ?1 OR NOT EXISTS (
		SELECT 1 FROM participants elsewhere
		WHERE elsewhere.user_id = ${targetColumn} AND elsewhere.active = 1
		  AND NOT EXISTS (
		    SELECT 1 FROM participants viewer
		    WHERE viewer.household_id = elsewhere.household_id AND viewer.user_id = ?1
		      AND viewer.role = 'admin' AND viewer.active = 1
		  )
	))`;
}

const MANAGED_USER_SELECT = `
	SELECT u.id, u.username, u.display_name, u.email, u.created_at,
	       p.id AS participant_id, p.role, ${canEditAccountSql("u.id")} AS can_edit_account,
	       b.rut AS bank_rut, b.account_type AS bank_account_type,
	       b.account_number AS bank_account_number, b.bank_name AS bank_name,
	       b.created_at AS bank_created_at, b.updated_at AS bank_updated_at
	FROM participants p
	JOIN app_users u ON u.id = p.user_id AND u.disabled_at IS NULL
	LEFT JOIN participant_bank_accounts b ON b.participant_id = p.id
	WHERE p.household_id = ?2 AND p.active = 1`;

function mapManagedUser(row: ManagedUserRow): ManagedUser {
	if (!isHouseholdRole(row.role)) throw new Error(`Unknown household role: ${row.role}`);
	const bankAccount: ParticipantBankAccount | null =
		row.bank_rut &&
		row.bank_account_type &&
		row.bank_account_number &&
		row.bank_name &&
		row.bank_created_at &&
		row.bank_updated_at
			? {
					accountNumber: row.bank_account_number,
					accountType: row.bank_account_type,
					bankName: row.bank_name,
					createdAt: row.bank_created_at,
					participantId: row.participant_id,
					rut: row.bank_rut,
					updatedAt: row.bank_updated_at,
				}
			: null;
	return {
		bankAccount,
		canEditAccount: Boolean(row.can_edit_account),
		createdAt: row.created_at,
		displayName: row.display_name,
		email: row.email,
		id: row.id,
		participantId: row.participant_id,
		role: row.role,
		username: row.username,
	};
}

async function readManagedUser(
	database: D1Database,
	householdId: string,
	viewerUserId: string,
	userId: string,
): Promise<ManagedUser | null> {
	const row = await database
		.prepare(`${MANAGED_USER_SELECT} AND u.id = ?3`)
		.bind(viewerUserId, householdId, userId)
		.first<ManagedUserRow>();
	return row ? mapManagedUser(row) : null;
}

export async function listHouseholdMembers(
	householdId: string,
	viewerUserId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ManagedUser[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`${MANAGED_USER_SELECT}
				 ORDER BY CASE p.role WHEN 'admin' THEN 0 ELSE 1 END, lower(u.display_name), lower(u.username)`,
			)
			.bind(viewerUserId, householdId)
			.all<ManagedUserRow>();
		return result.results.map(mapManagedUser);
	});
}

type CreateMemberOutcome =
	{ kind: "created"; user: ManagedUser } | { kind: "forbidden" } | { kind: AccountConflict };

export async function createHouseholdMember(
	householdId: string,
	adminUserId: string,
	input: CreateManagedUserInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<CreateMemberOutcome, DbError>> {
	return safeDbCall(async () => {
		const conflict = await findAccountConflict(input, database);
		if (conflict) return { kind: conflict };
		const timestamp = now.toISOString();
		const account = await prepareAccountInsert(input, database, now);
		try {
			await database.batch([
				account.insert,
				prepareMembershipUpsert(
					database,
					{ householdId, name: account.displayName, role: input.role, userId: account.id },
					timestamp,
					activeAdminSql("?", "?"),
					[householdId, adminUserId],
				),
				prepareOrphanAccountCleanup(database, account.id),
			]);
		} catch (cause) {
			const raced = await findAccountConflict(input, database);
			if (raced) return { kind: raced };
			throw cause;
		}
		const user = await readManagedUser(database, householdId, adminUserId, account.id);
		return user ? { kind: "created", user } : { kind: "forbidden" };
	});
}

type UpdateMemberOutcome =
	| { kind: "updated"; user: ManagedUser }
	| { kind: "not_found" }
	| { kind: "account_shared" }
	| { kind: "owner_only" }
	| { kind: AccountConflict };

/**
 * Admins may correct another member's name and email; only the account owner may change its
 * username, and passwords change only through the owner's own password form. Authorization is
 * re-checked inside the write, so a concurrent role or membership change cannot slip through.
 */
export async function updateHouseholdMemberAccount(
	householdId: string,
	adminUserId: string,
	userId: string,
	input: UpdateManagedUserInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<UpdateMemberOutcome, DbError>> {
	return safeDbCall(async () => {
		const target = await readManagedUser(database, householdId, adminUserId, userId);
		if (!target) return { kind: "not_found" };
		const self = userId === adminUserId;
		if (!self && normalizeUsername(input.username) !== target.username) {
			return { kind: "owner_only" };
		}
		if (!target.canEditAccount) return { kind: "account_shared" };
		const conflict = await findAccountConflict(input, database, userId);
		if (conflict) return { kind: conflict };
		const displayName = input.displayName.trim();
		const timestamp = now.toISOString();
		let updated: D1Result;
		try {
			[updated] = await database.batch([
				database
					.prepare(
						`UPDATE app_users
						 SET username = ?3, display_name = ?4, email = ?5, updated_at = ?6
						 WHERE id = ?2 AND disabled_at IS NULL
						   AND ${activeAdminSql("?7", "?1")}
						   AND EXISTS (
						     SELECT 1 FROM participants target
						     WHERE target.household_id = ?7 AND target.user_id = ?2 AND target.active = 1
						   )
						   AND ${canEditAccountSql("?2")}`,
					)
					.bind(
						adminUserId,
						userId,
						self ? normalizeUsername(input.username) : target.username,
						displayName,
						normalizeEmail(input.email),
						timestamp,
						householdId,
					),
				// Current memberships show the new name. Former ones keep the name in their history.
				database
					.prepare(
						`UPDATE participants SET name = ?, updated_at = ?
						 WHERE user_id = ? AND active = 1
						   AND EXISTS (SELECT 1 FROM app_users WHERE id = ? AND updated_at = ?)`,
					)
					.bind(displayName, timestamp, userId, userId, timestamp),
			]);
		} catch (cause) {
			const raced = await findAccountConflict(input, database, userId);
			if (raced) return { kind: raced };
			throw cause;
		}
		if (updated.meta.changes !== 1) return { kind: "account_shared" };
		const user = await readManagedUser(database, householdId, adminUserId, userId);
		return user ? { kind: "updated", user } : { kind: "not_found" };
	});
}

type MembershipChangeOutcome = { kind: "updated" } | { kind: "not_found" } | { kind: "last_admin" };

export async function setHouseholdMemberRole(
	householdId: string,
	adminUserId: string,
	userId: string,
	role: HouseholdRole,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<MembershipChangeOutcome, DbError>> {
	return safeDbCall(async () => {
		try {
			const result = await database
				.prepare(
					`UPDATE participants SET role = ?4, updated_at = ?5
					 WHERE household_id = ?1 AND user_id = ?3 AND active = 1 AND ${activeAdminSql("?1", "?2")}`,
				)
				.bind(householdId, adminUserId, userId, role, now.toISOString())
				.run();
			return result.meta.changes === 1 ? { kind: "updated" } : { kind: "not_found" };
		} catch (cause) {
			if (isLastAdminViolation(cause)) return { kind: "last_admin" };
			throw cause;
		}
	});
}

function prepareAccessRevocations(
	database: D1Database,
	householdId: string,
	userId: string,
	timestamp: string,
): D1PreparedStatement[] {
	// Only revoke when this batch actually ended the membership; a refused removal changes nothing.
	const ended = `EXISTS (SELECT 1 FROM participants WHERE household_id = ?2 AND user_id = ?3
		AND active = 0 AND left_at = ?1)`;
	const grants = "SELECT id FROM oauth_grants WHERE household_id = ?2 AND user_id = ?3";
	return [
		...["oauth_authorization_codes", "oauth_access_tokens", "oauth_refresh_tokens"].map((table) =>
			database
				.prepare(
					`UPDATE ${table} SET revoked_at = COALESCE(revoked_at, ?1)
					 WHERE grant_id IN (${grants}) AND ${ended}`,
				)
				.bind(timestamp, householdId, userId),
		),
		database
			.prepare(
				`UPDATE oauth_grants SET revoked_at = ?1, updated_at = ?1
				 WHERE household_id = ?2 AND user_id = ?3 AND revoked_at IS NULL AND ${ended}`,
			)
			.bind(timestamp, householdId, userId),
		// Invitations carry their sender's authority, which ends with the membership.
		database
			.prepare(
				`UPDATE household_invitations SET revoked_at = ?1
				 WHERE household_id = ?2 AND created_by_user_id = ?3 AND accepted_at IS NULL
				   AND revoked_at IS NULL AND ${ended}`,
			)
			.bind(timestamp, householdId, userId),
	];
}

/**
 * Ends the account's access to this household only. The participant row stays, so historical
 * expenses and payments keep their identity, and connections bound to the household are revoked.
 * When no other enabled member remains, the household closes instead of losing its last admin.
 */
export function endHouseholdMembership(
	householdId: string,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	return endMembership(householdId, userId, null, database, now);
}

/** An admin removes someone else; the admin's authority is re-checked inside the write. */
export function removeHouseholdMember(
	householdId: string,
	adminUserId: string,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
) {
	// Removing yourself is leaving, which needs no admin check (and may close the household).
	const remover = adminUserId === userId ? null : adminUserId;
	return endMembership(householdId, userId, remover, database, now);
}

async function endMembership(
	householdId: string,
	userId: string,
	adminUserId: string | null,
	database: D1Database,
	now: Date,
): Promise<Result<MembershipChangeOutcome & { householdClosed?: boolean }, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const actor = adminUserId ?? userId;
		const authorized = adminUserId ? activeAdminSql("?2", "?4") : "?4 = ?3";
		try {
			const [closed, ended] = await database.batch([
				database
					.prepare(
						`UPDATE households SET archived_at = ?1, updated_at = ?1
						 WHERE id = ?2 AND archived_at IS NULL AND ${authorized}
						   AND EXISTS (
						     SELECT 1 FROM participants
						     WHERE household_id = ?2 AND user_id = ?3 AND active = 1
						   )
						   AND NOT EXISTS (
						     SELECT 1 FROM participants other
						     WHERE other.household_id = ?2 AND other.user_id <> ?3
						       AND ${activeMembershipSql("other")}
						   )`,
					)
					.bind(timestamp, householdId, userId, actor),
				database
					.prepare(
						`UPDATE participants SET active = 0, left_at = ?1, updated_at = ?1
						 WHERE household_id = ?2 AND user_id = ?3 AND active = 1 AND ${authorized}`,
					)
					.bind(timestamp, householdId, userId, actor),
				...prepareAccessRevocations(database, householdId, userId, timestamp),
			]);
			if (ended.meta.changes !== 1) return { kind: "not_found" };
			return { householdClosed: closed.meta.changes === 1, kind: "updated" };
		} catch (cause) {
			if (isLastAdminViolation(cause)) return { kind: "last_admin" };
			throw cause;
		}
	});
}

interface InvitationRow {
	created_at: string;
	expires_at: string;
	id: string;
	role: string;
}

function mapInvitation(row: InvitationRow): HouseholdInvitationSummary {
	if (!isHouseholdRole(row.role)) throw new Error(`Unknown household role: ${row.role}`);
	return { createdAt: row.created_at, expiresAt: row.expires_at, id: row.id, role: row.role };
}

export async function createHouseholdInvitation(
	householdId: string,
	adminUserId: string,
	role: HouseholdRole,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<CreatedHouseholdInvitation | null, DbError>> {
	return safeDbCall(async () => {
		const id = createId();
		const token = createOAuthCredential();
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS).toISOString();
		const inserted = await database
			.prepare(
				`INSERT INTO household_invitations
				 (id, household_id, token_hash, role, created_by_user_id, created_at, expires_at)
				 SELECT ?3, ?1, ?4, ?5, ?2, ?6, ?7 WHERE ${activeAdminSql("?1", "?2")}`,
			)
			.bind(householdId, adminUserId, id, await sha256Base64Url(token), role, createdAt, expiresAt)
			.run();
		return inserted.meta.changes === 1 ? { createdAt, expiresAt, id, role, token } : null;
	});
}

export async function listPendingInvitations(
	householdId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdInvitationSummary[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT id, role, created_at, expires_at FROM household_invitations
				 WHERE household_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
				 ORDER BY created_at DESC`,
			)
			.bind(householdId, now.toISOString())
			.all<InvitationRow>();
		return result.results.map(mapInvitation);
	});
}

export async function revokeHouseholdInvitation(
	householdId: string,
	adminUserId: string,
	invitationId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`UPDATE household_invitations SET revoked_at = ?4
				 WHERE id = ?3 AND household_id = ?1 AND accepted_at IS NULL AND revoked_at IS NULL
				   AND ${activeAdminSql("?1", "?2")}`,
			)
			.bind(householdId, adminUserId, invitationId, now.toISOString())
			.run();
		return result.meta.changes === 1;
	});
}

// An invitation is only as valid as its sender's current admin membership in the household.
const INVITATION_USABLE_SQL = `i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
	AND h.archived_at IS NULL AND ${activeAdminSql("i.household_id", "i.created_by_user_id")}`;

export async function previewInvitation(
	token: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<InvitationPreview | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT h.id AS household_id, h.name AS household_name, i.role, i.accepted_at,
				        ${INVITATION_USABLE_SQL} AS usable
				 FROM household_invitations i JOIN households h ON h.id = i.household_id
				 WHERE i.token_hash = ?`,
			)
			.bind(now.toISOString(), await sha256Base64Url(token))
			.first<{
				accepted_at: string | null;
				household_id: string;
				household_name: string;
				role: string;
				usable: number;
			}>();
		if (!row || !isHouseholdRole(row.role)) return null;
		const status = row.usable ? "pending" : row.accepted_at ? "accepted" : "revoked";
		return {
			householdId: row.household_id,
			householdName: row.household_name,
			role: row.role,
			status,
		};
	});
}

type AcceptInvitationOutcome =
	| { kind: "joined"; membership: HouseholdMembership }
	| { kind: "already_member"; membership: HouseholdMembership }
	| { kind: "invalid" }
	| { kind: AccountConflict };

async function claimInvitation(
	database: D1Database,
	token: string,
	account: { displayName: string; id: string; insert?: D1PreparedStatement },
	now: Date,
): Promise<AcceptInvitationOutcome> {
	const timestamp = now.toISOString();
	const tokenHash = await sha256Base64Url(token);
	const invitation = await database
		.prepare("SELECT household_id, role FROM household_invitations WHERE token_hash = ?")
		.bind(tokenHash)
		.first<{ household_id: string; role: HouseholdRole }>();
	if (!invitation) return { kind: "invalid" };
	// A current member keeps their role and leaves the link for whoever it was meant for.
	const existing = account.insert
		? null
		: await readMembership(database, account.id, invitation.household_id);
	if (existing) return { kind: "already_member", membership: existing };
	// The claim, the membership, and any new account commit together or not at all.
	const statements = [
		...(account.insert ? [account.insert] : []),
		database
			.prepare(
				`UPDATE household_invitations AS i SET accepted_at = ?, accepted_by_user_id = ?
				 FROM households h
				 WHERE h.id = i.household_id AND i.token_hash = ? AND ${INVITATION_USABLE_SQL}
				   AND EXISTS (SELECT 1 FROM app_users WHERE id = ? AND disabled_at IS NULL)`,
			)
			.bind(timestamp, account.id, tokenHash, timestamp, account.id),
		prepareMembershipUpsert(
			database,
			{
				householdId: invitation.household_id,
				name: account.displayName,
				role: invitation.role,
				userId: account.id,
			},
			timestamp,
			`EXISTS (
			   SELECT 1 FROM household_invitations
			   WHERE token_hash = ? AND accepted_by_user_id = ? AND accepted_at = ?
			 )`,
			[tokenHash, account.id, timestamp],
		),
		...(account.insert ? [prepareOrphanAccountCleanup(database, account.id)] : []),
	];
	const results = await database.batch(statements);
	if (results[account.insert ? 1 : 0].meta.changes !== 1) return { kind: "invalid" };
	const membership = await readMembership(database, account.id, invitation.household_id);
	if (!membership) throw new Error("Accepted membership could not be read.");
	return { kind: "joined", membership };
}

export async function acceptInvitation(
	token: string,
	user: { displayName: string; id: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<AcceptInvitationOutcome, DbError>> {
	return safeDbCall(() => claimInvitation(database, token, user, now));
}

export async function registerWithInvitation(
	token: string,
	input: AccountInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<AcceptInvitationOutcome, DbError>> {
	return safeDbCall(async () => {
		// Validate the invitation first so the public form reveals nothing about existing accounts.
		const preview = await previewInvitation(token, database, now);
		if (preview.err) throw preview.val.cause;
		if (preview.val?.status !== "pending") return { kind: "invalid" };
		const conflict = await findAccountConflict(input, database);
		if (conflict) return { kind: conflict };
		const account = await prepareAccountInsert(input, database, now);
		try {
			return await claimInvitation(
				database,
				token,
				{ displayName: account.displayName, id: account.id, insert: account.insert },
				now,
			);
		} catch (cause) {
			const raced = await findAccountConflict(input, database);
			if (raced) return { kind: raced };
			throw cause;
		}
	});
}
