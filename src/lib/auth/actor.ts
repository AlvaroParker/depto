import "server-only";

import { auth } from "@/auth";
import { ACCOUNT_HEADER } from "@/lib/api/household-header";
import {
	readHouseholdCookie,
	readTabHousehold,
	resolveSessionHousehold,
} from "@/lib/auth/household";
import { findAccessTokenPrincipal } from "@/lib/db/oauth";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import type { AuthenticatedActor } from "@/lib/types/actor";
import type { HouseholdSummary } from "@/lib/types/household";
import type { OAuthScope } from "@/lib/types/oauth";
import type { SessionUser } from "@/lib/types/user";

export type ActorAuthenticationResult =
	| { actor: AuthenticatedActor; kind: "authenticated" }
	| { kind: "forbidden"; requestedScopes: OAuthScope[] }
	| { households: HouseholdSummary[]; kind: "household_required" }
	| { kind: "no_household" }
	| { kind: "storage_error" }
	| { kind: "unauthenticated" };

/**
 * Session cookies ride along on cross-site requests, so a browser write must come from this
 * application's own origin. Requests without an Origin header are not from a cross-site page.
 */
export function isCrossOriginWrite(request: Request): boolean {
	if (request.method === "GET" || request.method === "HEAD") return false;
	const origin = request.headers.get("origin");
	if (origin === null) return false;
	// Dev servers may rewrite request.url to localhost, so compare with the Host the browser used.
	const host = request.headers.get("host") ?? new URL(request.url).host;
	try {
		return new URL(origin).host !== host;
	} catch {
		return true;
	}
}

type AccountAuthenticationResult =
	| { account: SessionUser; kind: "authenticated"; sessionId: string }
	| { kind: "storage_error" }
	| { kind: "unauthenticated" };

/**
 * Resolves who is acting and in which household. Bearer tokens act in the household bound to
 * their grant; browser sessions act in their selected household. Either way the membership must
 * still be active, so removing someone ends their access on the next request.
 */
export async function authenticateRequestActor(
	request: Request,
	options: { allowBearer?: boolean; requiredScope?: OAuthScope } = {},
): Promise<ActorAuthenticationResult> {
	const authorization = request.headers.get("authorization");
	if (authorization !== null) {
		if (options.allowBearer === false) return { kind: "unauthenticated" };
		const matched = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
		if (!matched) return { kind: "unauthenticated" };
		let resource: string;
		try {
			resource = getOAuthOrigin(request);
		} catch {
			return { kind: "storage_error" };
		}
		const principal = await findAccessTokenPrincipal(await sha256Base64Url(matched[1]), resource);
		if (principal.err) return { kind: "storage_error" };
		if (!principal.val) return { kind: "unauthenticated" };
		if (options.requiredScope && !principal.val.scopes.includes(options.requiredScope)) {
			// A new consent replaces this grant, even if the current token has fewer scopes.
			return {
				kind: "forbidden",
				requestedScopes: [
					...principal.val.consentedScopes,
					...principal.val.scopes,
					options.requiredScope,
				],
			};
		}
		return {
			actor: {
				clientId: principal.val.clientId,
				consentedScopes: new Set(principal.val.consentedScopes),
				displayName: principal.val.displayName,
				grantId: principal.val.grantId,
				householdId: principal.val.householdId,
				householdName: principal.val.householdName,
				householdRole: principal.val.householdRole,
				participantId: principal.val.participantId,
				scopes: new Set(principal.val.scopes),
				source: "oauth",
				userId: principal.val.userId,
				username: principal.val.username,
			},
			kind: "authenticated",
		};
	}
	const session = await authenticateRequestAccount(request);
	if (session.kind !== "authenticated") return session;
	const household = await resolveSessionHousehold(
		session.account.id,
		readHouseholdCookie(request),
		readTabHousehold(request),
	);
	if (household.kind === "storage_error") return { kind: "storage_error" };
	if (household.kind === "none") return { kind: "no_household" };
	if (household.kind === "required") {
		return {
			households: household.memberships.map(({ householdId, householdName }) => ({
				id: householdId,
				name: householdName,
			})),
			kind: "household_required",
		};
	}
	return {
		actor: {
			displayName: session.account.displayName,
			householdId: household.membership.householdId,
			householdRole: household.membership.role,
			participantId: household.membership.participantId,
			source: "session",
			userId: session.account.id,
			username: session.account.username,
		},
		kind: "authenticated",
	};
}

/** Account-level routes (households, invitations, connections) need a session, not a household. */
export async function authenticateRequestAccount(
	request: Request,
): Promise<AccountAuthenticationResult> {
	if (request.headers.get("authorization") !== null || isCrossOriginWrite(request)) {
		return { kind: "unauthenticated" };
	}
	const session = await auth();
	if (session?.storageUnavailable) return { kind: "storage_error" };
	const tabAccount = request.headers.get(ACCOUNT_HEADER);
	if (!session?.user || (tabAccount !== null && tabAccount !== session.user.id)) {
		return { kind: "unauthenticated" };
	}
	return {
		account: {
			displayName: session.user.displayName,
			id: session.user.id,
			username: session.user.username,
		},
		kind: "authenticated",
		sessionId: session.sessionId,
	};
}
