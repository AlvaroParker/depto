import "server-only";

import { DEFAULT_NOTIFICATION_HOUR } from "@/lib/const/notifications";
import { activeMembershipSql } from "@/lib/db/membership-sql";
import type { NotificationSettingsRow } from "@/lib/db/notification-settings";
import { createId } from "@/lib/util/ids";

/** Longer than building and sending one summary can take, so a crashed run frees its work soon. */
const LEASE_MS = 5 * 60_000;

/** The provider remembers idempotency keys for 24 hours. Stop repeating a request before that. */
const REPEAT_LIMIT_MS = 23 * 3_600_000;

/** Every fact is tied to a recent date or period, so older records can no longer prevent a repeat. */
const RETENTION_MS = 180 * 86_400_000;

export interface NotificationRecipient extends NotificationSettingsRow {
	email: string;
	householdId: string;
	householdName: string;
	name: string;
	participantId: string;
	userId: string;
}

export interface NotificationDelivery {
	attempts: number;
	body: string | null;
	builtAt: string | null;
	householdId: string;
	id: string;
	idempotencyKey: string | null;
	leaseToken: string;
	settingsRevision: string | null;
	userId: string;
}

/**
 * The only people who may receive a summary: they asked for it during their current membership, the
 * household is open, the account is enabled, and they proved that they control the current address.
 */
const RECIPIENTS = `FROM notification_preferences n
	JOIN participants p ON p.household_id=n.household_id AND p.user_id=n.user_id
	 AND p.joined_at IS n.joined_at AND ${activeMembershipSql("p")}
	JOIN app_users u ON u.id=p.user_id AND u.email IS NOT NULL AND u.verified_email=u.email
	JOIN households h ON h.id=p.household_id
	LEFT JOIN notification_defaults d ON d.household_id=n.household_id
	WHERE n.enabled=1`;

const RECIPIENT_COLUMNS = `p.household_id AS householdId,h.name AS householdName,p.user_id AS userId,
	p.id AS participantId,p.name,u.email,n.settings,n.revision,n.follows_household AS follows,
	d.settings AS defaults,d.revision AS defaultsRevision`;

const DELIVERY_COLUMNS = `id,household_id AS householdId,user_id AS userId,attempts,body,
	built_at AS builtAt,idempotency_key AS idempotencyKey,lease_token AS leaseToken,
	settings_revision AS settingsRevision`;

/** Frees the facts of a summary that was never accepted, so a later one can include them. */
const CLOSE = `status='skipped',body=NULL,built_at=NULL,idempotency_key=NULL,settings_revision=NULL,
	lease_token=NULL,lease_until=NULL`;

export function findNotificationRecipient(
	database: D1Database,
	householdId: string,
	userId: string,
) {
	return database
		.prepare(`SELECT ${RECIPIENT_COLUMNS} ${RECIPIENTS} AND n.household_id=? AND n.user_id=?`)
		.bind(householdId, userId)
		.first<NotificationRecipient>();
}

/** Closes work that must not go out any more and removes expired records. */
export async function tidyNotificationDeliveries(database: D1Database, today: string, now: Date) {
	const timestamp = now.toISOString();
	// A day that ended without a built summary is over: today's starts again from current facts.
	const abandoned = `status='pending' AND (lease_until IS NULL OR lease_until<=?1) AND (
		(body IS NULL AND local_date<?2) OR (body IS NOT NULL AND built_at<=?3)
		OR NOT EXISTS (SELECT 1 ${RECIPIENTS}
		 AND n.household_id=notification_deliveries.household_id
		 AND n.user_id=notification_deliveries.user_id))`;
	const values = [timestamp, today, new Date(now.getTime() - REPEAT_LIMIT_MS).toISOString()];
	await database.batch([
		database
			.prepare(
				`DELETE FROM notification_items WHERE delivery_id IN (
				 SELECT id FROM notification_deliveries WHERE ${abandoned})`,
			)
			.bind(...values),
		database
			.prepare(`UPDATE notification_deliveries SET ${CLOSE},finished_at=?1 WHERE ${abandoned}`)
			.bind(...values),
		database
			.prepare("DELETE FROM notification_deliveries WHERE created_at<?")
			.bind(new Date(now.getTime() - RETENTION_MS).toISOString()),
	]);
}

