import "server-only";

import type { Result } from "ts-results";
import { DEFAULT_EXPENSE_KINDS } from "@/lib/const/expense-kinds";
import { isHouseholdRole, type HouseholdRole } from "@/lib/const/roles";
import { getDatabase } from "@/lib/db/bindings";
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
import { hashPassword } from "@/lib/util/password";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60_000;

/** SQLite reports trigger aborts in the error message; this one guards the last active admin. */
export function isLastAdminViolation(cause: unknown): boolean {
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

// A membership grants access only while it is active, its household is open, and the account is
// enabled. Every entry point (web, REST, MCP, Telegram) resolves access through this predicate.
const ACTIVE_MEMBERSHIP_SQL = `
	SELECT h.id AS household_id, h.name AS household_name, p.id AS participant_id, p.role
	FROM participants p
	JOIN households h ON h.id = p.household_id AND h.archived_at IS NULL
	JOIN app_users u ON u.id = p.user_id AND u.disabled_at IS NULL
	WHERE p.user_id = ? AND p.active = 1`;

export async function listActiveMemberships(
	userId: string,
	database: D1Database = getDatabase(),
): Promise<Result<HouseholdMembership[], DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(`${ACTIVE_MEMBERSHIP_SQL} ORDER BY lower(h.name), h.id`)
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
	return safeDbCall(async () => {
		const row = await database
			.prepare(`${ACTIVE_MEMBERSHIP_SQL} AND p.household_id = ?`)
			.bind(userId, householdId)
			.first<MembershipRow>();
		return row ? mapMembership(row) : null;
	});
}

function prepareHouseholdInsert(
	database: D1Database,
	input: { createdByUserId: string; id: string; name: string },
	timestamp: string,
): D1PreparedStatement {
	return database
		.prepare(
			`INSERT INTO households (id, name, created_by_user_id, created_at, updated_at)
			 SELECT ?1, ?2, ?3, ?4, ?4 WHERE EXISTS (SELECT 1 FROM app_users WHERE id = ?3)`,
		)
		.bind(input.id, input.name.trim(), input.createdByUserId, timestamp);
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

export type BootstrapOutcome =
	| { kind: "created"; householdId: string; userId: string }
	| { kind: "already_completed" }
	| { kind: AccountConflict };

/**
 * Creates the first account, its household, and its admin membership in one transaction. The
 * account insert is conditional on the installation being empty, so concurrent setup requests
 * cannot both succeed.
 */
export async function bootstrapInstallation(
	input: BootstrapInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<BootstrapOutcome, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const account = await prepareAccountInsert(input, database, now, { onlyIfEmpty: true });
		const householdId = createId();
		const [inserted] = await database.batch([
			account.insert,
			prepareHouseholdInsert(
				database,
				{ createdByUserId: account.id, id: householdId, name: input.householdName },
				timestamp,
			),
			prepareMembershipUpsert(
				database,
				{ householdId, name: account.displayName, role: "admin", userId: account.id },
				timestamp,
			),
			...prepareDefaultKinds(database, householdId, timestamp),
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
			prepareHouseholdInsert(
				database,
				{ createdByUserId: input.userId, id: householdId, name: input.name },
				timestamp,
			),
			prepareMembershipUpsert(
				database,
				{ householdId, name: input.displayName, role: "admin", userId: input.userId },
				timestamp,
			),
			...prepareDefaultKinds(database, householdId, timestamp),
		]);
		const row = await database
			.prepare(`${ACTIVE_MEMBERSHIP_SQL} AND p.household_id = ?`)
			.bind(input.userId, householdId)
			.first<MembershipRow>();
		if (!row) throw new Error("Created household could not be read.");
		return mapMembership(row);
	});
}

export async function renameHousehold(
	householdId: string,
	name: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdSummary | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`UPDATE households SET name = ?, updated_at = ?
				 WHERE id = ? AND archived_at IS NULL RETURNING id, name`,
			)
			.bind(name.trim(), now.toISOString(), householdId)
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

