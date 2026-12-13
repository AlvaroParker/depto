"use client";

import { ExternalLink } from "lucide-react";
import { startTransition, useLayoutEffect, useRef, useState } from "react";
import { ReviewActions } from "@/components/expenses/review/review-parts";
import { Dialog } from "@/components/ui/dialog";
import { uploadReceipt } from "@/lib/api/receipts";
import type { StoredReceipt } from "@/lib/types/receipt";
import { formatFileSize } from "@/lib/util/format";

export type ReceiptUploadStep =
	| { kind: "asking" | "attached" }
	/** `unconfirmed` when the file may have been saved even though the answer says nothing. */
	| { kind: "failed"; message: string; unconfirmed: boolean };

interface ReplacementQuestion {
	/** The file is not the one the person had seen, so this is a new decision. */
	changed: boolean;
	/** A rechecked correction can be saved without the file still waiting on this device. */
	current: StoredReceipt | null;
	expenseId: string;
	file: File;
}

/**
 * Uploads a file to an expense, and asks before it replaces one. Each attempt names the file the
 * person saw, so a newer one stops the upload and is shown instead of being deleted.
 */
export function useReceiptUpload() {
	const [question, setQuestion] = useState<ReplacementQuestion | null>(null);
	const [error, setError] = useState("");
	// A definite refusal of a retry says nothing about the preceding attempt with the same file.
	const [unconfirmedFile, setUnconfirmedFile] = useState<File | null>(null);
	const [progress, setProgress] = useState<number | null>(null);

	function ask(next: ReplacementQuestion) {
		// Open once any save in progress has finished, so Escape works from the first frame.
		startTransition(() => {
			setError("");
			setQuestion(next);
		});
	}

	async function upload(
		expenseId: string,
		file: File,
		replaces: StoredReceipt | null,
	): Promise<ReceiptUploadStep> {
		setError("");
		setProgress(0);
		const result = await uploadReceipt(expenseId, file, replaces, setProgress);
		setProgress(null);
		if (result.ok) {
			setUnconfirmedFile(null);
			setQuestion(null);
			return { kind: "attached" };
		}
		const { code, httpStatus = 0, message, receipt } = result.val;
		if (code === "RECEIPT_CHANGED") {
			// Even a removal changes the decision. Never send a second PUT on a refusal.
			ask({ changed: true, current: receipt ?? null, expenseId, file });
			return { kind: "asking" };
		}
		const uncertain =
			file === unconfirmedFile ||
			code === "RECEIPT_UNCONFIRMED" ||
			code === "NETWORK_ERROR" ||
			(httpStatus >= 500 && code !== "RECEIPT_NOT_SAVED");
		const explained = uncertain
			? "No pudimos confirmar si el comprobante se subió. Si vuelves a intentarlo, revisaremos primero cuál está guardado."
			: message;
		setError(explained);
		if (uncertain) setUnconfirmedFile(file);
		return { kind: "failed", message: explained, unconfirmed: uncertain };
	}

	return {
		ask,
		close() {
			setQuestion(null);
			setUnconfirmedFile(null);
		},
		confirm: () => upload(question!.expenseId, question!.file, question!.current),
		dialog: { error, progress, question },
		progress,
		/** An attempt to replace the file in question went out and its result is unknown. */
		unconfirmed: question?.file === unconfirmedFile,
		upload,
	};
}

export function FileRow({
	filename,
	label,
	sizeBytes,
}: {
	filename: string;
	label: string;
	sizeBytes: number;
}) {
	return (
		<div className="flex min-w-0 flex-wrap justify-between gap-x-4">
			<dt className="text-ink-muted">{label}</dt>
			<dd className="min-w-0 font-semibold [overflow-wrap:anywhere]">
				{filename}{" "}
				<span className="text-ink-muted font-normal tabular-nums">
					· {formatFileSize(sizeBytes)}
				</span>
			</dd>
		</div>
	);
}

