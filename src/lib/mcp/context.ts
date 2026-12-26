import { getBindings } from "@/lib/db/bindings";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import { serializeOAuthScopes } from "@/lib/oauth/validation";
import type { OAuthActor } from "@/lib/types/actor";
import type { OAuthScope } from "@/lib/types/oauth";
import { acquireMcpFile, type McpFileInput } from "./files";
import { mcpBusinessError } from "./results";

export const receiptTypes = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
export const proofTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export function hasScopes(actor: OAuthActor, scopes: readonly OAuthScope[]) {
	return scopes.every((scope) => actor.scopes.has(scope));
}

/**
 * Requires every scope. A new consent replaces the connection's previous one for the household, so
 * the challenge also names what the person already accepted and following it never loses a
 * permission. A refresh can leave this token with fewer scopes than that consent.
 */
export function requireScopes(actor: OAuthActor, scopes: readonly OAuthScope[]) {
	const missing = scopes.filter((scope) => !actor.scopes.has(scope));
	if (missing.length === 0) return null;
	return {
		...mcpBusinessError(
			`Falta autorizar: ${missing.join(", ")}. Vuelve a conectar la aplicación y acepta estos permisos.`,
			"INSUFFICIENT_SCOPE",
		),
		_meta: {
			"mcp/www_authenticate": [
				`Bearer resource_metadata="${getOAuthOrigin()}/.well-known/oauth-protected-resource", error="insufficient_scope", error_description="Additional permission required", scope="${serializeOAuthScopes([...actor.consentedScopes, ...actor.scopes, ...missing])}"`,
			],
		},
	};
}

export function requireScope(actor: OAuthActor, scope: OAuthScope) {
	return requireScopes(actor, [scope]);
}

export function acquireFile(input: McpFileInput, types: ReadonlySet<string>) {
	const configured = getBindings().MCP_FILE_ALLOWED_HOSTS;
	return acquireMcpFile(input, types, {
		allowedHosts: configured
			? configured
					.split(",")
					.map((host) => host.trim().toLowerCase())
					.filter(Boolean)
			: undefined,
	});
}

export function connectedHousehold(actor: OAuthActor) {
	return { id: actor.householdId, name: actor.householdName };
}

/** Opens a page in the house of this connection, whichever one the browser last used. */
export function householdPageUrl(actor: OAuthActor, path: string) {
	const query = new URLSearchParams({ household: actor.householdId, next: path });
	return `${getOAuthOrigin()}/households/open?${query}`;
}
