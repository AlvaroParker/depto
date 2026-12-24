import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql, activeMembershipSql } from "@/lib/db/membership-sql";
import { safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import {
	everyKind,
	INITIAL_NOTIFICATION_CHOICES,
	StoredNotificationSettingsSchema,
	type NotificationChoices,
	type NotificationDefaultsInput,
	type NotificationPreferencesInput,
	type NotificationSettingsView,
	type StoredNotificationSettings,
} from "@/lib/types/notifications";
import { createId } from "@/lib/util/ids";

/** The columns needed to resolve what one membership receives. Null defaults mean the initial ones. */
export interface NotificationSettingsRow {
	defaults: string | null;
	defaultsRevision: string | null;
	follows: number;
	revision: string;
	settings: string;
}

function parse(settings: string): StoredNotificationSettings {
	return StoredNotificationSettingsSchema.parse(JSON.parse(settings));
}

// An empty `since` never hides anything: each person's own opt-in date still applies.
function householdSettings(defaults: string | null): StoredNotificationSettings {
	return defaults
		? parse(defaults)
		: { ...INITIAL_NOTIFICATION_CHOICES, since: everyKind(() => "") };
}

/**
 * What this person receives and since when. A kind counts from the later of the person's choice and,
 * when following the household, the admin's. Turning something on never brings back older events.
 */
export function effectiveNotificationSettings(
	row: NotificationSettingsRow,
): StoredNotificationSettings {
	const own = parse(row.settings);
	if (!row.follows) return own;
	const household = householdSettings(row.defaults);
	return {
		...household,
		since: everyKind((kind) =>
			own.since[kind] > household.since[kind] ? own.since[kind] : household.since[kind],
		),
	};
}

/** Changes whenever a saved choice could change the content of a summary. */
export function notificationSettingsRevision(row: NotificationSettingsRow): string {
	return row.follows ? `${row.revision}/${row.defaultsRevision ?? ""}` : row.revision;
}

function choicesOf({ hour, kinds, leadDays }: NotificationChoices): NotificationChoices {
	return { hour, kinds, leadDays };
}

interface MemberRow extends Omit<NotificationSettingsRow, "follows" | "revision" | "settings"> {
	current: number;
	email: string | null;
	enabled: number | null;
	follows: number | null;
	joinedAt: string | null;
	lastSentAt: string | null;
	revision: string | null;
	settings: string | null;
	verified: number;
}

function readMember(actor: MemberActor, database: D1Database) {
	return database
		.prepare(
			`SELECT u.email,(u.email IS NOT NULL AND u.verified_email IS u.email) AS verified,
			 d.settings AS defaults,d.revision AS defaultsRevision,
			 n.enabled,n.follows_household AS follows,n.settings,n.revision,
			 p.joined_at AS joinedAt,(n.joined_at IS p.joined_at) AS current,
			 (SELECT MAX(finished_at) FROM notification_deliveries
			  WHERE household_id=p.household_id AND user_id=p.user_id AND status='sent') AS lastSentAt
			 FROM participants p JOIN app_users u ON u.id=p.user_id
			 LEFT JOIN notification_defaults d ON d.household_id=p.household_id
			 LEFT JOIN notification_preferences n ON n.household_id=p.household_id AND n.user_id=p.user_id
			 WHERE p.household_id=? AND p.user_id=? AND p.id=? AND ${activeMembershipSql("p")}`,
		)
		.bind(actor.householdId, actor.userId, actor.participantId)
		.first<MemberRow>();
}

/** Choices made before leaving a household do not count after coming back. */
function currentChoice(row: MemberRow): (NotificationSettingsRow & { enabled: number }) | null {
	return row.current && row.settings !== null && row.revision !== null && row.enabled !== null
		? {
				defaults: row.defaults,
				defaultsRevision: row.defaultsRevision,
				enabled: row.enabled,
				follows: row.follows ?? 1,
				revision: row.revision,
				settings: row.settings,
			}
		: null;
}

/**
 * What a tab must send back to save. It names the membership as well as the saved choice, so a page
 * opened before leaving cannot save after coming back, even when nothing had been saved yet.
 */
function preferencesRevision(row: MemberRow): string {
	return `${row.joinedAt ?? ""}/${currentChoice(row)?.revision ?? ""}`;
}

export function readNotificationSettings(actor: MemberActor, database = getDatabase()) {
	return safeDbCall(async (): Promise<NotificationSettingsView | null> => {
		const row = await readMember(actor, database);
		if (!row) return null;
		const household = choicesOf(householdSettings(row.defaults));
		const choice = currentChoice(row);
		return {
			defaults: { ...household, revision: row.defaultsRevision },
			email: row.email,
			emailVerified: Boolean(row.verified),
			lastSentAt: row.lastSentAt,
			preferences: {
				...(choice && !choice.follows ? choicesOf(parse(choice.settings)) : household),
				enabled: Boolean(choice?.enabled),
				followsHousehold: choice ? Boolean(choice.follows) : true,
				revision: preferencesRevision(row),
			},
		};
	});
}

/** False when the membership ended or changed, or someone saved a newer version first. */
export function saveNotificationPreferences(
	actor: MemberActor,
	input: NotificationPreferencesInput,
	database = getDatabase(),
	now = new Date(),
) {
	return safeDbCall(async () => {
		const row = await readMember(actor, database);
		if (!row || preferencesRevision(row) !== input.revision) return false;
		const timestamp = now.toISOString();
		const household = householdSettings(row.defaults);
		const choice = currentChoice(row);
		const before = choice?.enabled ? effectiveNotificationSettings(choice) : null;
		const next = choicesOf(input.followsHousehold ? household : input);
		const settings: StoredNotificationSettings = {
			...next,
			// Kinds that were already arriving keep their place, so saving never drops an event.
			since: everyKind((kind) =>
				before?.kinds[kind] && next.kinds[kind] ? before.since[kind] : timestamp,
			),
		};
		// The same membership must still hold the same choice when writing: leaving and coming back
		// meanwhile changes `joined_at`, and a choice from an earlier membership is only replaced.
		const result = await database
			.prepare(
				`INSERT INTO notification_preferences
				 (household_id,user_id,joined_at,enabled,follows_household,settings,revision,updated_at)
				 SELECT p.household_id,p.user_id,p.joined_at,?4,?5,?6,?7,?8 FROM participants p
				 WHERE p.household_id=?1 AND p.user_id=?2 AND p.id=?3 AND p.joined_at IS ?10
				 AND ${activeMembershipSql("p")}
				 ON CONFLICT(household_id,user_id) DO UPDATE SET joined_at=excluded.joined_at,
				 enabled=excluded.enabled,follows_household=excluded.follows_household,
				 settings=excluded.settings,revision=excluded.revision,updated_at=excluded.updated_at
				 WHERE CASE WHEN ?9 IS NULL
				   THEN notification_preferences.joined_at IS NOT excluded.joined_at
				   ELSE notification_preferences.joined_at IS excluded.joined_at
				     AND notification_preferences.revision=?9 END`,
			)
			.bind(
				actor.householdId,
				actor.userId,
				actor.participantId,
				Number(input.enabled),
				Number(input.followsHousehold),
				JSON.stringify(settings),
				createId(),
				timestamp,
				choice?.revision ?? null,
				row.joinedAt,
			)
			.run();
		return result.meta.changes === 1;
	});
}

/** False when the person no longer administers the household or another admin saved first. */
export function saveNotificationDefaults(
	actor: MemberActor,
	input: NotificationDefaultsInput,
	database = getDatabase(),
	now = new Date(),
) {
	return safeDbCall(async () => {
		const row = await readMember(actor, database);
		if (!row || row.defaultsRevision !== input.revision) return false;
		const timestamp = now.toISOString();
		const before = householdSettings(row.defaults);
		const settings: StoredNotificationSettings = {
			...choicesOf(input),
			since: everyKind((kind) =>
				before.kinds[kind] && input.kinds[kind] ? before.since[kind] : timestamp,
			),
		};
		const result = await database
			.prepare(
				`INSERT INTO notification_defaults (household_id,settings,revision,updated_at)
				 SELECT ?1,?3,?4,?5 WHERE ${activeAdminSql("?1", "?2")}
				 ON CONFLICT(household_id) DO UPDATE SET settings=excluded.settings,
				 revision=excluded.revision,updated_at=excluded.updated_at
				 WHERE notification_defaults.revision=?6`,
			)
			.bind(
				actor.householdId,
				actor.userId,
				JSON.stringify(settings),
				createId(),
				timestamp,
				input.revision,
			)
			.run();
		return result.meta.changes === 1;
	});
}