/** Both files side by side, and what happens to the one already stored. */
export function ReceiptReplacement({
	current,
	expenseId,
	file,
}: {
	current: StoredReceipt;
	expenseId: string;
	file: File;
}) {
	const sameFile = current.filename === file.name && current.sizeBytes === file.size;
	return (
		<div className="min-w-0 text-sm leading-6">
			<dl className="grid min-w-0 gap-1">
				<FileRow filename={current.filename} label="Se borra" sizeBytes={current.sizeBytes} />
				<FileRow filename={file.name} label="Se sube" sizeBytes={file.size} />
			</dl>
			<p className="mt-2">
				El archivo que se borra no se puede recuperar. Ábrelo antes si quieres conservar una copia.
				{sameFile
					? " Tiene el mismo nombre y tamaño que el tuyo: quizás un intento anterior sí se guardó."
					: null}
			</p>
			<a
				className="text-accent-strong focus-visible:outline-accent -mb-2 inline-flex min-h-11 items-center gap-1.5 font-semibold underline-offset-4 hover:underline focus-visible:outline-2"
				href={`/api/expenses/${expenseId}/receipt`}
				rel="noreferrer"
				target="_blank"
			>
				Ver el archivo actual <ExternalLink aria-hidden size={14} />
				<span className="sr-only">Se abre en otra pestaña</span>
			</a>
		</div>
	);
}

export function ReceiptReplacementDialog({
	error,
	note,
	onClose,
	onConfirm,
	pending,
	progress,
	question,
}: {
	error: string;
	/** What already happened to the rest of the expense. */
	note?: string;
	onClose: () => void;
	onConfirm: () => void;
	pending: boolean;
	progress: number | null;
	question: ReplacementQuestion | null;
}) {
	const comparison = useRef<HTMLDivElement>(null);
	const attaching = question !== null && !question.current;
	const changedUpload = question?.changed ? (question.current?.id ?? "missing") : null;
	useLayoutEffect(() => {
		// A second Enter must not authorize replacement of a newly arrived file.
		if (!changedUpload) return;
		comparison.current?.focus({ preventScroll: true });
		comparison.current?.scrollIntoView?.({ block: "start" });
	}, [changedUpload]);
	return (
		<Dialog
			description={
				attaching
					? "Cuando revisamos el gasto, no tenía comprobante. Decide si quieres adjuntar tu archivo."
					: question?.changed
						? "Cuando revisamos el gasto, tenía un archivo distinto del que viste."
						: "Cuando revisamos el gasto, ya tenía un archivo."
			}
			onClose={() => {
				if (!pending) onClose();
			}}
			open={question !== null}
			scrollableReview
			title={
				attaching
					? "¿Adjuntar el comprobante?"
					: question?.changed
						? "El comprobante cambió"
						: "¿Reemplazar el comprobante?"
			}
		>
			{question ? (
				<div className="grid min-w-0 gap-5">
					<div
						aria-label={
							attaching
								? "Archivo que puedes adjuntar"
								: changedUpload
									? "El comprobante cambió. Revisa los dos archivos."
									: "Archivos a comparar"
						}
						className="focus-visible:outline-accent min-w-0 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2"
						data-dialog-initial-focus={changedUpload ? "" : undefined}
						ref={comparison}
						role="group"
						tabIndex={-1}
					>
						{question.current ? (
							<ReceiptReplacement
								{...question}
								current={question.current}
								key={question.current.id}
							/>
						) : (
							<dl className="min-w-0 text-sm leading-6">
								<FileRow
									filename={question.file.name}
									label="Por adjuntar"
									sizeBytes={question.file.size}
								/>
							</dl>
						)}
					</div>
					<ReviewActions
						// After a failure, which file is the current one may not be known.
						cancelLabel={error ? "Cerrar" : attaching ? "No adjuntar" : "Conservar el actual"}
						confirmLabel={attaching ? "Adjuntar comprobante" : "Reemplazar comprobante"}
						error={error}
						onCancel={onClose}
						onConfirm={onConfirm}
						pending={pending}
						pendingLabel={
							progress === null
								? attaching
									? "Adjuntando…"
									: "Reemplazando…"
								: `Subiendo ${progress}%`
						}
						variant={attaching ? "primary" : "danger"}
					>
						{note}
					</ReviewActions>
				</div>
			) : null}
		</Dialog>
	);
}
