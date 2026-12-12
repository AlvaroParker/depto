import type { IssuedAccountLink } from "@/lib/db/account-links";
import type { AppBindings } from "@/lib/db/bindings";
import { normalizeApplicationOrigin } from "@/lib/oauth/validation";
import { escapeHtml } from "@/lib/util/escape-html";

const RESEND_URL = "https://api.resend.com/emails";
const REQUEST_TIMEOUT_MS = 6_000;

export interface AccountMailConfig {
	apiKey: string;
	from: string;
	origin: string;
}

export type AccountMailResult = { kind: "sent" } | { kind: "failed"; status?: number };

/**
 * Null when this installation cannot send account mail. Links use the configured origin, never the
 * request's Host header, and there is no fallback domain: a link must not point anywhere else.
 */
export function getAccountMailConfig(
	bindings: Pick<AppBindings, "APP_BASE_URL" | "RESEND_API_KEY" | "RESEND_FROM_EMAIL">,
): AccountMailConfig | null {
	const apiKey = bindings.RESEND_API_KEY?.trim();
	const from = bindings.RESEND_FROM_EMAIL?.trim();
	const origin = normalizeApplicationOrigin(bindings.APP_BASE_URL ?? "");
	return apiKey && from && origin ? { apiKey, from, origin } : null;
}

const CONTENT = {
	reset_password: {
		action: "Elegir una contraseña nueva",
		expiry: "El enlace vence en 30 minutos y sirve una sola vez.",
		ignore: "Si no lo pediste, ignora este correo. Tu contraseña no cambia.",
		lead: "Recibimos una solicitud para cambiar la contraseña de tu cuenta",
		path: "/reset-password",
		subject: "Cambia tu contraseña de La cuenta",
	},
	verify_email: {
		action: "Verificar correo",
		expiry: "El enlace vence en 24 horas.",
		ignore: "Si no reconoces esta cuenta, ignora este correo.",
		lead: "Confirma que este es el correo de tu cuenta",
		path: "/verify-email",
		subject: "Verifica tu correo en La cuenta",
	},
} as const;

export function buildAccountLinkMessage(link: IssuedAccountLink, config: AccountMailConfig) {
	const content = CONTENT[link.purpose];
	// The secret travels in the fragment, which browsers never send to servers or in referrers, so
	// it stays out of request logs.
	const url = `${config.origin}${content.path}#${link.token}`;
	const text = [
		`Hola ${link.displayName}:`,
		"",
		`${content.lead}, @${link.username}.`,
		"",
		`${content.action}: ${url}`,
		"",
		content.expiry,
		content.ignore,
	].join("\n");
	const html = `
		<div style="font-family:ui-sans-serif,system-ui,sans-serif;color:#292923;line-height:1.6;max-width:560px">
			<p>Hola ${escapeHtml(link.displayName)}:</p>
			<p>${content.lead}, <strong>@${escapeHtml(link.username)}</strong>.</p>
			<p style="margin:24px 0"><a href="${escapeHtml(url)}" style="background:#a94f35;color:#fff;text-decoration:none;border-radius:10px;padding:11px 16px;display:inline-block">${content.action}</a></p>
			<p>${content.expiry}</p>
			<p>${content.ignore}</p>
		</div>`;
	return { from: config.from, html, subject: content.subject, text, to: [link.email] };
}

const wait = (milliseconds: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Sends one link. Temporary failures are retried with the same idempotency key, so a message that
 * was accepted but whose response was lost is not delivered twice.
 */
export async function sendAccountLink(
	link: IssuedAccountLink,
	config: AccountMailConfig,
	{ attempts = 2, retryDelayMs = 500 }: { attempts?: number; retryDelayMs?: number } = {},
): Promise<AccountMailResult> {
	const body = JSON.stringify(buildAccountLinkMessage(link, config));
	let status: number | undefined;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (attempt > 1) await wait(retryDelayMs * (attempt - 1));
		status = undefined;
		try {
			const response = await fetch(RESEND_URL, {
				body,
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					"Content-Type": "application/json",
					"Idempotency-Key": `account-link/${link.id}`,
				},
				method: "POST",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (response.ok) return { kind: "sent" };
			status = response.status;
			if (status !== 429 && status < 500) break;
		} catch {
			// A timeout or network error is worth another attempt.
		}
	}
	// Never log the address, the account, or the link.
	console.error(
		JSON.stringify({
			event: "account_email_failed",
			purpose: link.purpose,
			status: status ?? null,
		}),
	);
	return { kind: "failed", status };
}
