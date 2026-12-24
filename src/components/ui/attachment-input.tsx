"use client";

import { ClipboardPaste, FileUp, LoaderCircle, X } from "lucide-react";
import { type ClipboardEvent, useCallback, useLayoutEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useHydrated } from "@/components/ui/use-hydrated";

interface AttachmentInputProps {
	accept: readonly string[];
	chooseLabel?: string;
	disabled?: boolean;
	file?: File | null;
	hint: string;
	id?: string;
	label: string;
	onChange: (file: File) => void;
	onClear?: () => void;
	/** Keep submission from overtaking a requested clipboard image. */
	onReadingChange?: (reading: boolean) => void;
}

const imageExtensions: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};

export function AttachmentInput({
	accept,
	chooseLabel = "Elegir archivo",
	disabled: busy = false,
	file,
	hint,
	id,
	label,
	onChange,
	onClear,
	onReadingChange,
}: AttachmentInputProps) {
	const generatedId = useId();
	const hydrated = useHydrated();
	const disabled = !hydrated || busy;
	const inputId = id ?? generatedId;
	const input = useRef<HTMLInputElement>(null);
	const request = useRef<AbortController | null>(null);
	const [reading, setReading] = useState(false);
	const [error, setError] = useState("");

	const finishRead = useCallback(() => {
		if (!request.current) return;
		request.current.abort();
		request.current = null;
		setReading(false);
		onReadingChange?.(false);
	}, [onReadingChange]);

	// Another picker, a confirmation dialog or closing the form supersedes the old paste.
	useLayoutEffect(() => finishRead, [disabled, file, finishRead]);

	function select(candidate: File) {
		setError("");
		onChange(candidate);
	}

	function paste(event: ClipboardEvent<HTMLFieldSetElement>) {
		if (disabled || request.current) return;
		const image = Array.from(event.clipboardData.files).find((item) =>
			item.type.startsWith("image/"),
		);
		if (!image) return;
		event.preventDefault();
		select(image);
	}

	async function readClipboard() {
		if (disabled || request.current) return;
		setError("");
		if (!navigator.clipboard?.read) {
			setError("Para pegar, enfoca este botón y presiona Ctrl+V o ⌘V, o elige un archivo.");
			return;
		}
		const controller = new AbortController();
		request.current = controller;
		setReading(true);
		onReadingChange?.(true);
		try {
			const items = await navigator.clipboard.read();
			if (controller.signal.aborted) return;
			for (const item of items) {
				const type =
					item.types.find((type) => type.startsWith("image/") && accept.includes(type)) ??
					item.types.find((type) => type.startsWith("image/"));
				if (!type) continue;
				const blob = await item.getType(type);
				if (controller.signal.aborted) return;
				select(new File([blob], `imagen-pegada.${imageExtensions[type] ?? "img"}`, { type }));
				return;
			}
			if (!controller.signal.aborted) setError("No hay una imagen en el portapapeles.");
		} catch {
			if (!controller.signal.aborted) {
				setError(
					"No se pudo leer el portapapeles. Enfoca este botón y usa Ctrl+V o ⌘V, o elige un archivo.",
				);
			}
		} finally {
			if (request.current === controller) finishRead();
		}
	}

	return (
		<fieldset className="grid min-w-0 gap-2" onPaste={paste}>
			<legend className="text-ink mb-2 text-sm font-medium">{label}</legend>
			{hydrated && (
				<input
					accept={accept.join(",")}
					aria-hidden="true"
					aria-label={label}
					className="sr-only"
					disabled={disabled || reading}
					id={inputId}
					onChange={(event) => {
						const selected = event.target.files?.[0];
						event.target.value = "";
						if (selected) select(selected);
					}}
					ref={input}
					tabIndex={-1}
					type="file"
				/>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					aria-busy={disabled}
					aria-describedby={`${inputId}-hint`}
					className="py-1 max-sm:px-2"
					disabled={disabled || reading}
					onClick={() => input.current?.click()}
					variant="secondary"
				>
					<FileUp aria-hidden size={17} /> {chooseLabel}
				</Button>
				<Button
					aria-busy={reading}
					aria-label={reading ? "Cancelar pegado" : undefined}
					aria-describedby={`${inputId}-hint ${inputId}-paste-hint`}
					className="py-1 max-sm:px-2"
					disabled={disabled}
					onClick={reading ? finishRead : readClipboard}
					variant="secondary"
				>
					{reading ? (
						<LoaderCircle aria-hidden className="animate-spin" size={17} />
					) : (
						<ClipboardPaste aria-hidden size={17} />
					)}
					<span className="grid">
						<span className={reading ? "invisible col-start-1 row-start-1" : undefined}>
							Pegar imagen
						</span>
						{reading ? <span className="col-start-1 row-start-1">Cancelar</span> : null}
					</span>
				</Button>
			</div>
			{file ? (
				<div className="flex min-w-0 items-center gap-2">
					<p className="text-ink-muted min-w-0 text-sm [overflow-wrap:anywhere]" role="status">
						Archivo seleccionado: {file.name}
					</p>
					{onClear ? (
						<Button
							aria-label="Quitar archivo seleccionado"
							className="size-11 shrink-0 p-0"
							disabled={disabled || reading}
							onClick={() => {
								setError("");
								onClear();
							}}
							variant="ghost"
						>
							<X aria-hidden size={16} />
						</Button>
					) : null}
				</div>
			) : null}
			<p className="text-ink-muted text-xs" id={`${inputId}-hint`}>
				{hint}
			</p>
			<p
				className="text-ink-muted sr-only text-xs pointer-fine:not-sr-only"
				id={`${inputId}-paste-hint`}
			>
				En «Pegar imagen», usa Ctrl+V o ⌘V.
			</p>
			{error ? (
				<p className="text-danger text-sm" role="alert">
					{error}
				</p>
			) : null}
		</fieldset>
	);
}
