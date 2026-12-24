"use client";

import { useEffect, useRef } from "react";
import type { DialogGuard } from "@/components/departures/use-dialog-guard";
import { Button } from "@/components/ui/button";

/** Takes the place of a form's buttons while it asks whether to lose what was typed. */
export function LeavePrompt({ guard }: { guard: Pick<DialogGuard, "discard" | "resume"> }) {
	const keep = useRef<HTMLDivElement>(null);
	useEffect(() => {
		// A click outside moves focus after this runs, so wait for it to finish.
		const timer = setTimeout(() =>
			keep.current?.querySelector<HTMLElement>("[data-keep-editing]")?.focus(),
		);
		return () => clearTimeout(timer);
	}, []);
	return (
		<div
			aria-describedby="leave-detail"
			aria-labelledby="leave-title"
			className="grid gap-3"
			ref={keep}
			role="alertdialog"
		>
			<div>
				<p className="font-semibold" id="leave-title">
					¿Salir sin enviar?
				</p>
				<p className="text-ink-muted" id="leave-detail">
					Perderás lo que escribiste aquí.
				</p>
			</div>
			<div className="flex flex-wrap justify-end gap-2">
				<Button className="text-danger" onClick={guard.discard} variant="ghost">
					Descartar
				</Button>
				<Button data-keep-editing onClick={guard.resume}>
					Seguir editando
				</Button>
			</div>
		</div>
	);
}
