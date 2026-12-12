import "server-only";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { auth } from "@/auth";
import { HOUSEHOLD_COOKIE, resolveSessionHousehold } from "@/lib/auth/household";
import type { SessionActor } from "@/lib/types/actor";
import type { HouseholdMembership } from "@/lib/types/household";
import type { SessionUser } from "@/lib/types/user";

type SignedInContext = {
	account: SessionUser;
	recoveryEmailVerified: boolean;
	remembered: boolean;
	sessionId: string;
} & (
	| { kind: "no_household" }
	| { kind: "household_required"; memberships: HouseholdMembership[] }
	| {
			actor: SessionActor;
			kind: "household";
			membership: HouseholdMembership;
			memberships: HouseholdMembership[];
	  }
);

type PageContext = { kind: "anonymous" } | SignedInContext;

/** Resolves the signed-in account and its selected household once per server render. */
export const getPageContext = cache(async (): Promise<PageContext> => {
	const session = await auth();
	if (session?.storageUnavailable) throw new Error("Could not load account session.");
	if (!session?.user) return { kind: "anonymous" };
	const account: SessionUser = {
		displayName: session.user.displayName,
		id: session.user.id,
		username: session.user.username,
	};
	const signedIn = {
		account,
		recoveryEmailVerified: session.recoveryEmailVerified,
		remembered: session.remembered,
		sessionId: session.sessionId,
	};
	const requested = (await cookies()).get(HOUSEHOLD_COOKIE)?.value;
	const household = await resolveSessionHousehold(account.id, requested);
	if (household.kind === "storage_error") throw new Error("Could not load household memberships.");
	if (household.kind === "none") return { ...signedIn, kind: "no_household" };
	if (household.kind === "required") {
		return { ...signedIn, kind: "household_required", memberships: household.memberships };
	}
	return {
		...signedIn,
		actor: {
			displayName: account.displayName,
			householdId: household.membership.householdId,
			householdRole: household.membership.role,
			participantId: household.membership.participantId,
			source: "session",
			userId: account.id,
			username: account.username,
		},
		kind: "household",
		membership: household.membership,
		memberships: household.memberships,
	};
});

/** For pages that show household data. Sends the visitor to choose or create a household. */
export async function requireHouseholdPage(): Promise<Extract<PageContext, { kind: "household" }>> {
	const context = await getPageContext();
	if (context.kind === "anonymous") redirect("/login");
	if (context.kind !== "household") redirect("/households");
	return context;
}

export async function requireAccountPage(): Promise<SignedInContext> {
	const context = await getPageContext();
	if (context.kind === "anonymous") redirect("/login");
	return context;
}
