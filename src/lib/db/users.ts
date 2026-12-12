import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { AccountInput, AppUser, EmailChangeInput, ProfileInput } from "@/lib/types/user";
import { createId } from "@/lib/util/ids";
import { hashPassword, verifyPassword } from "@/lib/util/password";

interface AppUserRow {
	disabled_at: string | null;
	display_name: string;
	email: string | null;
	id: string;
	password_hash: string;
	session_version: number;
	username: string;
	verified_email: string | null;
}

const APP_USER_COLUMNS =
	"id, username, password_hash, display_name, email, verified_email, disabled_at, session_version";

export function normalizeUsername(username: string): string {
	return username.trim().toLocaleLowerCase("es-CL");
}

export function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

function mapAppUser(row: AppUserRow): AppUser {
	return {
		disabledAt: row.disabled_at,
		displayName: row.display_name,
		email: row.email,
		emailVerified: row.email !== null && row.verified_email === row.email,
		id: row.id,
		passwordHash: row.password_hash,
		sessionVersion: row.session_version,
		username: row.username,
	};
}

export async function findAppUserByUsername(
	username: string,
	database: D1Database = getDatabase(),
): Promise<Result<AppUser | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(`SELECT ${APP_USER_COLUMNS} FROM app_users WHERE username = ? COLLATE NOCASE`)
			.bind(normalizeUsername(username))
			.first<AppUserRow>();
		return row ? mapAppUser(row) : null;
	});
}

export async function findAppUserById(
	id: string,
	database: D1Database = getDatabase(),
): Promise<Result<AppUser | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(`SELECT ${APP_USER_COLUMNS} FROM app_users WHERE id = ?`)
			.bind(id)
			.first<AppUserRow>();
		return row ? mapAppUser(row) : null;
	});
}

/** An installation needs setup only while it has no accounts at all. */
export async function hasAnyAccount(
	database: D1Database = getDatabase(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare("SELECT 1 AS present FROM app_users LIMIT 1")
			.first<{ present: number }>();
		return row?.present === 1;
	});
}

