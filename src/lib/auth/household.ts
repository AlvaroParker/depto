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
 */
export async function resolveSessionHousehold(
	userId: string,
	requestedHouseholdId: string | null | undefined,
	options: { explicit?: boolean } = {},
): Promise<HouseholdResolution> {
	const memberships = await listActiveMemberships(userId);
	if (memberships.err) return { kind: "storage_error" };
	if (memberships.val.length === 0) return { kind: "none" };
	const requested = requestedHouseholdId
		? memberships.val.find((membership) => membership.householdId === requestedHouseholdId)
		: undefined;
	if (requested) return { kind: "selected", membership: requested, memberships: memberships.val };
	// A page that names its household must never be redirected to a different one.
	if (requestedHouseholdId && options.explicit) {
		return { kind: "required", memberships: memberships.val };
	}
	if (memberships.val.length === 1) {
		return { kind: "selected", membership: memberships.val[0], memberships: memberships.val };
	}
	return { kind: "required", memberships: memberships.val };
}

/** The household a request targets: the page's explicit choice, or the browser's remembered one. */
export function readRequestedHousehold(request: Request): { explicit: boolean; id: string | null } {
	const explicit = request.headers.get(HOUSEHOLD_HEADER);
	return explicit
		? { explicit: true, id: explicit }
		: { explicit: false, id: readHouseholdCookie(request) };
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
