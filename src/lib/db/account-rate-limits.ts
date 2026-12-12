import "server-only";

import type { Result } from "ts-results";
import { RECOVERY_WINDOW_MS } from "@/lib/const/auth";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { sha256Base64Url } from "@/lib/oauth/crypto";

/** Counts one request and reports whether it is within the hourly limit. */
export async function consumeAccountRateLimit(
	operation: "recovery_address" | "recovery_identifier",
	key: string,
	limit: number,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<boolean, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`INSERT INTO account_rate_limits
				 (operation, key_hash, attempt_count, window_started_at, updated_at)
				 VALUES (?1, ?2, 1, ?3, ?3)
				 ON CONFLICT(operation, key_hash) DO UPDATE SET
				   attempt_count = CASE WHEN window_started_at <= ?4 THEN 1 ELSE attempt_count + 1 END,
				   window_started_at = CASE WHEN window_started_at <= ?4 THEN ?3 ELSE window_started_at END,
				   updated_at = ?3
				 RETURNING attempt_count`,
			)
			.bind(
				operation,
				await sha256Base64Url(`${operation}:${key}`),
				now.toISOString(),
				new Date(now.getTime() - RECOVERY_WINDOW_MS).toISOString(),
			)
			.first<{ attempt_count: number }>();
		return (row?.attempt_count ?? Infinity) <= limit;
	});
}

/** Deletes records that can no longer grant or limit anything. */
export function cleanupAccountAccessRecords(database: D1Database, now: Date = new Date()) {
	return safeDbCall(async () => {
		const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
		const [sessions, links, limits] = await database.batch([
			database
				.prepare("DELETE FROM account_sessions WHERE expires_at < ?1 OR ended_at < ?1")
				.bind(cutoff),
			database.prepare("DELETE FROM account_email_tokens WHERE expires_at < ?").bind(cutoff),
			database.prepare("DELETE FROM account_rate_limits WHERE updated_at < ?").bind(cutoff),
		]);
		return {
			accountLinks: links.meta.changes,
			accountRateLimits: limits.meta.changes,
			accountSessions: sessions.meta.changes,
		};
	});
}
