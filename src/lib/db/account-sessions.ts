import "server-only";

import type { Result } from "ts-results";
import {
	getSessionPolicy,
	sessionDeadline,
	sessionExpiry,
	type SessionPolicy,
} from "@/lib/auth/session-policy";
import { SESSION_TOUCH_INTERVAL_MS } from "@/lib/const/auth";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { AccountSession } from "@/lib/types/account-session";
import { createId } from "@/lib/util/ids";

interface SessionDependencies {
	database?: D1Database;
	now?: Date;
	policy?: SessionPolicy;
}

interface SessionRow {
	created_at: string;
	device_label: string;
	expires_at: string;
	id: string;
	last_seen_at: string;
	remembered: number;
}

/** A current session belongs to an enabled account and to its latest session version. */
const CURRENT_SESSION_SQL = `s.user_id = u.id AND s.ended_at IS NULL AND s.expires_at > ?1
	AND s.session_version = u.session_version AND u.disabled_at IS NULL`;

/**
 * The stored expiry never grows past what the current policy allows, so shortening the configured
 * duration also shortens sessions that are already open.
 */
function effectiveExpiry(row: SessionRow, policy: SessionPolicy): Date {
	const allowed = sessionExpiry(
		{
			createdAt: new Date(row.created_at),
			lastSeenAt: new Date(row.last_seen_at),
			remembered: row.remembered === 1,
		},
		policy,
	);
	const stored = new Date(row.expires_at);
	return stored < allowed ? stored : allowed;
}

/** Once a shorter policy has expired a device, lengthening it must not restore access.
 * Match the observed activity so a concurrent valid touch is not overwritten. */
async function endExpiredSessions(
	database: D1Database,
	userId: string,
	rows: SessionRow[],
	now: Date,
) {
	if (rows.length === 0) return;
	const lastSeen = Object.fromEntries(rows.map((row) => [row.id, row.last_seen_at]));
	await database
		.prepare(
			`UPDATE account_sessions SET ended_at = ?
			 WHERE user_id = ? AND ended_at IS NULL
			   AND (id, last_seen_at) IN (SELECT key, value FROM json_each(?))`,
		)
		.bind(now.toISOString(), userId, JSON.stringify(lastSeen))
		.run();
}

interface StartSessionInput {
	deviceLabel: string;
	remembered: boolean;
	sessionVersion: number;
	userId: string;
}

/** Returns null if the password changed or the account was disabled while signing in. */
export async function startAccountSession(
	input: StartSessionInput,
	{
		database = getDatabase(),
		now = new Date(),
		policy = getSessionPolicy(),
	}: SessionDependencies = {},
): Promise<Result<{ id: string; tokenExpiresAt: Date } | null, DbError>> {
	return safeDbCall(async () => {
		const id = createId();
		const timestamp = now.toISOString();
		const times = { createdAt: now, lastSeenAt: now, remembered: input.remembered };
		const expiresAt = sessionExpiry(times, policy);
		const started = await database
			.prepare(
				`INSERT INTO account_sessions
				 (id, user_id, session_version, device_label, remembered, created_at, last_seen_at, expires_at)
				 SELECT ?1, u.id, u.session_version, ?4, ?5, ?6, ?6, ?7 FROM app_users u
				 WHERE u.id = ?2 AND u.session_version = ?3 AND u.disabled_at IS NULL
				 RETURNING id`,
			)
			.bind(
				id,
				input.userId,
				input.sessionVersion,
				input.deviceLabel,
				input.remembered ? 1 : 0,
				timestamp,
				expiresAt.toISOString(),
			)
			.first();
		return started ? { id, tokenExpiresAt: sessionDeadline(times, policy) } : null;
	});
}

interface ResumedSession {
	displayName: string;
	emailVerified: boolean;
	expiresAt: Date;
	remembered: boolean;
	username: string;
}

