import {
	SESSION_ABSOLUTE_MAX_MS,
	SESSION_IDLE_HOURS,
	SESSION_REMEMBERED_DAYS,
} from "@/lib/const/auth";

/** How long sessions last. The installation's operator chooses both values within fixed bounds. */
export interface SessionPolicy {
	/** An ordinary session ends after this many hours without activity. */
	idleHours: number;
	/** A remembered device stays signed in this many days from sign-in. */
	rememberedDays: number;
}

interface SessionTimes {
	createdAt: Date;
	lastSeenAt: Date;
	remembered: boolean;
}

const HOUR_MS = 60 * 60 * 1000;

function boundedInteger(
	value: string | undefined,
	bounds: { default: number; max: number; min: number },
): number {
	if (!value || !/^\d{1,6}$/.test(value.trim())) return bounds.default;
	return Math.min(bounds.max, Math.max(bounds.min, Number(value)));
}

export function getSessionPolicy(
	environment: Record<string, string | undefined> = process.env,
): SessionPolicy {
	return {
		idleHours: boundedInteger(environment.SESSION_IDLE_HOURS, SESSION_IDLE_HOURS),
		rememberedDays: boundedInteger(environment.SESSION_REMEMBERED_DAYS, SESSION_REMEMBERED_DAYS),
	};
}

export function sessionDeadline(
	times: Pick<SessionTimes, "createdAt" | "remembered">,
	policy: SessionPolicy,
): Date {
	const duration = times.remembered
		? policy.rememberedDays * 24 * HOUR_MS
		: SESSION_ABSOLUTE_MAX_MS;
	return new Date(times.createdAt.getTime() + duration);
}

export function sessionExpiry(times: SessionTimes, policy: SessionPolicy): Date {
	const deadline = sessionDeadline(times, policy);
	if (times.remembered) return deadline;
	return new Date(
		Math.min(times.lastSeenAt.getTime() + policy.idleHours * HOUR_MS, deadline.getTime()),
	);
}