// The viewer may change an account's credentials only when they administer every household that
// account belongs to. Otherwise one household's admin could take over a login used elsewhere.
const MANAGED_USER_SELECT = `
	SELECT u.id, u.username, u.display_name, u.email, u.created_at,
	       p.id AS participant_id, p.role,
	       NOT EXISTS (
	         SELECT 1 FROM participants elsewhere
	         WHERE elsewhere.user_id = u.id
	           AND elsewhere.active = 1
	           AND NOT EXISTS (
	             SELECT 1 FROM participants viewer
	             WHERE viewer.household_id = elsewhere.household_id
	               AND viewer.user_id = ?1
	               AND viewer.active = 1
	               AND viewer.role = 'admin'
	           )
	       ) AS can_edit_account,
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

export type CreateMemberOutcome =
	{ kind: "created"; user: ManagedUser } | { kind: AccountConflict };

/** Creates a new login that joins this household only. */
export async function createHouseholdMember(
	householdId: string,
	viewerUserId: string,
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
				),
			]);
		} catch (cause) {
			const raced = await findAccountConflict(input, database);
			if (raced) return { kind: raced };
			throw cause;
		}
		const user = await readManagedUser(database, householdId, viewerUserId, account.id);
		if (!user) throw new Error("Created member could not be read.");
		return { kind: "created", user };
	});
}

export type UpdateMemberOutcome =
	| { kind: "updated"; user: ManagedUser }
	| { kind: "not_found" }
	| { kind: "account_shared" }
	| { kind: AccountConflict };

export async function updateHouseholdMemberAccount(
	householdId: string,
	viewerUserId: string,
	userId: string,
	input: UpdateManagedUserInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<UpdateMemberOutcome, DbError>> {
	return safeDbCall(async () => {
		const target = await readManagedUser(database, householdId, viewerUserId, userId);
		if (!target) return { kind: "not_found" };
		if (!target.canEditAccount) return { kind: "account_shared" };
		const conflict = await findAccountConflict(input, database, userId);
		if (conflict) return { kind: conflict };
		const displayName = input.displayName.trim();
		const timestamp = now.toISOString();
		const passwordHash = input.password ? await hashPassword(input.password) : null;
		try {
			await database.batch([
				database
					.prepare(
						`UPDATE app_users
						 SET username = ?, display_name = ?, email = ?,
						     password_hash = COALESCE(?, password_hash), updated_at = ?
						 WHERE id = ? AND disabled_at IS NULL`,
					)
					.bind(
						normalizeUsername(input.username),
						displayName,
						normalizeEmail(input.email),
						passwordHash,
						timestamp,
						userId,
					),
				// Participant names follow the account so every household shows the same person.
				database
					.prepare("UPDATE participants SET name = ?, updated_at = ? WHERE user_id = ?")
					.bind(displayName, timestamp, userId),
			]);
		} catch (cause) {
			const raced = await findAccountConflict(input, database, userId);
			if (raced) return { kind: raced };
			throw cause;
		}
		const user = await readManagedUser(database, householdId, viewerUserId, userId);
		return user ? { kind: "updated", user } : { kind: "not_found" };
	});
}

export type MembershipChangeOutcome =
	{ kind: "updated" } | { kind: "not_found" } | { kind: "last_admin" };

export async function setHouseholdMemberRole(
	householdId: string,
	userId: string,
	role: HouseholdRole,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<MembershipChangeOutcome, DbError>> {
	return safeDbCall(async () => {
		try {
			const result = await database
				.prepare(
					`UPDATE participants SET role = ?, updated_at = ?
					 WHERE household_id = ? AND user_id = ? AND active = 1`,
				)
				.bind(role, now.toISOString(), householdId, userId)
				.run();
			return result.meta.changes === 1 ? { kind: "updated" } : { kind: "not_found" };
		} catch (cause) {
			if (isLastAdminViolation(cause)) return { kind: "last_admin" };
			throw cause;
		}
	});
}

function prepareGrantRevocations(
	database: D1Database,
	householdId: string,
	userId: string,
	timestamp: string,
): D1PreparedStatement[] {
	const grants = "SELECT id FROM oauth_grants WHERE household_id = ? AND user_id = ?";
	return [
		database
			.prepare(
				`UPDATE oauth_authorization_codes SET revoked_at = COALESCE(revoked_at, ?)
				 WHERE grant_id IN (${grants})`,
			)
			.bind(timestamp, householdId, userId),
		database
			.prepare(
				`UPDATE oauth_access_tokens SET revoked_at = COALESCE(revoked_at, ?)
				 WHERE grant_id IN (${grants})`,
			)
			.bind(timestamp, householdId, userId),
		database
			.prepare(
				`UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
				 WHERE grant_id IN (${grants})`,
			)
			.bind(timestamp, householdId, userId),
		database
			.prepare(
				`UPDATE oauth_grants SET revoked_at = ?, updated_at = ?
				 WHERE household_id = ? AND user_id = ? AND revoked_at IS NULL`,
			)
			.bind(timestamp, timestamp, householdId, userId),
	];
}

/**
 * Ends the account's access to this household only. The participant row stays, so historical
 * expenses and payments keep their identity, and connections bound to the household are revoked.
 * When the last active member leaves, the household closes instead of losing its last admin.
 */
export async function endHouseholdMembership(
	householdId: string,
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<MembershipChangeOutcome & { householdClosed?: boolean }, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		try {
			const [closed, ended] = await database.batch([
				database
					.prepare(
						`UPDATE households SET archived_at = ?1, updated_at = ?1
						 WHERE id = ?2 AND archived_at IS NULL
						   AND EXISTS (
						     SELECT 1 FROM participants
						     WHERE household_id = ?2 AND user_id = ?3 AND active = 1
						   )
						   AND NOT EXISTS (
						     SELECT 1 FROM participants
						     WHERE household_id = ?2 AND active = 1 AND user_id IS NOT NULL AND user_id <> ?3
						   )`,
					)
					.bind(timestamp, householdId, userId),
				database
					.prepare(
						`UPDATE participants SET active = 0, left_at = ?, updated_at = ?
						 WHERE household_id = ? AND user_id = ? AND active = 1`,
					)
					.bind(timestamp, timestamp, householdId, userId),
				...prepareGrantRevocations(database, householdId, userId, timestamp),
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
	createdByUserId: string,
	role: HouseholdRole,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<CreatedHouseholdInvitation, DbError>> {
	return safeDbCall(async () => {
		const id = createId();
		const token = createOAuthCredential();
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS).toISOString();
		await database
			.prepare(
				`INSERT INTO household_invitations
				 (id, household_id, token_hash, role, created_by_user_id, created_at, expires_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				id,
				householdId,
				await sha256Base64Url(token),
				role,
				createdByUserId,
				createdAt,
				expiresAt,
			)
			.run();
		return { createdAt, expiresAt, id, role, token };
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
	invitationId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`UPDATE household_invitations SET revoked_at = ?
				 WHERE id = ? AND household_id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
			)
			.bind(now.toISOString(), invitationId, householdId)
			.run();
		return result.meta.changes === 1;
	});
}

export async function previewInvitation(
	token: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<InvitationPreview | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT h.name AS household_name, i.role, i.accepted_at, i.revoked_at, i.expires_at,
				        h.archived_at
				 FROM household_invitations i JOIN households h ON h.id = i.household_id
				 WHERE i.token_hash = ?`,
			)
			.bind(await sha256Base64Url(token))
			.first<{
				accepted_at: string | null;
				archived_at: string | null;
				expires_at: string;
				household_name: string;
				revoked_at: string | null;
				role: string;
			}>();
		if (!row || !isHouseholdRole(row.role)) return null;
		const status = row.accepted_at
			? "accepted"
			: row.revoked_at || row.archived_at
				? "revoked"
				: row.expires_at <= now.toISOString()
					? "expired"
					: "pending";
		return { householdName: row.household_name, role: row.role, status };
	});
}

