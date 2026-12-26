import type { OAuthScope } from "@/lib/types/oauth";

export const AUTHORIZATION_CODE_TTL_SECONDS = 5 * 60;
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
export const LAST_USE_WRITE_INTERVAL_SECONDS = 60 * 60;
export const OAUTH_CREDENTIAL_BYTES = 32;

/** Every scope that existed before drafts reached MCP. */
export const ORIGINAL_OAUTH_SCOPES = [
	"expenses:read",
	"expenses:write",
	"reimbursements:write",
	"offline_access",
] as const satisfies readonly OAuthScope[];

/** Drafts can be private, so no earlier permission covers them. */
export const DRAFT_READ_SCOPES = ["drafts:read"] as const satisfies readonly OAuthScope[];
/** Every change answers with the draft, so writing also requires permission to read it. */
export const DRAFT_WRITE_SCOPES = [
	"drafts:read",
	"drafts:write",
] as const satisfies readonly OAuthScope[];
/** Publishing records an expense. */
export const DRAFT_PUBLISH_SCOPES = [
	"drafts:read",
	"drafts:write",
	"expenses:write",
] as const satisfies readonly OAuthScope[];

// Frozen, so that registering without a scope list keeps its meaning. Every later permission
// requires explicit registration and consent.
export const DEFAULT_CLIENT_SCOPES = [
	...ORIGINAL_OAUTH_SCOPES,
	...DRAFT_WRITE_SCOPES,
] as const satisfies readonly OAuthScope[];

export const OAUTH_SCOPES = [
	...DEFAULT_CLIENT_SCOPES,
	"bills:read",
	"bills:observe",
	"reimbursements:preview",
	"settlements:read",
	"statements:read",
	"budgets:read",
] as const satisfies readonly OAuthScope[];

export const DEFAULT_OAUTH_SCOPE: OAuthScope = "expenses:read";
