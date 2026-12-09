import "server-only";

import { HOUSEHOLD_HEADER } from "@/lib/api/household-header";
import { listActiveMemberships } from "@/lib/db/households";
import type { HouseholdMembership } from "@/lib/types/household";

/** Remembers the household a browser is working in. It is a preference, never an authorization. */
export const HOUSEHOLD_COOKIE = "depto-household";

const HOUSEHOLD_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

type HouseholdResolution =
	| { kind: "selected"; membership: HouseholdMembership; memberships: HouseholdMembership[] }
	| { kind: "required"; memberships: HouseholdMembership[] }
	| { kind: "none" }
	| { kind: "storage_error" };

/**
 * Picks the household for a browser session from current memberships. A remembered choice wins
 * only while the account is still an active member there. One membership needs no choice.
 *
 * A tab names the household it was rendered for. It never falls back to another household, and
 * once the browser has switched to a different current household, the tab's layout and pages may
 * disagree, so it gets no household until it reloads.
 */
export async function resolveSessionHousehold(
	userId: string,
	rememberedHouseholdId: string | null | undefined,
	tabHouseholdId?: string | null,
): Promise<HouseholdResolution> {
	const memberships = await listActiveMemberships(userId);
	if (memberships.err) return { kind: "storage_error" };
	if (memberships.val.length === 0) return { kind: "none" };
	const find = (id: string | null | undefined) =>
		id ? memberships.val.find((membership) => membership.householdId === id) : undefined;
	const remembered = find(rememberedHouseholdId);
	if (tabHouseholdId) {
		const tab = find(tabHouseholdId);
		if (!tab || (remembered && remembered !== tab)) {
			return { kind: "required", memberships: memberships.val };
		}
		return { kind: "selected", membership: tab, memberships: memberships.val };
	}
	if (remembered) return { kind: "selected", membership: remembered, memberships: memberships.val };
	if (memberships.val.length === 1) {
		return { kind: "selected", membership: memberships.val[0], memberships: memberships.val };
	}
	return { kind: "required", memberships: memberships.val };
}

export function readTabHousehold(request: Request): string | null {
	return request.headers.get(HOUSEHOLD_HEADER);
}

export function readHouseholdCookie(request: Request): string | null {
	const header = request.headers.get("cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const [name, ...value] = part.trim().split("=");
		if (name === HOUSEHOLD_COOKIE) {
			try {
				return decodeURIComponent(value.join("="));
			} catch {
				return null;
			}
		}
	}
	return null;
}

export function householdCookieOptions(secure: boolean) {
	return {
		httpOnly: true,
		maxAge: HOUSEHOLD_COOKIE_MAX_AGE_SECONDS,
		path: "/",
		sameSite: "lax" as const,
		secure,
	};
}
