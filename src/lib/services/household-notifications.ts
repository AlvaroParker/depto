import "server-only";

import { FIRST_NOTIFICATION_HOUR, LAST_NOTIFICATION_HOUR } from "@/lib/const/notifications";
import {
	claimNotificationRetry,
	confirmNotificationRecipient,
	findNotificationRecipient,
	finishNotificationDelivery,
	listDueRecipients,
	listNotificationRetries,
	listSentItems,
	postponeNotificationDelivery,
	releaseNotificationDelivery,
	saveNotificationBody,
	startNotificationDelivery,
	tidyNotificationDeliveries,
	type NotificationDelivery,
	type NotificationRecipient,
} from "@/lib/db/notification-deliveries";
import { HouseholdFacts } from "@/lib/db/notification-facts";
import {
	effectiveNotificationSettings,
	notificationSettingsRevision,
} from "@/lib/db/notification-settings";
import { safeDbCall } from "@/lib/db/safe-db-call";
import {
	buildHouseholdNotice,
	getNoticeMailConfig,
	sendHouseholdNotice,
	type NoticeMailConfig,
} from "@/lib/email/household-notice";
import { buildNotificationDigest } from "@/lib/services/notification-digest";
import { santiagoDate } from "@/lib/types/household-bills";
import { santiagoHour } from "@/lib/util/santiago";

/** Bounds the work of one run. Unserved people come first in their next eligible window. */
const MAX_PEOPLE_PER_RUN = 10;

/** With this many unanswered requests in a row the provider is down, so the rest waits. */
const MAX_CONSECUTIVE_FAILURES = 2;

/** Refusals that concern the whole installation, such as a revoked key or an exhausted quota. */
const INSTALLATION_REFUSALS = new Set([401, 403, 429]);

export interface NotificationRunSummary {
	empty: number;
	failed: number;
	sent: number;
	skipped: number;
}

type DeliveryOutcome = "empty" | "sent" | "skipped" | "refused" | "unanswered" | "installation";

interface NotificationRun {
	config: NoticeMailConfig;
	database: D1Database;
	facts: (householdId: string) => HouseholdFacts;
	fetcher: typeof fetch;
	now: () => Date;
}

// The schedule is hourly: try again on the next run, then leave one, two and three hours between.
function nextAttempt(delivery: NotificationDelivery, now: Date): Date {
	const minutes = [30, 90, 150, 210][Math.min(delivery.attempts, 4) - 1];
	return new Date(now.getTime() + minutes * 60_000);
}

async function deliver(
	run: NotificationRun,
	delivery: NotificationDelivery,
	recipient: NotificationRecipient,
): Promise<DeliveryOutcome> {
	const { config, database, facts } = run;
	const settingsRevision = notificationSettingsRevision(recipient);
	let { body, idempotencyKey } = delivery;
	// New choices or a new address replace a message written for the old ones.
	const outdated =
		delivery.settingsRevision !== settingsRevision ||
		(JSON.parse(body ?? "{}") as { to?: string[] }).to?.[0] !== recipient.email;
	if (body && outdated) {
		await releaseNotificationDelivery(database, delivery, run.now(), run.now());
		return "skipped";
	}
	if (!body || !idempotencyKey) {
		const digest = await buildNotificationDigest(
			facts(recipient.householdId),
			recipient,
			effectiveNotificationSettings(recipient),
			await listSentItems(database, delivery),
		);
		if (!digest.keys.length) {
			await finishNotificationDelivery(database, delivery, "empty", run.now());
			return "empty";
		}
		body = buildHouseholdNotice(
			{
				asOf: run.now(),
				email: recipient.email,
				householdId: recipient.householdId,
				householdName: recipient.householdName,
				recipientName: recipient.name,
				sections: digest.sections,
			},
			config,
		);
		idempotencyKey = `household-notice/${delivery.id}/${delivery.attempts}`;
		const saved = await saveNotificationBody(
			database,
			delivery,
			{ body, idempotencyKey, keys: digest.keys, settingsRevision },
			run.now(),
		);
		if (!saved) return "skipped";
	}

	const check = await confirmNotificationRecipient(database, delivery, run.now());
	if (check.kind === "lost") return "skipped";
	if (check.kind === "revoked") {
		await releaseNotificationDelivery(database, delivery, run.now(), null);
		return "skipped";
	}
	if (
		check.recipient.email !== recipient.email ||
		notificationSettingsRevision(check.recipient) !== settingsRevision
	) {
		await releaseNotificationDelivery(database, delivery, run.now(), run.now());
		return "skipped";
	}

	const result = await sendHouseholdNotice(body, idempotencyKey, config, run.fetcher);
	const now = run.now();
	if (result.kind === "sent") {
		await finishNotificationDelivery(database, delivery, "sent", now);
		return "sent";
	}
	// Never log the person, the household, or the message.
	console.error(
		JSON.stringify({
			attempts: delivery.attempts,
			event: "household_notification_failed",
			result: result.kind,
			status: result.status,
		}),
	);
	if (result.kind === "uncertain") {
		await postponeNotificationDelivery(database, delivery, nextAttempt(delivery, now));
		return "unanswered";
	}
	await releaseNotificationDelivery(database, delivery, now, nextAttempt(delivery, now));
	return INSTALLATION_REFUSALS.has(result.status) ? "installation" : "refused";
}