export type AcceptInvitationOutcome =
	| { kind: "joined"; membership: HouseholdMembership }
	| { kind: "invalid" }
	| { kind: AccountConflict };

function prepareInvitationClaim(
	database: D1Database,
	tokenHash: string,
	userId: string,
	timestamp: string,
): D1PreparedStatement {
	return database
		.prepare(
			`UPDATE household_invitations SET accepted_at = ?1, accepted_by_user_id = ?2
			 WHERE token_hash = ?3 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?1
			   AND EXISTS (SELECT 1 FROM app_users WHERE id = ?2 AND disabled_at IS NULL)
			   AND EXISTS (
			     SELECT 1 FROM households h
			     WHERE h.id = household_invitations.household_id AND h.archived_at IS NULL
			   )`,
		)
		.bind(timestamp, userId, tokenHash);
}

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
	// The membership insert only runs when this exact claim succeeded in the same transaction.
	const [, claimed] = await database.batch([
		...(account.insert ? [account.insert] : [database.prepare("SELECT 1")]),
		prepareInvitationClaim(database, tokenHash, account.id, timestamp),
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
	]);
	if (claimed.meta.changes !== 1) return { kind: "invalid" };
	const membership = await database
		.prepare(`${ACTIVE_MEMBERSHIP_SQL} AND p.household_id = ?`)
		.bind(account.id, invitation.household_id)
		.first<MembershipRow>();
	if (!membership) throw new Error("Accepted membership could not be read.");
	return { kind: "joined", membership: mapMembership(membership) };
}

/** Lets an existing account join the invitation's household with the invited role. */
export async function acceptInvitation(
	token: string,
	user: { displayName: string; id: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<AcceptInvitationOutcome, DbError>> {
	return safeDbCall(() => claimInvitation(database, token, user, now));
}

/** Creates a new login from an invitation link and joins the household in one transaction. */
export async function registerWithInvitation(
	token: string,
	input: AccountInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<AcceptInvitationOutcome, DbError>> {
	return safeDbCall(async () => {
		const conflict = await findAccountConflict(input, database);
		if (conflict) return { kind: conflict };
		const preview = await previewInvitation(token, database, now);
		if (preview.err) throw preview.val.cause;
		if (preview.val?.status !== "pending") return { kind: "invalid" };
		const account = await prepareAccountInsert(input, database, now);
		try {
			const outcome = await claimInvitation(
				database,
				token,
				{ displayName: account.displayName, id: account.id, insert: account.insert },
				now,
			);
			if (outcome.kind === "invalid") {
				// The invitation was consumed between the preview and the claim. Remove the
				// account that the same batch created so the username stays available.
				await database
					.prepare(
						"DELETE FROM app_users WHERE id = ? AND NOT EXISTS (SELECT 1 FROM participants WHERE user_id = ?)",
					)
					.bind(account.id, account.id)
					.run();
			}
			return outcome;
		} catch (cause) {
			const raced = await findAccountConflict(input, database);
			if (raced) return { kind: raced };
			throw cause;
		}
	});
}
