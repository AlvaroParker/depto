import { z } from "zod";
import type { HouseholdRole } from "@/lib/const/roles";

export const OAuthScopeSchema = z.enum([
	"bills:observe",
	"bills:read",
	"budgets:read",
	"expenses:read",
	"expenses:write",
	"reimbursements:preview",
	"reimbursements:write",
	"settlements:read",
	"statements:read",
	"drafts:read",
	"drafts:write",
	"offline_access",
]);

export type OAuthScope = z.infer<typeof OAuthScopeSchema>;

export interface OAuthClient {
	clientSecretHash: string | null;
	createdAt: string;
	grantTypes: ("authorization_code" | "refresh_token")[];
	id: string;
	lastUsedAt: string | null;
	name: string;
	redirectUris: string[];
	responseTypes: ["code"];
	scopes: OAuthScope[];
	revokedAt: string | null;
	tokenEndpointAuthMethod: "none" | "client_secret_post";
}

export interface OAuthGrantSummary {
	accessExpiresAt: string | null;
	refreshExpiresAt: string | null;
	status: "active" | "refreshable" | "awaiting_exchange" | "expired";
	refreshReuseDetected: boolean;
	/** Public registration identifier. Names are chosen by the application and can repeat. */
	clientId: string;
	clientName: string;
	createdAt: string;
	householdName: string;
	id: string;
	lastUsedAt: string | null;
	scopes: OAuthScope[];
}

/** A token's account acting through its active membership in the grant's household. */
export interface OAuthAccessTokenPrincipal {
	clientId: string;
	/** Scopes of the consent. `scopes` are this token's, which a refresh may have reduced. */
	consentedScopes: OAuthScope[];
	grantId: string;
	householdId: string;
	householdName: string;
	householdRole: HouseholdRole;
	participantId: string;
	resource: string;
	scopes: OAuthScope[];
	userId: string;
	username: string;
	displayName: string;
}
