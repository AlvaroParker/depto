"use client";

import { Download, LoaderCircle } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api/client";
import { householdRequestHeaders } from "@/lib/api/household-header";

interface ExportSettingsProps {
	canManage: boolean;
	householdName: string;
}

const choices = [
	{
		scope: "personal",
		title: "Mis movimientos",
		description:
			"Los gastos que pagaste o compartiste, tus reembolsos y tus presupuestos personales.",
	},
	{
		scope: "household",
		title: "Toda la casa",
		description:
			"Los movimientos de cada integrante, los presupuestos de la casa y los datos de los servicios.",
	},
] as const;

/** client-zip ends every archive with an uncommented 22-byte directory record, including ZIP64.
 * A response stream can end normally after a storage interruption, even with a 200 status. */
async function hasZipDirectory(file: Blob) {
	if (file.size < 22) return false;
	const tail = new DataView(await file.slice(-22).arrayBuffer());
	return tail.getUint32(0) === 0x504b0506 && tail.getUint16(20) === 0;
}

export function ExportSettings({ canManage, householdName }: ExportSettingsProps) {
	const active = useRef<AbortController | null>(null);
	const [scope, setScope] = useState<"personal" | "household">("personal");
	const [attachments, setAttachments] = useState(false);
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
		const params = new URLSearchParams({ scope, attachments: attachments ? "1" : "0" });
		const controller = new AbortController();
		active.current = controller;
		resetStatus();
		setPending(true);
		try {
			const response = await fetch(`/api/exports?${params}`, {
				headers: householdRequestHeaders(),
				signal: controller.signal,
			});
			if (response.status === 401) {
				setError("Tu sesión venció. Vuelve a ingresar para descargar los datos.");
				return;
			}
			if (response.status === 403) {
				setError(
					"Ya no tienes permiso para esta descarga. Recarga la página para revisar tu acceso.",
				);
				return;
			}
			if (response.status === 409) {
				setError("Cambiaste de casa. Recarga la página y revisa la casa seleccionada.");
				return;
			}
			if (response.status === 422) {
				const error = await response.json();
				if (isApiError(error)) {
					setError(error.message);
					return;
				}
			}
			if (!response.ok || !response.headers.get("Content-Type")?.includes("application/zip")) {
				setError("No pudimos preparar el archivo. Vuelve a intentarlo en unos minutos.");
				return;
			}
			const file = await response.blob();
			if (!(await hasZipDirectory(file))) throw new Error("Incomplete ZIP");
			if (controller.signal.aborted) return;
			const link = document.createElement("a");
			link.href = URL.createObjectURL(file);
			link.download = scope === "household" ? "depto-casa.zip" : "depto-personal.zip";
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
			setNotice("Archivo listo. Revisa las descargas de tu navegador.");
		} catch {
			if (controller.signal.aborted) setNotice("Descarga cancelada.");
			else
				setError(
					attachments
						? "El archivo quedó incompleto. Vuelve a intentarlo o desmarca los adjuntos para descargar solo los datos."
						: "La descarga se interrumpió. Revisa tu conexión e inténtalo otra vez.",
				);
		} finally {
			active.current = null;
			setPending(false);
		}
	}

	return (
		<section
			aria-labelledby="export-title"
			className="border-line focus-visible:outline-accent mt-10 scroll-mt-2 rounded-sm border-t pt-3 focus-visible:outline-2 focus-visible:outline-offset-4 sm:scroll-mt-4 sm:pt-6"
			id="exportar"
			onFocus={(event) => {
				if (event.target !== event.currentTarget || pending) return;
				if (
					event.relatedTarget instanceof HTMLAnchorElement &&
					event.relatedTarget.hash === "#exportar"
				) {
					// A smooth scroll back to the shortcut can still be in progress on repeat visits.
					event.currentTarget.scrollIntoView({ block: "start", behavior: "instant" });
					setScope("personal");
					setAttachments(false);
					resetStatus();
				}
			}}
			tabIndex={-1}
		>
			<h2 id="export-title" className="font-display text-2xl font-semibold">
				Exportar datos
			</h2>
			<p className="text-ink-muted mt-1 text-sm leading-5 [overflow-wrap:anywhere] sm:mt-2 sm:leading-6">
				{canManage ? "Datos de" : "Tus movimientos en"}{" "}
				<strong className="text-ink">{householdName}</strong>. El ZIP incluye planillas para Excel
				(CSV) y una copia de los datos en JSON.
			</p>
			<form className="mt-2 sm:mt-4" onSubmit={download} onChange={resetStatus}>
				<fieldset disabled={pending} className="min-w-0">
					<legend className="sr-only">Datos que quieres descargar</legend>
					{canManage &&
						choices.map(({ scope: value, title, description }) => (
							<label
								key={value}
								className="flex cursor-pointer items-start gap-3 py-2 text-sm sm:py-3"
							>
								<input
									type="radio"
									name="scope"
									value={value}
									checked={scope === value}
									onChange={() => setScope(value)}
									className="accent-accent focus-visible:outline-accent mt-0.5 size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
								/>
								<span>
									<strong className="block font-semibold">{title}</strong>
									<span className="text-ink-muted mt-1 block leading-5">{description}</span>
								</span>
							</label>
						))}
					<label className="border-line flex cursor-pointer items-start gap-3 border-t py-3 text-sm sm:py-4">
						<input
							type="checkbox"
							name="files"
							checked={attachments}
							onChange={(event) => setAttachments(event.currentTarget.checked)}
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
						className="min-w-0 flex-1 scroll-mb-12 sm:w-60 sm:flex-none"
						type={pending ? "button" : "submit"}
						onClick={pending ? () => active.current?.abort() : undefined}
						variant={pending ? "secondary" : "primary"}
					>
						{pending ? (
							<LoaderCircle className="motion-safe:animate-spin" aria-hidden size={16} />
						) : (
							<Download aria-hidden size={16} />
						)}
						{pending
							? "Cancelar descarga"
							: scope === "household"
								? "Descargar ZIP de la casa"
								: "Descargar ZIP personal"}
					</Button>
				</div>
				<div className="mt-1 flex min-h-11 items-center justify-end text-sm sm:text-right">
					{error && (
						<p role="alert" className="text-danger">
							{error}
						</p>
					)}
					<p role="status" className={pending ? "text-ink-muted" : "text-positive-strong"}>
						{pending ? "Preparando tu archivo…" : notice}
					</p>
				</div>
			</form>
		</section>
	);
}
