import "server-only";

import { findTelegramAccountByTelegramUserId, type TelegramExpenseActor } from "@/lib/db/telegram";
import type { TelegramHouseholdChoiceDto } from "./expense-contract";

export type TelegramActorResolution =
	| { actor: TelegramExpenseActor; householdName: string; kind: "found" }
	| { households: TelegramHouseholdChoiceDto[]; kind: "household_required" }
	| { kind: "storage_error" | "unauthorized" };

/**
 * Resolves the Telegram caller's membership. A requested household must be one the account still
 * belongs to; it never falls back to another household. Without a request, an account with a
 * single household keeps working, and an account with several must choose.
 */
export async function resolveTelegramActor(
	telegramUserId: string,
	householdId: string | undefined,
	database: D1Database,
): Promise<TelegramActorResolution> {
	const account = await findTelegramAccountByTelegramUserId(telegramUserId, database);
	if (account.err) return { kind: "storage_error" };
	if (!account.val || account.val.memberships.length === 0) return { kind: "unauthorized" };
	const memberships = account.val.memberships;
	const membership = householdId
		? memberships.find((candidate) => candidate.householdId === householdId)
		: memberships.length === 1
			? memberships[0]
			: undefined;
	if (!membership) {
		return {
			households: memberships.map(({ householdId: id, householdName: name }) => ({ id, name })),
			kind: "household_required",
		};
	}
	return {
		actor: {
			displayName: account.val.displayName,
			householdId: membership.householdId,
			householdRole: membership.role,
			participantId: membership.participantId,
			userId: account.val.userId,
			username: account.val.username,
		},
		householdName: membership.householdName,
		kind: "found",
	};
}
