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

/** Tells the client which scopes to request in a new authorization. */
function scopeChallenge(scope: string) {
	return {
		"mcp/www_authenticate": [
			`Bearer resource_metadata="${getOAuthOrigin()}/.well-known/oauth-protected-resource", error="insufficient_scope", error_description="Additional permission required", scope="${scope}"`,
		],
	};
}

export function requireScope(actor: OAuthActor, scope: OAuthScope) {
	if (actor.scopes.has(scope)) return null;
	return {
		...mcpBusinessError(
			`Falta el permiso ${scope}. Autoriza este permiso desde tu aplicación conectada.`,
			"INSUFFICIENT_SCOPE",
		),
		_meta: scopeChallenge(scope),
	};
}

/**
 * Requires every scope. A new consent replaces the connection's previous one for the household, so
 * the challenge also names the scopes already granted and following it never loses a permission.
 */
export function requireScopes(actor: OAuthActor, scopes: readonly OAuthScope[]) {
	const missing = scopes.filter((scope) => !actor.scopes.has(scope));
	if (missing.length === 0) return null;
	return {
		...mcpBusinessError(
			`Falta autorizar: ${missing.join(", ")}. Vuelve a conectar la aplicación y acepta estos permisos.`,
			"INSUFFICIENT_SCOPE",
		),
		_meta: scopeChallenge(serializeOAuthScopes([...actor.scopes, ...missing])),
	};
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