/** Earlier summaries waiting for a retry, oldest first. */
export async function listNotificationRetries(database: D1Database, now: Date, limit: number) {
	const rows = await database
		.prepare(
			`SELECT id FROM notification_deliveries WHERE status='pending' AND next_attempt_at<=?1
			 AND (lease_until IS NULL OR lease_until<=?1) ORDER BY next_attempt_at,id LIMIT ?2`,
		)
		.bind(now.toISOString(), limit)
		.all<{ id: string }>();
	return rows.results.map(({ id }) => id);
}

/** Takes a retry for this run. Null when another run already has it or finished it. */
export function claimNotificationRetry(database: D1Database, id: string, now: Date) {
	return database
		.prepare(
			`UPDATE notification_deliveries SET attempts=attempts+1,lease_token=?2,lease_until=?3
			 WHERE id=?1 AND status='pending' AND next_attempt_at<=?4
			 AND (lease_until IS NULL OR lease_until<=?4) RETURNING ${DELIVERY_COLUMNS}`,
		)
		.bind(id, createId(), leaseEnd(now), now.toISOString())
		.first<NotificationDelivery>();
}

/** Oldest turn first, including empty digests. Otherwise the same people always miss the last hour. */
export async function listDueRecipients(
	database: D1Database,
	today: string,
	hour: number,
	limit: number,
) {
	const rows = await database
		.prepare(
			`SELECT ${RECIPIENT_COLUMNS} ${RECIPIENTS}
			 AND COALESCE(json_extract(CASE WHEN n.follows_household THEN d.settings ELSE n.settings END,
			  '$.hour'),${DEFAULT_NOTIFICATION_HOUR})<=?2
			 AND NOT EXISTS (SELECT 1 FROM notification_deliveries x
			  WHERE x.household_id=n.household_id AND x.user_id=n.user_id AND x.local_date=?1)
			 ORDER BY (SELECT MAX(x.local_date) FROM notification_deliveries x
			  WHERE x.household_id=n.household_id AND x.user_id=n.user_id),
			  n.household_id,n.user_id LIMIT ?3`,
		)
		.bind(today, hour, limit)
		.all<NotificationRecipient>();
	return rows.results;
}

/** Starts today's summary. Null when an overlapping run started it first. */
export function startNotificationDelivery(
	database: D1Database,
	recipient: NotificationRecipient,
	today: string,
	now: Date,
) {
	const timestamp = now.toISOString();
	return database
		.prepare(
			`INSERT INTO notification_deliveries
			 (id,household_id,user_id,local_date,next_attempt_at,lease_token,lease_until,created_at)
			 VALUES (?1,?2,?3,?4,?5,?6,?7,?5)
			 ON CONFLICT(household_id,user_id,local_date) DO NOTHING RETURNING ${DELIVERY_COLUMNS}`,
		)
		.bind(
			createId(),
			recipient.householdId,
			recipient.userId,
			today,
			timestamp,
			createId(),
			leaseEnd(now),
		)
		.first<NotificationDelivery>();
}

function leaseEnd(now: Date) {
	return new Date(now.getTime() + LEASE_MS).toISOString();
}

export async function listSentItems(database: D1Database, delivery: NotificationDelivery) {
	const rows = await database
		.prepare(
			"SELECT item_key AS itemKey FROM notification_items WHERE household_id=? AND user_id=?",
		)
		.bind(delivery.householdId, delivery.userId)
		.all<{ itemKey: string }>();
	return new Set(rows.results.map(({ itemKey }) => itemKey));
}

/**
 * Saves the exact message together with every fact it covers, before the provider sees it. False when
 * this run no longer holds the delivery. A fact that is already covered aborts the whole batch.
 */