/**
 * Sends each person at most one summary per household and Santiago day. Safe to run twice, to
 * overlap, or to stop at any point: unfinished work stays in D1 and the next hourly run resumes it.
 */
export function sendDueHouseholdNotifications(
	database: D1Database,
	bindings: Parameters<typeof getNoticeMailConfig>[0],
	options: { fetcher?: typeof fetch; now?: () => Date } = {},
) {
	return safeDbCall(async (): Promise<NotificationRunSummary> => {
		const now = options.now ?? (() => new Date());
		const started = now();
		const today = santiagoDate(started);
		const hour = santiagoHour(started);
		const summary: NotificationRunSummary = { empty: 0, failed: 0, sent: 0, skipped: 0 };
		await tidyNotificationDeliveries(database, today, started);
		const config = getNoticeMailConfig(bindings);
		// Without mail nothing is marked as sent, so no fact is lost while it is being configured.
		if (!config || hour < FIRST_NOTIFICATION_HOUR || hour > LAST_NOTIFICATION_HOUR) return summary;

		const households = new Map<string, HouseholdFacts>();
		const run: NotificationRun = {
			config,
			database,
			facts(householdId) {
				let facts = households.get(householdId);
				if (!facts) {
					facts = new HouseholdFacts(householdId, today, database);
					households.set(householdId, facts);
				}
				return facts;
			},
			// Workers requires `fetch` to keep its global receiver.
			fetcher: options.fetcher ?? ((input, init) => fetch(input, init)),
			now,
		};
		let unanswered = 0;
		/** False when the rest of this run should wait. */
		const attempt = async (
			delivery: NotificationDelivery | null,
			recipient: NotificationRecipient | null,
		): Promise<boolean> => {
			if (!delivery) return true;
			if (!recipient) {
				await releaseNotificationDelivery(database, delivery, now(), null);
				summary.skipped += 1;
				return true;
			}
			let outcome: DeliveryOutcome;
			try {
				outcome = await deliver(run, delivery, recipient);
			} catch {
				// One household's data must not stop the others. If the message was already saved it
				// stays queued, and otherwise it is written again from current facts.
				console.error(JSON.stringify({ event: "household_notification_interrupted" }));
				await postponeNotificationDelivery(database, delivery, nextAttempt(delivery, now()));
				outcome = "refused";
			}
			if (outcome === "empty" || outcome === "sent" || outcome === "skipped") {
				summary[outcome] += 1;
				unanswered = 0;
				return true;
			}
			summary.failed += 1;
			unanswered = outcome === "unanswered" ? unanswered + 1 : 0;
			return outcome !== "installation" && unanswered < MAX_CONSECUTIVE_FAILURES;
		};

		const retries = await listNotificationRetries(database, started, MAX_PEOPLE_PER_RUN);
		// Keep a slot for an unserved member even if retries fill the last run of the day.
		const due = await listDueRecipients(
			database,
			today,
			hour,
			Math.max(1, MAX_PEOPLE_PER_RUN - retries.length),
		);
		if (due.length && retries.length === MAX_PEOPLE_PER_RUN) retries.pop();
		for (const id of retries) {
			const delivery = await claimNotificationRetry(database, id, now());
			const recipient =
				delivery &&
				(await findNotificationRecipient(database, delivery.householdId, delivery.userId));
			if (!(await attempt(delivery, recipient))) return summary;
		}
		for (const recipient of due) {
			const delivery = await startNotificationDelivery(database, recipient, today, now());
			if (!(await attempt(delivery, recipient))) return summary;
		}
		return summary;
	});
}
