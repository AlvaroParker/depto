import type { NotificationKind } from "@/lib/const/notifications";
import { normalizeApplicationOrigin } from "@/lib/oauth/validation";

const RESEND_URL = "https://api.resend.com/emails";
const REQUEST_TIMEOUT_MS = 8_000;

export interface NoticeMailConfig {
	apiKey: string;
	from: string;
	origin: string;
}

export interface NoticeSection {
	action: string;
	heading: string;
	kind: NotificationKind;
	lines: string[];
	/** A path inside the household. Never a provider or payment site. */
	path: string;
}

export interface HouseholdNotice {
	asOf: Date;
	email: string;
	householdId: string;
	householdName: string;
	recipientName: string;
	sections: NoticeSection[];
}

export type NoticeMailResult =
	| { kind: "sent" }
	/** The provider may have accepted it. Repeat exactly the same request under the same key. */
	| { kind: "uncertain"; status: number | null }
	/** The provider refused it, so nothing was delivered. */
	| { kind: "rejected"; status: number };

/** Null when this installation cannot send. Links use the configured origin and nothing else. */
export function getNoticeMailConfig(bindings: {
	APP_BASE_URL?: string;
	RESEND_API_KEY?: string;
	RESEND_FROM_EMAIL?: string;
}): NoticeMailConfig | null {
	const apiKey = bindings.RESEND_API_KEY?.trim();
	const from = bindings.RESEND_FROM_EMAIL?.trim();
	const origin = normalizeApplicationOrigin(bindings.APP_BASE_URL ?? "");
	return apiKey && from && origin ? { apiKey, from, origin } : null;
}

/**
 * Names written by household members, made safe for mail. Links, addresses, and long numbers such
 * as customer or account references stay in the application.
 */
export function noticeText(value: string): string {
	const text = value
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.replace(/\S*(?::\/\/|www\.|@)\S*/giu, "…")
		.replace(/(?:[\p{L}\d-]+\.)+\p{L}{2,}(?:[/?#]\S*)?/gu, "…")
		.replace(/\d(?:[\s.-]?\d){6,}(?:-?k\b)?/giu, "…")
		.trim();
	const characters = [...text];
	return characters.length > 60 ? `${characters.slice(0, 59).join("").trimEnd()}…` : text || "…";
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#039;");
}

const asOfFormat = new Intl.DateTimeFormat("es-CL", {
	day: "numeric",
	hour: "2-digit",
	hourCycle: "h23",
	minute: "2-digit",
	month: "short",
	timeZone: "America/Santiago",
});

/** The exact provider request. Retries must repeat it byte for byte, so it is stored, not rebuilt. */
export function buildHouseholdNotice(notice: HouseholdNotice, config: NoticeMailConfig): string {
	const household = noticeText(notice.householdName);
	const name = noticeText(notice.recipientName);
	// The recipient may be working in another household, so every link selects this one first.
	const link = (next: string) =>
		`${config.origin}/households/open?${new URLSearchParams({ household: notice.householdId, next })}`;
	const settings = link("/settings/notifications");
	const asOf = asOfFormat.format(notice.asOf);
	const reason = `Recibes este resumen porque activaste los avisos de ${household}.`;
	const only = notice.sections.length === 1 ? notice.sections[0] : null;
	// The subject shows on locked screens, so it carries no amounts or names of expenses.
	const subject = `${only ? only.heading : "Tienes avisos"} · ${household}`;
	const text = [
		`Hola ${name}:`,
		"",
		...notice.sections.flatMap((section) => [
			section.heading,
			...section.lines.map((line) => `- ${line}`),
			`${section.action}: ${link(section.path)}`,
			"",
		]),
		`Datos al ${asOf}.`,
		reason,
		`Cambiar o desactivar avisos: ${settings}`,
	].join("\n");
	const html = `
		<div style="font-family:ui-sans-serif,system-ui,sans-serif;color:#292923;line-height:1.6;max-width:560px">
			<p>Hola ${escapeHtml(name)}:</p>
			${notice.sections
				.map(
					(section) => `
			<h2 style="font-size:17px;margin:24px 0 8px">${escapeHtml(section.heading)}</h2>
			<ul style="margin:0 0 8px;padding-left:20px">${section.lines
				.map((line) => `<li style="margin:4px 0">${escapeHtml(line)}</li>`)
				.join("")}</ul>
			<p style="margin:0"><a href="${escapeHtml(link(section.path))}" style="color:#9f3f2e;font-weight:600">${escapeHtml(section.action)}</a></p>`,
				)
				.join("")}
			<p style="border-top:1px solid #ddd3c4;color:#5f5d54;font-size:13px;margin:28px 0 0;padding-top:16px">Datos al ${escapeHtml(asOf)}. ${escapeHtml(reason)} <a href="${escapeHtml(settings)}" style="color:#9f3f2e">Cambiar o desactivar avisos</a></p>
		</div>`;
	return JSON.stringify({ from: config.from, html, subject, text, to: [notice.email] });
}

export async function sendHouseholdNotice(
	body: string,
	idempotencyKey: string,
	config: NoticeMailConfig,
	fetcher: typeof fetch = fetch,
): Promise<NoticeMailResult> {
	try {
		const response = await fetcher(RESEND_URL, {
			body,
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				"Content-Type": "application/json",
				"Idempotency-Key": idempotencyKey,
			},
			method: "POST",
			// Never follow a redirect with the message. Workers does not support "error" here.
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		// Release the connection. The response can repeat the address, so it is never read or logged.
		await response.body?.cancel();
		if (response.ok) return { kind: "sent" };
		// 409 means a request with this key is still in progress or was already accepted.
		return response.status >= 500 || response.status === 409 || response.status === 408
			? { kind: "uncertain", status: response.status }
			: { kind: "rejected", status: response.status };
	} catch {
		return { kind: "uncertain", status: null };
	}
}