export async function saveNotificationBody(
	database: D1Database,
	delivery: NotificationDelivery,
	message: { body: string; idempotencyKey: string; keys: string[]; settingsRevision: string },
	now: Date,
) {
	const [saved] = await database.batch([
		database
			.prepare(
				`UPDATE notification_deliveries SET body=?3,idempotency_key=?4,settings_revision=?5,
				 built_at=?6 WHERE id=?1 AND lease_token=?2 AND status='pending' AND body IS NULL`,
			)
			.bind(
				delivery.id,
				delivery.leaseToken,
				message.body,
				message.idempotencyKey,
				message.settingsRevision,
				now.toISOString(),
			),
		database
			.prepare(
				`INSERT INTO notification_items (household_id,user_id,item_key,delivery_id)
				 SELECT x.household_id,x.user_id,k.value,x.id FROM notification_deliveries x
				 JOIN json_each(?4) k WHERE x.id=?1 AND x.lease_token=?2 AND x.idempotency_key=?3`,
			)
			.bind(delivery.id, delivery.leaseToken, message.idempotencyKey, JSON.stringify(message.keys)),
	]);
	return saved.meta.changes === 1;
}

/** Last check before the request: the lease still holds and the person may still receive it. */
export async function confirmNotificationRecipient(
	database: D1Database,
	delivery: NotificationDelivery,
	now: Date,
) {
	const [held, recipient] = await database.batch([
		database
			.prepare(
				`UPDATE notification_deliveries SET lease_until=?3
				 WHERE id=?1 AND lease_token=?2 AND status='pending' RETURNING id`,
			)
			.bind(delivery.id, delivery.leaseToken, leaseEnd(now)),
		database
			.prepare(`SELECT ${RECIPIENT_COLUMNS} ${RECIPIENTS} AND n.household_id=? AND n.user_id=?`)
			.bind(delivery.householdId, delivery.userId),
	]);
	if (!held.results.length) return { kind: "lost" } as const;
	const row = recipient.results[0] as NotificationRecipient | undefined;
	return row ? ({ kind: "allowed", recipient: row } as const) : ({ kind: "revoked" } as const);
}

export async function finishNotificationDelivery(
	database: D1Database,
	delivery: NotificationDelivery,
	status: "empty" | "sent",
	now: Date,
) {
	await database
		.prepare(
			`UPDATE notification_deliveries SET status=?3,finished_at=?4,body=NULL,built_at=NULL,
			 idempotency_key=NULL,settings_revision=NULL,lease_token=NULL,lease_until=NULL
			 WHERE id=?1 AND lease_token=?2 AND status='pending'`,
		)
		.bind(delivery.id, delivery.leaseToken, status, now.toISOString())
		.run();
}

/** Keeps the message for an identical retry. The provider may already have it. */
export async function postponeNotificationDelivery(
	database: D1Database,
	delivery: NotificationDelivery,
	next: Date,
) {
	await database
		.prepare(
			`UPDATE notification_deliveries SET next_attempt_at=?3,lease_token=NULL,lease_until=NULL
			 WHERE id=?1 AND lease_token=?2 AND status='pending'`,
		)
		.bind(delivery.id, delivery.leaseToken, next.toISOString())
		.run();
}

/**
 * Discards a message that was not delivered and frees its facts. With `next`, a later run writes a
 * new one from current facts. Without it, the person can no longer receive this summary.
 */
export async function releaseNotificationDelivery(
	database: D1Database,
	delivery: NotificationDelivery,
	now: Date,
	next: Date | null,
) {
	const held = "id=?1 AND lease_token=?2 AND status='pending'";
	await database.batch([
		database
			.prepare(
				`DELETE FROM notification_items WHERE delivery_id IN (
				 SELECT id FROM notification_deliveries WHERE ${held})`,
			)
			.bind(delivery.id, delivery.leaseToken),
		next
			? database
					.prepare(
						`UPDATE notification_deliveries SET next_attempt_at=?3,body=NULL,built_at=NULL,
						 idempotency_key=NULL,settings_revision=NULL,lease_token=NULL,lease_until=NULL
						 WHERE ${held}`,
					)
					.bind(delivery.id, delivery.leaseToken, next.toISOString())
			: database
					.prepare(`UPDATE notification_deliveries SET ${CLOSE},finished_at=?3 WHERE ${held}`)
					.bind(delivery.id, delivery.leaseToken, now.toISOString()),
	]);
}
