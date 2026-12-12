import "server-only";

import { issueEmailVerificationLink, issuePasswordResetLink } from "@/lib/db/account-links";
import { getBindings } from "@/lib/db/bindings";
import {
	type AccountMailConfig,
	getAccountMailConfig,
	sendAccountLink,
} from "@/lib/email/account-links";
import type { EmailVerificationOutcome } from "@/lib/types/account-email";

export function isAccountMailAvailable(): boolean {
	return getAccountMailConfig(getBindings()) !== null;
}

/** Sends the account owner a link to confirm their current address, and reports what happened. */
export async function sendEmailVerification(
	userId: string,
	expectedEmail?: string,
): Promise<EmailVerificationOutcome> {
	const bindings = getBindings();
	const config = getAccountMailConfig(bindings);
	if (!config) return "mail_unavailable";
	const issued = await issueEmailVerificationLink(userId, bindings.DB, new Date(), expectedEmail);
	if (issued.err) return "storage_error";
	if (issued.val.kind !== "issued") return issued.val.kind;
	const delivery = await sendAccountLink(issued.val.link, config);
	return delivery.kind === "sent" ? "sent" : "mail_failed";
}

/**
 * Sends a reset link if the username or email belongs to an account that can recover itself. It
 * reports nothing to its caller: the visitor must not learn whether the account exists.
 */
export async function sendPasswordRecovery(
	identifier: string,
	{ config, database }: { config: AccountMailConfig; database: D1Database },
): Promise<void> {
	const issued = await issuePasswordResetLink(identifier, database);
	if (issued.err) {
		console.error(JSON.stringify({ event: "password_recovery_failed" }));
		return;
	}
	// Nobody is waiting for this response, so it can afford one more attempt.
	if (issued.val.kind === "issued") {
		await sendAccountLink(issued.val.link, config, { attempts: 3, retryDelayMs: 1_000 });
	}
}
