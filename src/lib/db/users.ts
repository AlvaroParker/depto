import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { AccountInput, AppUser } from "@/lib/types/user";
import { createId } from "@/lib/util/ids";
import { hashPassword } from "@/lib/util/password";

interface AppUserRow {
	disabled_at: string | null;
	display_name: string;
	email: string | null;
	id: string;
	password_hash: string;
	username: string;
}

const APP_USER_COLUMNS = "id, username, password_hash, display_name, email, disabled_at";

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
		id: row.id,
		passwordHash: row.password_hash,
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

export type AccountConflict = "email_taken" | "username_taken";

/** Reports which unique account field an input collides with, ignoring the given account. */
export async function findAccountConflict(
	input: { email: string; username: string },
	database: D1Database,
	excludeUserId?: string,
): Promise<AccountConflict | null> {
	const row = await database
		.prepare(
			`SELECT
			   EXISTS (SELECT 1 FROM app_users WHERE username = ?1 COLLATE NOCASE AND id IS NOT ?3)
			     AS username_taken,
			   EXISTS (SELECT 1 FROM app_users WHERE email = ?2 COLLATE NOCASE AND id IS NOT ?3)
			     AS email_taken`,
		)
		.bind(normalizeUsername(input.username), normalizeEmail(input.email), excludeUserId ?? null)
		.first<{ email_taken: number; username_taken: number }>();
	if (row?.username_taken) return "username_taken";
	if (row?.email_taken) return "email_taken";
	return null;
}

export interface PreparedAccount {
	displayName: string;
	email: string;
	id: string;
	insert: D1PreparedStatement;
	username: string;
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
	return { displayName, email, id, insert, username };
}