/** Only the account owner changes its password, proving it with the current one. */
export async function changeOwnPassword(
	userId: string,
	input: { currentPassword: string; newPassword: string },
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<"changed" | "wrong_password", DbError>> {
	return safeDbCall(async () => {
		const user = await database
			.prepare("SELECT password_hash FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<{ password_hash: string }>();
		if (!user || !(await verifyPassword(input.currentPassword, user.password_hash))) {
			return "wrong_password";
		}
		const changed = await database
			.prepare(
				`UPDATE app_users
				 SET password_hash = ?, updated_at = ?, session_version = session_version + 1
				 WHERE id = ? AND password_hash = ? AND disabled_at IS NULL
				 RETURNING id`,
			)
			.bind(await hashPassword(input.newPassword), now.toISOString(), userId, user.password_hash)
			.first();
		// RETURNING, because D1 also counts the rows the revocation trigger changes.
		return changed ? "changed" : "wrong_password";
	});
}

/**
 * The email can recover the account, so changing it takes the current password, like changing the
 * password itself. The new address starts unverified and links sent to the old one stop working.
 */
export async function changeOwnEmail(
	userId: string,
	input: EmailChangeInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<
	Result<"changed" | "unchanged" | "wrong_password" | "email_taken" | "email_changed", DbError>
> {
	return safeDbCall(async () => {
		const user = await database
			.prepare("SELECT password_hash, email FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<{ email: string | null; password_hash: string }>();
		if (!user || !(await verifyPassword(input.currentPassword, user.password_hash))) {
			return "wrong_password";
		}
		const email = normalizeEmail(input.email);
		if (email === user.email) return "unchanged";
		if (input.previousEmail !== undefined && user.email !== input.previousEmail)
			return "email_changed";
		const emailTaken = async () =>
			Boolean(
				await database
					.prepare("SELECT 1 FROM app_users WHERE email = ? COLLATE NOCASE AND id <> ?")
					.bind(email, userId)
					.first(),
			);
		if (await emailTaken()) return "email_taken";
		try {
			const [changed] = await database.batch([
				database
					.prepare(
						`UPDATE app_users
						 SET email = ?, verified_email = NULL, email_verified_at = NULL, updated_at = ?
						 WHERE id = ? AND password_hash = ? AND email IS ? AND disabled_at IS NULL
						 RETURNING id`,
					)
					.bind(email, now.toISOString(), userId, user.password_hash, user.email),
				database
					.prepare(
						`UPDATE account_email_tokens SET closed_at = ?
						 WHERE changes() = 1 AND user_id = ? AND closed_at IS NULL AND email <> ?`,
					)
					.bind(now.toISOString(), userId, email),
			]);
			if (changed.results.length === 1) return "changed";
			// A losing request must neither send another link nor close the winner's link.
			const current = await database
				.prepare(
					"SELECT email FROM app_users WHERE id = ? AND password_hash = ? AND disabled_at IS NULL",
				)
				.bind(userId, user.password_hash)
				.first<{ email: string | null }>();
			if (!current) return "wrong_password";
			return current.email === email ? "unchanged" : "email_changed";
		} catch (cause) {
			if (await emailTaken()) return "email_taken";
			throw cause;
		}
	});
}

/**
 * Only the account owner edits its profile. Every current membership shows the new name; former
 * households keep the name they knew. The email has its own change, which takes the password.
 */
export async function updateOwnProfile(
	userId: string,
	input: ProfileInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<"updated" | "not_found" | "email_locked" | "username_taken", DbError>> {
	return safeDbCall(async () => {
		const current = await database
			.prepare("SELECT email FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<{ email: string | null }>();
		if (!current) return "not_found";
		// Pages loaded before an update still send the email along with the other fields.
		if (input.email !== undefined && normalizeEmail(input.email) !== current.email) {
			return "email_locked";
		}
		const usernameTaken = async () =>
			Boolean(
				await database
					.prepare("SELECT 1 FROM app_users WHERE username = ? COLLATE NOCASE AND id <> ?")
					.bind(normalizeUsername(input.username), userId)
					.first(),
			);
		if (await usernameTaken()) return "username_taken";
		const displayName = input.displayName.trim();
		const timestamp = now.toISOString();
		let updated: D1Result;
		try {
			[updated] = await database.batch([
				database
					.prepare(
						`UPDATE app_users SET username = ?, display_name = ?, updated_at = ?
						 WHERE id = ? AND disabled_at IS NULL`,
					)
					.bind(normalizeUsername(input.username), displayName, timestamp, userId),
				database
					.prepare(
						`UPDATE participants SET name = ?, updated_at = ?
						 WHERE user_id = ? AND active = 1
						   AND EXISTS (SELECT 1 FROM app_users WHERE id = ? AND updated_at = ?)`,
					)
					.bind(displayName, timestamp, userId, userId, timestamp),
			]);
		} catch (cause) {
			if (await usernameTaken()) return "username_taken";
			throw cause;
		}
		return updated.meta.changes === 1 ? "updated" : "not_found";
	});
}

export type AccountConflict = "email_taken" | "username_taken";

export async function findAccountConflict(
	input: { email: string; username: string },
	database: D1Database,
): Promise<AccountConflict | null> {
	const row = await database
		.prepare(
			`SELECT
			   EXISTS (SELECT 1 FROM app_users WHERE username = ?1 COLLATE NOCASE) AS username_taken,
			   EXISTS (SELECT 1 FROM app_users WHERE email = ?2 COLLATE NOCASE) AS email_taken`,
		)
		.bind(normalizeUsername(input.username), normalizeEmail(input.email))
		.first<{ email_taken: number; username_taken: number }>();
	if (row?.username_taken) return "username_taken";
	if (row?.email_taken) return "email_taken";
	return null;
}

interface PreparedAccount {
	displayName: string;
	id: string;
	insert: D1PreparedStatement;
}

/**
 * Prepares an account insert for a batch that also creates its first membership. With
 * `onlyIfEmpty`, the insert silently does nothing once any account exists.
 */
export async function prepareAccountInsert(
	input: AccountInput,
	database: D1Database,
	now: Date,
	options: { onlyIfEmpty?: boolean } = {},
): Promise<PreparedAccount> {
	const id = createId();
	const timestamp = now.toISOString();
	const displayName = input.displayName.trim();
	const email = normalizeEmail(input.email);
	const username = normalizeUsername(input.username);
	const passwordHash = await hashPassword(input.password);
	const insert = database
		.prepare(
			`INSERT INTO app_users
			 (id, username, password_hash, display_name, email, created_at, updated_at, disabled_at)
			 SELECT ?, ?, ?, ?, ?, ?, ?, NULL
			 WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM app_users)`,
		)
		.bind(
			id,
			username,
			passwordHash,
			displayName,
			email,
			timestamp,
			timestamp,
			options.onlyIfEmpty ? 1 : 0,
		);
	return { displayName, id, insert };
}
