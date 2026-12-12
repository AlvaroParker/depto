import "server-only";

import type { Result } from "ts-results";
import { ACCOUNT_LINK_HOURLY_LIMIT, ACCOUNT_LINK_TTL_MS } from "@/lib/const/auth";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { normalizeEmail, normalizeUsername } from "@/lib/db/users";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { createId } from "@/lib/util/ids";
import { hashPassword } from "@/lib/util/password";

export type AccountLinkPurpose = "reset_password" | "verify_email";

export interface IssuedAccountLink {
	displayName: string;
	email: string;
	id: string;
	purpose: AccountLinkPurpose;
	/** The secret. It goes only into the email; the database keeps its hash. */
	token: string;
	username: string;
}

type IssueAccountLinkOutcome =
	{ kind: "issued"; link: IssuedAccountLink } | { kind: "limited" } | { kind: "ineligible" };

interface LinkAccount {
	display_name: string;
	email: string;
	id: string;
	session_version: number;
	username: string;
}

const HOUR_MS = 60 * 60 * 1000;

// Verifying needs an address that is not verified yet. Recovery needs one that is: sending a reset
// link to an address nobody confirmed could hand the account to whoever owns a mistyped mailbox.
const ELIGIBLE_SQL: Record<AccountLinkPurpose, string> = {
	reset_password: "u.disabled_at IS NULL AND u.email IS NOT NULL AND u.verified_email = u.email",
	verify_email: "u.disabled_at IS NULL AND u.email IS NOT NULL AND u.verified_email IS NOT u.email",
};

/**
 * A link works once, until it expires, and only while the account keeps the address it was sent to
 * and the password it had. `?1` is the token hash and `?2` the current time.
 */
const USABLE_LINK_SQL = `SELECT 1 FROM account_email_tokens t
	WHERE t.token_hash = ?1 AND t.expires_at > ?2 AND t.closed_at IS NULL
	  AND t.user_id = u.id AND t.email = u.email AND t.session_version = u.session_version`;

async function issue(
	purpose: AccountLinkPurpose,
	account: LinkAccount,
	database: D1Database,
	now: Date,
): Promise<IssueAccountLinkOutcome> {
	const id = createId();
	const token = createOAuthCredential();
	// The eligibility and hourly-limit checks run inside the insert, so parallel requests cannot
	// exceed the limit or use an address that has just changed.
	const inserted = await database
		.prepare(
			`INSERT INTO account_email_tokens
			 (id, user_id, purpose, token_hash, email, session_version, created_at, expires_at)
			 SELECT ?1, u.id, ?3, ?4, u.email, u.session_version, ?5, ?6 FROM app_users u
			 WHERE u.id = ?2 AND u.email = ?9 AND u.session_version = ?10 AND ${ELIGIBLE_SQL[purpose]}
			   AND (
			     SELECT COUNT(*) FROM account_email_tokens t
			     WHERE t.user_id = u.id AND t.purpose = ?3 AND t.created_at > ?7
			   ) < ?8
			 RETURNING email`,
		)
		.bind(
			id,
			account.id,
			purpose,
			await sha256Base64Url(token),
			now.toISOString(),
			new Date(now.getTime() + ACCOUNT_LINK_TTL_MS[purpose]).toISOString(),
			new Date(now.getTime() - HOUR_MS).toISOString(),
			ACCOUNT_LINK_HOURLY_LIMIT,
			account.email,
			account.session_version,
		)
		.first<{ email: string }>();
	if (!inserted) {
		const eligible = await database
			.prepare(
				`SELECT 1 FROM app_users u WHERE u.id = ? AND u.email = ? AND u.session_version = ?
				 AND ${ELIGIBLE_SQL[purpose]}`,
			)
			.bind(account.id, account.email, account.session_version)
			.first();
		return { kind: eligible ? "limited" : "ineligible" };
	}
	return {
		kind: "issued",
		link: {
			displayName: account.display_name,
			email: inserted.email,
			id,
			purpose,
			token,
			username: account.username,
		},
	};
}

export async function issueEmailVerificationLink(
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
	expectedEmail?: string,
): Promise<Result<IssueAccountLinkOutcome, DbError>> {
	return safeDbCall(async () => {
		const account = await database
			.prepare(
				`SELECT u.id, u.display_name, u.username, u.email, u.session_version FROM app_users u
				 WHERE u.id = ? AND ${ELIGIBLE_SQL.verify_email}`,
			)
			.bind(userId)
			.first<LinkAccount>();
		if (!account || (expectedEmail !== undefined && account.email !== expectedEmail)) {
			return { kind: "ineligible" };
		}
		return issue("verify_email", account, database, now);
	});
}

