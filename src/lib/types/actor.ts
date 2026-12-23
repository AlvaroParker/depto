import type { HouseholdRole } from "@/lib/const/roles";
import type { OAuthScope } from "@/lib/types/oauth";

/** An account acting through its active membership in one household. */
interface HouseholdActor {
	displayName: string;
	householdId: string;
	householdRole: HouseholdRole;
	participantId: string;
	userId: string;
	username: string;
}

/** The membership fields that household services need to authorize and attribute a change. */
export type MemberActor = Pick<HouseholdActor, "householdId" | "participantId" | "userId"> & {
	/**
	 * Set only by `authenticateFormerMember`, for a web session of someone whose access ended. Only
	 * the operations that settle their own obligations accept it; every other write still requires an
	 * active membership and refuses it.
	 */
	former?: true;
};

/** Someone whose access ended, settling what is still open between them and the others. */
export interface FormerActor extends MemberActor {
	accessEndedAt: string | null;
	former: true;
	householdName: string;
}

export interface SessionActor extends HouseholdActor {
	source: "session";
}

/** OAuth actors are bound to the household chosen when the grant was approved. */
export interface OAuthActor extends HouseholdActor {
	clientId: string;
	/** What the person accepted. A refreshed token may act with fewer `scopes` than these. */
	consentedScopes: ReadonlySet<OAuthScope>;
	grantId: string;
	householdName: string;
	scopes: ReadonlySet<OAuthScope>;
	source: "oauth";
}

export type AuthenticatedActor = SessionActor | OAuthActor;
