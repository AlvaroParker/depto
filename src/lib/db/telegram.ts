import "server-only";

import type { Result } from "ts-results";
import { isHouseholdRole } from "@/lib/const/roles";
import { getDatabase } from "@/lib/db/bindings";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { HouseholdMembership } from "@/lib/types/household";

interface TelegramUserIdRow {
	telegram_user_id: string | null;
}

interface TelegramAccountRow {
	display_name: string;
	household_id: string | null;
	household_name: string | null;
	participant_id: string | null;
	role: string | null;
	user_id: string;
	username: string;
}

interface TelegramPrivacyNoticeVersionRow {
	telegram_privacy_notice_version: number;
}

/** A linked Telegram account with every household it can currently act in. */
export interface TelegramAccount {
	displayName: string;
	memberships: HouseholdMembership[];
	userId: string;
	username: string;
}

/** A Telegram account acting through one active membership. */
export interface TelegramExpenseActor {
	displayName: string;
	householdId: string;
	householdRole: HouseholdMembership["role"];
	participantId: string;
	userId: string;
	username: string;
}

export type FindTelegramUserIdOutcome =
	{ kind: "found"; telegramUserId: string | null } | { kind: "not_found" };

export type SetTelegramUserIdOutcome =
	| { kind: "not_found" }
	| { kind: "telegram_user_id_taken" }
	| { kind: "updated"; telegramUserId: string };

export type ClearTelegramUserIdOutcome = { kind: "cleared" } | { kind: "not_found" };

// The bot may act only for enabled accounts that still belong to at least one open household.
const HAS_ACTIVE_MEMBERSHIP_SQL = `EXISTS (
	SELECT 1 FROM participants p
	JOIN households h ON h.id = p.household_id AND h.archived_at IS NULL
	WHERE p.user_id = u.id AND p.active = 1
)`;

export async function findTelegramAccountByTelegramUserId(
	telegramUserId: string,
	database: D1Database = getDatabase(),
): Promise<Result<TelegramAccount | null, DbError>> {
	return safeDbCall(async () => {
		const result = await database
			.prepare(
				`SELECT u.id AS user_id, u.username, u.display_name,
				        h.id AS household_id, h.name AS household_name, p.id AS participant_id, p.role
				 FROM app_users u
				 LEFT JOIN participants p ON p.user_id = u.id AND p.active = 1
				 LEFT JOIN households h ON h.id = p.household_id AND h.archived_at IS NULL
				 WHERE u.telegram_user_id = ? AND u.disabled_at IS NULL
				 ORDER BY lower(h.name), h.id`,
			)
			.bind(telegramUserId)
			.all<TelegramAccountRow>();
		const first = result.results[0];
		if (!first) return null;
		const memberships = result.results.flatMap((row): HouseholdMembership[] =>
			row.household_id && row.household_name && row.participant_id && isHouseholdRole(row.role)
				? [
						{
							householdId: row.household_id,
							householdName: row.household_name,
							participantId: row.participant_id,
							role: row.role,
						},
					]
				: [],
		);
		return {
			displayName: first.display_name,
			memberships,
			userId: first.user_id,
			username: first.username,
		};
	});
}

function mapTelegramPrivacyNoticeVersion(
	row: TelegramPrivacyNoticeVersionRow | undefined,
): number | null {
	if (!row) return null;
	if (
		!Number.isSafeInteger(row.telegram_privacy_notice_version) ||
		row.telegram_privacy_notice_version < 0
	) {
		throw new Error("Stored Telegram privacy notice version is invalid.");
	}
	return row.telegram_privacy_notice_version;
}

export async function findTelegramPrivacyNoticeVersionByTelegramUserId(
	telegramUserId: string,
	database: D1Database = getDatabase(),
): Promise<Result<number | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT u.telegram_privacy_notice_version
				 FROM app_users u
				 WHERE u.telegram_user_id = ? AND u.disabled_at IS NULL AND ${HAS_ACTIVE_MEMBERSHIP_SQL}`,
			)
			.bind(telegramUserId)
			.first<TelegramPrivacyNoticeVersionRow>();
		return mapTelegramPrivacyNoticeVersion(row ?? undefined);
	});
}

export async function acknowledgeTelegramPrivacyNoticeVersionByTelegramUserId(
	telegramUserId: string,
	noticeVersion: number,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<number | null, DbError>> {
	return safeDbCall(async () => {
		if (!Number.isSafeInteger(noticeVersion) || noticeVersion <= 0) {
			throw new Error("Telegram privacy notice version is invalid.");
		}
		const results = await database.batch([
			database
				.prepare(
					`UPDATE app_users AS u
					 SET telegram_privacy_notice_version = MAX(telegram_privacy_notice_version, ?),
					     updated_at = CASE
					       WHEN telegram_privacy_notice_version < ? THEN ?
					       ELSE updated_at
					     END
					 WHERE u.telegram_user_id = ? AND u.disabled_at IS NULL AND ${HAS_ACTIVE_MEMBERSHIP_SQL}`,
				)
				.bind(noticeVersion, noticeVersion, now.toISOString(), telegramUserId),
			database
				.prepare(
					`SELECT u.telegram_privacy_notice_version
					 FROM app_users u
					 WHERE u.telegram_user_id = ? AND u.disabled_at IS NULL AND ${HAS_ACTIVE_MEMBERSHIP_SQL}`,
				)
				.bind(telegramUserId),
		]);
		const row = results[1]?.results[0] as unknown as TelegramPrivacyNoticeVersionRow | undefined;
		return mapTelegramPrivacyNoticeVersion(row);
	});
}

export async function findTelegramUserIdForUser(
	userId: string,
	database: D1Database = getDatabase(),
): Promise<Result<FindTelegramUserIdOutcome, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare("SELECT telegram_user_id FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<TelegramUserIdRow>();
		return row ? { kind: "found", telegramUserId: row.telegram_user_id } : { kind: "not_found" };
	});
}

export async function setTelegramUserIdForUser(
	userId: string,
	telegramUserId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<SetTelegramUserIdOutcome, DbError>> {
	return safeDbCall(async () => {
		const updated = await database
			.prepare(
				`UPDATE app_users
				 SET telegram_user_id = ?, updated_at = ?
				 WHERE id = ? AND disabled_at IS NULL
				   AND NOT EXISTS (
				     SELECT 1
				     FROM app_users AS owner
				     WHERE owner.telegram_user_id = ? AND owner.id <> ?
				   )`,
			)
			.bind(telegramUserId, now.toISOString(), userId, telegramUserId, userId)
			.run();
		if (updated.meta.changes === 1) {
			return { kind: "updated", telegramUserId };
		}

		const user = await database
			.prepare("SELECT telegram_user_id FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<TelegramUserIdRow>();
		return user ? { kind: "telegram_user_id_taken" } : { kind: "not_found" };
	});
}

export async function clearTelegramUserIdForUser(
	userId: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<ClearTelegramUserIdOutcome, DbError>> {
	return safeDbCall(async () => {
		const cleared = await database
			.prepare(
				`UPDATE app_users
				 SET telegram_user_id = NULL, updated_at = ?
				 WHERE id = ? AND disabled_at IS NULL AND telegram_user_id IS NOT NULL`,
			)
			.bind(now.toISOString(), userId)
			.run();
		if (cleared.meta.changes === 1) return { kind: "cleared" };

		const user = await database
			.prepare("SELECT telegram_user_id FROM app_users WHERE id = ? AND disabled_at IS NULL")
			.bind(userId)
			.first<TelegramUserIdRow>();
		return user ? { kind: "cleared" } : { kind: "not_found" };
	});
}