/** Validates the session named by a cookie and records activity. Null means it has ended. */
export async function resumeAccountSession(
	sessionId: string,
	userId: string,
	{
		database = getDatabase(),
		now = new Date(),
		policy = getSessionPolicy(),
	}: SessionDependencies = {},
): Promise<Result<ResumedSession | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT s.id, s.device_label, s.remembered, s.created_at, s.last_seen_at, s.expires_at,
				        u.display_name, u.username, (u.verified_email = u.email) AS email_verified
				 FROM account_sessions s JOIN app_users u ON ${CURRENT_SESSION_SQL}
				 WHERE s.id = ?2 AND s.user_id = ?3`,
			)
			.bind(now.toISOString(), sessionId, userId)
			.first<
				SessionRow & { display_name: string; email_verified: number | null; username: string }
			>();
		if (!row) return null;
		let expiresAt = effectiveExpiry(row, policy);
		if (expiresAt <= now) {
			await endExpiredSessions(database, userId, [row], now);
			return null;
		}
		const touchCutoff = new Date(now.getTime() - SESSION_TOUCH_INTERVAL_MS);
		if (new Date(row.last_seen_at) <= touchCutoff) {
			if (row.remembered === 0) {
				expiresAt = sessionExpiry(
					{ createdAt: new Date(row.created_at), lastSeenAt: now, remembered: false },
					policy,
				);
			}
			// The session is valid either way, so a failed activity update must not sign anyone out.
			await safeDbCall(() =>
				database
					.prepare(
						`UPDATE account_sessions SET last_seen_at = ?, expires_at = ?
						 WHERE id = ? AND ended_at IS NULL AND last_seen_at <= ?`,
					)
					.bind(now.toISOString(), expiresAt.toISOString(), sessionId, touchCutoff.toISOString())
					.run(),
			);
		}
		return {
			displayName: row.display_name,
			emailVerified: row.email_verified === 1,
			expiresAt,
			remembered: row.remembered === 1,
			username: row.username,
		};
	});
}

/** Lists the account's open sessions: the current one first, then the most recently used. */
export async function listAccountSessions(
	userId: string,
	currentSessionId: string,
	{
		database = getDatabase(),
		now = new Date(),
		policy = getSessionPolicy(),
	}: SessionDependencies = {},
): Promise<Result<AccountSession[], DbError>> {
	return safeDbCall(async () => {
		const rows = await database
			.prepare(
				`SELECT s.id, s.device_label, s.remembered, s.created_at, s.last_seen_at, s.expires_at
				 FROM account_sessions s JOIN app_users u ON ${CURRENT_SESSION_SQL}
				 WHERE s.user_id = ?2
				 ORDER BY s.id = ?3 DESC, s.last_seen_at DESC, s.id`,
			)
			.bind(now.toISOString(), userId, currentSessionId)
			.all<SessionRow>();
		const expired: SessionRow[] = [];
		const active: AccountSession[] = [];
		for (const row of rows.results) {
			const expiresAt = effectiveExpiry(row, policy);
			if (expiresAt <= now) {
				expired.push(row);
				continue;
			}
			active.push({
				createdAt: row.created_at,
				current: row.id === currentSessionId,
				deviceLabel: row.device_label,
				expiresAt: expiresAt.toISOString(),
				id: row.id,
				lastSeenAt: row.last_seen_at,
				remembered: row.remembered === 1,
			});
		}
		await endExpiredSessions(database, userId, expired, now);
		return active;
	});
}

/** Ends one of the account's own sessions. Returns false if it was not open. */
export async function endAccountSession(
	userId: string,
	sessionId: string,
	{ database = getDatabase(), now = new Date() }: SessionDependencies = {},
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const ended = await database
			.prepare(
				`UPDATE account_sessions SET ended_at = ?
				 WHERE id = ? AND user_id = ? AND ended_at IS NULL RETURNING id`,
			)
			.bind(now.toISOString(), sessionId, userId)
			.first();
		return Boolean(ended);
	});
}

export async function endOtherAccountSessions(
	userId: string,
	currentSessionId: string,
	{ database = getDatabase(), now = new Date() }: SessionDependencies = {},
): Promise<Result<void, DbError>> {
	return safeDbCall(async () => {
		await database
			.prepare(
				`UPDATE account_sessions SET ended_at = ?
				 WHERE user_id = ? AND id <> ? AND ended_at IS NULL`,
			)
			.bind(now.toISOString(), userId, currentSessionId)
			.run();
	});
}