/** Finds the account by username or email. Usernames cannot contain "@", so they never overlap. */
export async function issuePasswordResetLink(
	identifier: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<IssueAccountLinkOutcome, DbError>> {
	return safeDbCall(async () => {
		const account = await database
			.prepare(
				`SELECT u.id, u.display_name, u.username, u.email, u.session_version FROM app_users u
				 WHERE (u.username = ?1 COLLATE NOCASE OR u.email = ?2 COLLATE NOCASE)
				   AND ${ELIGIBLE_SQL.reset_password}`,
			)
			.bind(normalizeUsername(identifier), normalizeEmail(identifier))
			.first<LinkAccount>();
		return account ? issue("reset_password", account, database, now) : { kind: "ineligible" };
	});
}

/** Confirms the address a verification link was sent to. */
export async function verifyEmailWithLink(
	token: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ email: string; username: string } | null, DbError>> {
	return safeDbCall(async () => {
		const tokenHash = await sha256Base64Url(token);
		const timestamp = now.toISOString();
		await database.batch([
			database
				.prepare(
					`UPDATE app_users AS u
					 SET verified_email = email, email_verified_at = ?2, updated_at = ?2
					 WHERE u.disabled_at IS NULL
					   AND EXISTS (${USABLE_LINK_SQL} AND t.purpose = 'verify_email')`,
				)
				.bind(tokenHash, timestamp),
			database
				.prepare(
					`UPDATE account_email_tokens SET closed_at = ?2
					 WHERE closed_at IS NULL AND purpose = 'verify_email' AND user_id = (
					   SELECT t.user_id FROM account_email_tokens t JOIN app_users u ON u.id = t.user_id
					   WHERE t.token_hash = ?1 AND u.verified_email = u.email
					 )`,
				)
				.bind(tokenHash, timestamp),
		]);
		// Reading the outcome instead of the write lets a repeated click, or a retry after a lost
		// response, report the verification that already happened. It never changes anything.
		const verified = await database
			.prepare(
				`SELECT u.email, u.username FROM account_email_tokens t JOIN app_users u ON u.id = t.user_id
				 WHERE t.token_hash = ? AND t.purpose = 'verify_email' AND t.closed_at IS NOT NULL
				   AND t.email = u.email AND u.verified_email = u.email AND u.disabled_at IS NULL`,
			)
			.bind(tokenHash)
			.first<{ email: string; username: string }>();
		return verified;
	});
}

export async function findPasswordResetAccount(
	token: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ username: string } | null, DbError>> {
	return safeDbCall(async () =>
		database
			.prepare(
				`SELECT u.username FROM app_users u
				 WHERE ${ELIGIBLE_SQL.reset_password}
				   AND EXISTS (${USABLE_LINK_SQL} AND t.purpose = 'reset_password')`,
			)
			.bind(await sha256Base64Url(token), now.toISOString())
			.first<{ username: string }>(),
	);
}

/**
 * Sets a new password with a reset link. Raising the session version in the same write is what
 * makes the link single-use: no other link, session, or connected app of the account matches the
 * new version, even when the same link is submitted twice at once.
 */
export async function resetPasswordWithLink(
	token: string,
	newPassword: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ username: string } | null, DbError>> {
	const usable = await findPasswordResetAccount(token, database, now);
	// Hashing is expensive, so it only happens for a link that still works.
	if (usable.err || !usable.val) return usable;
	return safeDbCall(async () => {
		const tokenHash = await sha256Base64Url(token);
		const timestamp = now.toISOString();
		const passwordHash = await hashPassword(newPassword);
		const [changed] = await database.batch<{ username: string }>([
			database
				.prepare(
					`UPDATE app_users AS u
					 SET password_hash = ?3, session_version = session_version + 1, updated_at = ?2
					 WHERE ${ELIGIBLE_SQL.reset_password}
					   AND EXISTS (${USABLE_LINK_SQL} AND t.purpose = 'reset_password')
					 RETURNING username`,
				)
				.bind(tokenHash, timestamp, passwordHash),
			database
				.prepare(
					`UPDATE account_email_tokens SET closed_at = ?2
					 WHERE closed_at IS NULL
					   AND user_id = (SELECT user_id FROM account_email_tokens WHERE token_hash = ?1)
					   AND session_version <> (SELECT session_version FROM app_users WHERE id = user_id)`,
				)
				.bind(tokenHash, timestamp),
		]);
		return changed.results[0] ?? null;
	});
}
