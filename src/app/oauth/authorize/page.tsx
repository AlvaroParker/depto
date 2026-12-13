import Link from "next/link";
import { redirect } from "next/navigation";
import { SessionUnavailable } from "@/components/auth/auth-card";
import { ConsentForm } from "@/components/oauth/consent-form";
import { getPageContext } from "@/lib/auth/page";
import { findOAuthClient } from "@/lib/db/oauth";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import { canRequestScopes, draftScopeError, parseOAuthScopes } from "@/lib/oauth/validation";

interface AuthorizePageProps {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function one(value: string | string[] | undefined): string {
	return typeof value === "string" ? value : "";
}

export default async function AuthorizePage({ searchParams }: AuthorizePageProps) {
	const raw = await searchParams;
	const fields = {
		client_id: one(raw.client_id),
		code_challenge: one(raw.code_challenge),
		code_challenge_method: one(raw.code_challenge_method),
		redirect_uri: one(raw.redirect_uri),
		resource: one(raw.resource),
		response_type: one(raw.response_type),
		scope: one(raw.scope) || "expenses:read",
		state: one(raw.state),
	};
	const currentUrl = `/oauth/authorize?${new URLSearchParams(fields).toString()}`;
	const context = await getPageContext();
	if (context.kind === "anonymous") {
		redirect(`/login?callbackUrl=${encodeURIComponent(currentUrl)}`);
	}
	if (context.kind === "no_household") {
		return (
			<p className="text-ink-muted mx-auto max-w-xl p-8 text-sm leading-6">
				Para conectar una aplicación, primero crea una casa o acepta una invitación desde{" "}
				<Link className="text-accent-strong font-semibold underline" href="/households">
					Tus casas
				</Link>
				.
			</p>
		);
	}
	const households = context.memberships.map(({ householdId, householdName }) => ({
		id: householdId,
		name: householdName,
	}));
	const selectedHouseholdId = context.kind === "household" ? context.membership.householdId : null;
	const client = await findOAuthClient(fields.client_id);
	if (client.err) return <SessionUnavailable />;
	const scopes = parseOAuthScopes(fields.scope);
	let origin: string;
	try {
		origin = getOAuthOrigin();
	} catch {
		return (
			<p className="text-ink-muted mx-auto max-w-xl p-8 text-sm leading-6">
				No pudimos iniciar la conexión. Vuelve a la aplicación e inténtalo nuevamente.
			</p>
		);
	}
	const valid =
		client.val &&
		!client.val.revokedAt &&
		client.val.redirectUris.includes(fields.redirect_uri) &&
		client.val.grantTypes.includes("authorization_code") &&
		fields.response_type === "code" &&
		fields.state.length > 0 &&
		fields.resource === origin &&
		fields.code_challenge_method === "S256" &&
		/^[A-Za-z0-9_-]{43}$/.test(fields.code_challenge) &&
		scopes &&
		(!scopes.includes("offline_access") || client.val.grantTypes.includes("refresh_token"));
	if (!valid || !scopes || !client.val) {
		return (
			<p className="text-ink-muted mx-auto max-w-xl p-8 text-sm leading-6">
				Esta solicitud de conexión no es válida o ya venció. Vuelve a la aplicación e inicia la
				conexión nuevamente.
			</p>
		);
	}
	if (!canRequestScopes(client.val, scopes)) {
		return (
			<p className="text-ink-muted mx-auto max-w-xl p-8 text-sm leading-6">
				No se otorgaron permisos.{" "}
				{draftScopeError(scopes)
					? "Para editar borradores, la aplicación también debe pedir permiso para leerlos, incluidos los privados. Vuelve a la aplicación para corregir la solicitud."
					: "La aplicación solicitó permisos que no figuran en su registro. Para pedirlos, debe registrarse de nuevo."}
			</p>
		);
	}
	return (
		<ConsentForm
			clientName={client.val.name}
			fields={{ ...fields, account_id: context.account.id }}
			households={households}
			scopes={scopes}
			selectedHouseholdId={selectedHouseholdId}
		/>
	);
}
