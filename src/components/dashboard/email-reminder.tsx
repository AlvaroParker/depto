"use client";

import { X } from "lucide-react";
import { useState } from "react";

export function EmailReminder({ accountId }: { accountId: string }) {
	const [dismissed, setDismissed] = useState(false);
	if (dismissed) return null;

	function dismiss() {
		// This preference only hides the reminder for this account on this device for one week.
		document.cookie = `depto-email-reminder=${encodeURIComponent(accountId)}; Path=/; Max-Age=604800; SameSite=Lax`;
		setDismissed(true);
	}

	return (
		<div className="border-line mt-3 flex max-w-xl items-center gap-3 border-y text-sm leading-5">
			<p className="min-w-0 flex-1 py-2">
				<a
					className="text-accent-strong font-semibold underline underline-offset-4"
					href="/settings#correo"
				>
					Verifica tu correo
				</a>{" "}
				para recibir avisos de gastos y recuperar tu cuenta si olvidas la contraseña.
			</p>
			<button
				aria-label="Ocultar recordatorio por una semana"
				className="text-ink-muted focus-visible:outline-accent grid size-11 shrink-0 place-items-center rounded-full"
				onClick={dismiss}
				type="button"
			>
				<X aria-hidden size={18} />
			</button>
		</div>
	);
}
