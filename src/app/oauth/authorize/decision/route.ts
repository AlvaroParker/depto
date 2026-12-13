import { auth } from "@/auth";
import { unavailablePageResponse } from "@/lib/auth/unavailable";
import {
	consumeOAuthRateLimit,
	createGrantAndAuthorizationCode,
	findOAuthClient,
} from "@/lib/db/oauth";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { oauthErrorResponse } from "@/lib/oauth/errors";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import { canRequestScopes, draftScopeError, parseOAuthScopes } from "@/lib/oauth/validation";
import { getClientAddress } from "@/lib/util/request";

/** The consent form navigates here, so a browser needs a way back to its original request. */
function consentUnavailable(request: Request, resultUncertain = false) {
	if (request.headers.get("accept")?.includes("text/html")) {
		return unavailablePageResponse(
			resultUncertain
				? "No pudimos confirmar la conexión. Revisa las aplicaciones conectadas en Ajustes antes de volver a intentarlo."
				: "No pudimos procesar tu respuesta. Vuelve a la página anterior, espera unos segundos y revisa la solicitud antes de volver a intentarlo.",
		);
	}
	return oauthErrorResponse(
		resultUncertain ? "server_error" : "temporarily_unavailable",
		"Authorization is unavailable.",
		503,
	);
}

export async function POST(request: Request) {
	const origin = getOAuthOrigin(request);
	if (request.headers.get("origin") !== origin) {
		return oauthErrorResponse("invalid_request", "The consent origin is invalid.", 403);
	}
	const session = await auth();
	if (session?.storageUnavailable) return consentUnavailable(request);
	if (!session?.user) {
		return oauthErrorResponse("access_denied", "A signed-in household member is required.", 403);
	}
	const form = await request.formData();
	const value = (name: string) =>
		typeof form.get(name) === "string" ? String(form.get(name)) : "";
	if (value("account_id") !== session.user.id) {
		return oauthErrorResponse(
			"access_denied",
			"The signed-in account changed. Restart consent.",
			403,
		);
	}
	const clientId = value("client_id");
	const rateLimit = await consumeOAuthRateLimit(
		"authorization",
		await sha256Base64Url(`${clientId}:${getClientAddress(request)}`),
		{ blockMs: 15 * 60_000, limit: 20, windowMs: 60 * 60_000 },
	);
	if (rateLimit.err) return consentUnavailable(request);
	if (!rateLimit.val) {
		return oauthErrorResponse("temporarily_unavailable", "Too many authorization attempts.", 429);
	}
	const redirectUri = value("redirect_uri");
	const state = value("state");
	const resource = value("resource");
	const scopes = parseOAuthScopes(value("scope"));
	const scopeError = scopes && draftScopeError(scopes);
	if (scopeError) return oauthErrorResponse("invalid_scope", scopeError);
	const client = await findOAuthClient(clientId);
	if (client.err) return consentUnavailable(request);
	if (
		!client.val ||
		client.val.revokedAt ||
		!client.val.redirectUris.includes(redirectUri) ||
		!state ||
		resource !== origin ||
		value("response_type") !== "code" ||
		value("code_challenge_method") !== "S256" ||
		!/^[A-Za-z0-9_-]{43}$/.test(value("code_challenge")) ||
		!scopes ||
		!client.val.grantTypes.includes("authorization_code") ||
		!canRequestScopes(client.val, scopes) ||
		(scopes.includes("offline_access") && !client.val.grantTypes.includes("refresh_token"))
	) {
		return oauthErrorResponse("invalid_request", "The authorization request is invalid.");
	}
	const destination = new URL(redirectUri);
	if (value("decision") !== "approve") {
		destination.searchParams.set("error", "access_denied");
		destination.searchParams.set("state", state);
		return Response.redirect(destination, 303);
	}
	// The grant is bound to the household chosen on the consent screen; it is only created while the
	// account is an active member there. Switching households in the browser never moves it.
	const code = createOAuthCredential();
	const issued = await createGrantAndAuthorizationCode({
		clientId,
		codeChallenge: value("code_challenge"),
		codeHash: await sha256Base64Url(code),
		householdId: value("household_id"),
		redirectUri,
		resource,
		scopes,
		userId: session.user.id,
	});
	if (issued.err) return consentUnavailable(request, true);
	if (!issued.val) {
		return oauthErrorResponse("access_denied", "Choose a household you belong to.", 403);
	}
	destination.searchParams.set("code", code);
	destination.searchParams.set("state", state);
	return Response.redirect(destination, 303);
}
