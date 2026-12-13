"use client";

import { ExternalLink, FileCheck2, Trash2 } from "lucide-react";
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { DRAFT_RECEIPT_UNCONFIRMED, draftReceiptUrl } from "@/lib/api/expense-drafts";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type { ExpenseDraft } from "@/lib/types/expense-draft";
import { receiptFileError } from "@/lib/util/receipt-file";

/** The first control a person can see and use. A file input sits hidden behind its button. */
export function firstControl(container: Element): HTMLElement | null {
	return container.querySelector<HTMLElement>(
		'input:not([disabled], [aria-hidden="true"]), select:not([disabled]), button:not([disabled])',
	);
}

interface DraftReceiptProps {
	attachRef: Ref<(file: File) => void>;
	onReadingChange: (reading: boolean) => void;
	/** Something else is being saved, or the draft must be reconciled first. */
	disabled: boolean;
	draftId: string;
	/** Saves the file, or removes the stored one. Resolves to what went wrong, if anything. */
	onChange: (
		file: File | null,
		onProgress: (percent: number) => void,
	) => Promise<string | undefined>;
	receipt: ExpenseDraft["receipt"];
	shared: boolean;
	unsavedFields: boolean;
}

/** The file is saved on its own, right away, so it reports its own progress and result. */
export function DraftReceipt({
	attachRef,
	onReadingChange,
	disabled,
	draftId,
	onChange,
	receipt,
	shared,
	unsavedFields,
}: DraftReceiptProps) {
	const section = useRef<HTMLDivElement>(null);
	const hadFocus = useRef(false);
	const [confirming, setConfirming] = useState<{ file: File | null } | null>(null);
	const gesture = useConfirmationGesture();
	const [saving, setSaving] = useState<{ file: File | null; percent: number } | null>(null);
	const [error, setError] = useState("");
	const [done, setDone] = useState("");

	// Saving disables the button that started it, so a keyboard user gets their place back.
	useEffect(() => {
		if (saving || !hadFocus.current) return;
		hadFocus.current = false;
		if (document.activeElement !== document.body || !section.current) return;
		firstControl(section.current)?.focus({ preventScroll: true });
	}, [saving]);

	async function commit(file: File | null) {
		const previous = receipt?.filename;
		hadFocus.current = true;
		setConfirming(null);
		setSaving({ file, percent: 0 });
		try {
			const failure = await onChange(file, (percent) => setSaving({ file, percent }));
			if (failure) setError(failure);
			else setDone(file ? `Guardamos «${file.name}».` : `Quitamos «${previous}».`);
		} catch {
			setError(DRAFT_RECEIPT_UNCONFIRMED);
		} finally {
			setSaving(null);
		}
	}

	function start(file: File | null) {
		if (disabled || saving || confirming) return;
		setDone("");
		const invalid = file && receiptFileError(file);
		setError(invalid || "");
		if (invalid) return;
		// Nothing is lost by adding the first file, so only a stored one is worth a question.
		if (receipt) setConfirming({ file });
		else void commit(file);
	}

	// Pasting into the product list must go through the same checks as the file picker.
	useImperativeHandle(attachRef, () => start);

	const replacement = confirming?.file;
	return (
		<div className="scroll-mt-4" id="receipt" ref={section}>
			<AttachmentInput
				accept={RECEIPT_CONTENT_TYPES}
				chooseLabel={receipt ? "Reemplazar archivo" : "Elegir archivo"}
				disabled={disabled || saving !== null || confirming !== null}
				onReadingChange={onReadingChange}
				hint={`JPG, PNG, WebP o PDF · máximo 10 MB. Se guarda de inmediato${shared ? " para toda la casa" : ""}, sin esperar al resto del borrador.`}
				label="Comprobante (opcional)"
				onChange={start}
			/>
			{receipt ? (
				<div className="border-line mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 border-t pt-2">
					<a
						className="text-accent-strong inline-flex min-h-11 max-w-full min-w-0 items-center gap-2 text-sm font-semibold"
						href={draftReceiptUrl(draftId)}
						rel="noreferrer"
						target="_blank"
					>
						<FileCheck2 aria-hidden className="shrink-0" size={18} />
						<span className="min-w-0 [overflow-wrap:anywhere]">Ver {receipt.filename}</span>
						<ExternalLink aria-hidden className="shrink-0" size={14} />
					</a>
					<Button
						className="-mr-3 px-3"
						disabled={disabled || saving !== null}
						onClick={(event) => {
							gesture.remember(event);
							start(null);
						}}
						variant="ghost"
					>
						<Trash2 aria-hidden size={16} /> Quitar comprobante
					</Button>
				</div>
			) : null}
			<div className="mt-2 min-h-6 text-sm leading-6 [overflow-wrap:anywhere]">
				<p className="text-ink-muted" role="status">
					{saving ? (
						<>
							{saving.file ? `Subiendo «${saving.file.name}»…` : "Quitando comprobante…"}
							{saving.file ? (
								<span aria-hidden className="tabular-nums">
									{" "}
									{saving.percent}%
								</span>
							) : null}
						</>
					) : done ? (
						`${done}${unsavedFields ? " Los demás cambios siguen sin guardar." : ""}`
					) : null}
				</p>
				{error ? (
					<p className="text-danger" role="alert">
						{error}
					</p>
				) : null}
			</div>

			<Dialog
				description={`${
					shared
						? "Cambiará de inmediato para todas las personas de la casa"
						: "Cambiará de inmediato en tu borrador privado"
				}, aunque no guardes lo demás. No se puede deshacer.`}
				onClose={() => setConfirming(null)}
				open={confirming !== null}
				title={replacement ? "¿Reemplazar el comprobante?" : "¿Quitar el comprobante?"}
			>
				<dl className="border-line divide-line mb-5 divide-y border-y text-sm">
					<div className="grid gap-0.5 py-3">
						<dt className="text-ink-muted">Se borrará</dt>
						<dd className="font-semibold [overflow-wrap:anywhere]">{receipt?.filename}</dd>
					</div>
					{replacement ? (
						<div className="grid gap-0.5 py-3">
							<dt className="text-ink-muted">Se guardará</dt>
							<dd className="font-semibold [overflow-wrap:anywhere]">{replacement.name}</dd>
						</div>
					) : null}
				</dl>
				<div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
					<Button onClick={() => setConfirming(null)} variant="secondary">
						{replacement ? "Conservar el actual" : "Conservar comprobante"}
					</Button>
					<Button
						onPointerDown={gesture.onPointerDown}
						onClick={(event) => {
							if (confirming && gesture.accept(event)) void commit(confirming.file);
						}}
						variant={replacement ? "primary" : "danger"}
					>
						{replacement ? "Reemplazar" : "Quitar"}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}
