"use client";

import { Download, LoaderCircle } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { householdRequestHeaders } from "@/lib/api/household-header";

interface ExportSettingsProps {
	canManage: boolean;
	householdName: string;
}

const choices = [
	{
		scope: "personal",
		title: "Mis movimientos",
		description: "Los gastos que pagaste o compartiste y tus reembolsos.",
	},
	{
		scope: "household",
		title: "Toda la casa",
		description: "Los movimientos de cada integrante y los datos de los servicios.",
	},
];

export function ExportSettings({ canManage, householdName }: ExportSettingsProps) {
	const active = useRef<AbortController | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	useEffect(() => () => active.current?.abort(), []);

	function resetStatus() {
		setNotice("");
		setError("");
	}

	async function download(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (active.current) return;
		const form = new FormData(event.currentTarget);
		const scope = canManage && form.get("scope") === "household" ? "household" : "personal";
		const params = new URLSearchParams({ scope, attachments: form.has("files") ? "1" : "0" });
		const controller = new AbortController();
		active.current = controller;
		resetStatus();
		setPending(true);
		try {
			const response = await fetch(`/api/exports?${params}`, {
				headers: householdRequestHeaders(),
				signal: controller.signal,
			});
			if ([401, 403, 409].includes(response.status)) {
				setError("Tu acceso a la casa cambió. Recarga la página y revisa la casa seleccionada.");
				return;
			}
			if (!response.ok || !response.headers.get("Content-Type")?.includes("application/zip")) {
				setError("No pudimos preparar el archivo. Vuelve a intentarlo en unos minutos.");
				return;
			}
			const file = await response.blob();
			if (controller.signal.aborted) return;
			const link = document.createElement("a");
			link.href = URL.createObjectURL(file);
			link.download = scope === "household" ? "depto-casa.zip" : "depto-personal.zip";
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
			setNotice("Archivo listo. Revisa las descargas de tu navegador.");
		} catch {
			if (controller.signal.aborted) setNotice("Descarga cancelada.");
			else setError("La descarga se interrumpió. Revisa tu conexión e inténtalo otra vez.");
		} finally {
			active.current = null;
			setPending(false);
		}
	}

	return (
		<section
			aria-labelledby="export-title"
			className="border-line mt-10 scroll-mt-8 border-t pt-8"
			id="exportar"
			tabIndex={-1}
		>
			<h2 id="export-title" className="font-display text-2xl font-semibold">
				Exportar datos
			</h2>
			<p className="text-ink-muted mt-2 text-sm leading-6 [overflow-wrap:anywhere]">
				Descarga {canManage ? "los datos de" : "tus movimientos en"}{" "}
				<strong className="text-ink">{householdName}</strong>. El ZIP incluye planillas CSV para
				Excel y datos en JSON.
			</p>
			<form className="mt-4" onSubmit={download} onChange={resetStatus}>
				<fieldset disabled={pending} className="min-w-0">
					<legend className="sr-only">Datos que quieres descargar</legend>
					{canManage &&
						choices.map(({ scope, title, description }) => (
							<label key={scope} className="flex cursor-pointer items-start gap-3 py-3 text-sm">
								<input
									type="radio"
									name="scope"
									value={scope}
									defaultChecked={scope === "personal"}
									className="accent-accent focus-visible:outline-accent mt-0.5 size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
								/>
								<span>
									<strong className="block font-semibold">{title}</strong>
									<span className="text-ink-muted mt-1 block leading-5">{description}</span>
								</span>
							</label>
						))}
					<label className="border-line flex cursor-pointer items-start gap-3 border-t py-4 text-sm">
						<input
							type="checkbox"
							name="files"
							className="accent-accent focus-visible:outline-accent mt-0.5 size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
						/>
						<span>
							<strong className="block font-semibold">Incluir boletas y comprobantes</strong>
							<span className="text-ink-muted mt-1 block leading-5">
								La descarga puede tardar más y ocupar más espacio.
							</span>
						</span>
					</label>
				</fieldset>
				<div className="mt-2 flex justify-end">
					<Button
						className="min-w-0 flex-1 sm:min-w-44 sm:flex-none"
						disabled={pending}
						type="submit"
					>
						{pending ? (
							<LoaderCircle className="motion-safe:animate-spin" aria-hidden size={16} />
						) : (
							<Download aria-hidden size={16} />
						)}
						{pending ? "Preparando…" : "Descargar ZIP"}
					</Button>
				</div>
				<div className="mt-1 flex min-h-11 items-center justify-end text-sm sm:text-right">
					{pending && (
						<Button variant="ghost" onClick={() => active.current?.abort()}>
							Cancelar descarga
						</Button>
					)}
					{error && (
						<p role="alert" className="text-danger">
							{error}
						</p>
					)}
					<p role="status" className={pending ? "sr-only" : "text-positive-strong"}>
						{pending ? "Preparando tu archivo…" : notice}
					</p>
				</div>
			</form>
		</section>
	);
}
