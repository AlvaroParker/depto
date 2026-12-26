import { z } from "zod";
import {
	DEFAULT_NOTIFICATION_HOUR,
	DEFAULT_NOTIFICATION_LEAD_DAYS,
	FIRST_NOTIFICATION_HOUR,
	LAST_NOTIFICATION_HOUR,
	NOTIFICATION_KIND_KEYS,
	NOTIFICATION_LEAD_DAYS,
	type NotificationKind,
} from "@/lib/const/notifications";

const kinds = z.record(z.enum(NOTIFICATION_KIND_KEYS), z.boolean());

const choices = {
	hour: z.number().int().min(FIRST_NOTIFICATION_HOUR).max(LAST_NOTIFICATION_HOUR),
	kinds,
	leadDays: z
		.number()
		.refine((days) => NOTIFICATION_LEAD_DAYS.some((option) => option === days), "Elige un plazo."),
};

/** What a person sees and edits. */
export const NotificationChoicesSchema = z.strictObject(choices);
export type NotificationChoices = z.infer<typeof NotificationChoicesSchema>;

// Room for the membership date that the personal revision includes.
const revision = z.string().max(128).nullable();

/** Shown when a tab's choices are no longer the saved ones. */
export const STALE_NOTIFICATION_SETTINGS =
	"Estos avisos cambiaron en otra pestaña o dispositivo. Carga la versión actual.";

/** The revision the browser last saw, so a stale tab cannot turn mail back on. */
export const NotificationDefaultsInputSchema = z.strictObject({ ...choices, revision });
export type NotificationDefaultsInput = z.infer<typeof NotificationDefaultsInputSchema>;

export const NotificationPreferencesInputSchema = z.strictObject({
	...choices,
	enabled: z.boolean(),
	followsHousehold: z.boolean(),
	revision,
});
export type NotificationPreferencesInput = z.infer<typeof NotificationPreferencesInputSchema>;

/** Stored choices. `since` is when each kind was last turned on, so earlier events stay silent. */
export const StoredNotificationSettingsSchema = NotificationChoicesSchema.extend({
	since: z.record(z.enum(NOTIFICATION_KIND_KEYS), z.string()),
});
export type StoredNotificationSettings = z.infer<typeof StoredNotificationSettingsSchema>;

export function everyKind<T>(value: (kind: NotificationKind) => T) {
	return Object.fromEntries(NOTIFICATION_KIND_KEYS.map((kind) => [kind, value(kind)])) as Record<
		NotificationKind,
		T
	>;
}

/** What following the household means until an admin changes it. */
export const INITIAL_NOTIFICATION_CHOICES: NotificationChoices = {
	hour: DEFAULT_NOTIFICATION_HOUR,
	kinds: everyKind(() => true),
	leadDays: DEFAULT_NOTIFICATION_LEAD_DAYS,
};

export interface NotificationDefaults extends NotificationChoices {
	revision: string | null;
}

export interface NotificationPreferences extends NotificationChoices {
	enabled: boolean;
	followsHousehold: boolean;
	revision: string | null;
}

export interface NotificationSettingsView {
	defaults: NotificationDefaults;
	email: string | null;
	emailVerified: boolean;
	lastSentAt: string | null;
	preferences: NotificationPreferences;
}
