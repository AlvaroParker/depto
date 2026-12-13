"use client";

import { ExternalLink, LoaderCircle, Paperclip } from "lucide-react";
import { useRef, useState, useTransition } from "react";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { addTransferProof } from "@/lib/api/transfers";
import { PAYMENT_PROOF_CONTENT_TYPES } from "@/lib/const/payment-proofs";
import type { TransferDetail } from "@/lib/types/transfer";
import { paymentProofFileError } from "@/lib/util/attachment-file";
import { formatDateTime } from "@/lib/util/format";

/** One entry per file. Paying several expenses at once stores the same file once for each. */
function distinctFiles(proofs: TransferDetail["proofs"]): TransferDetail["proofs"] {
	const files = new Map<string, TransferDetail["proofs"][number]>();
	for (const proof of proofs) {
		const key = JSON.stringify([
			proof.expenseId !== null,
			proof.filename,
			proof.sizeBytes,
			proof.uploadedAt,
			proof.uploadedByUserId,
		]);
		if (!files.has(key)) files.set(key, proof);
	}
	return [...files.values()];
}

export function TransferProofs({
	canAdd,
	onAdded,
	transfer,
}: {
	canAdd: boolean;
	onAdded: () => void;
	transfer: TransferDetail;
}) {
	const [adding, setAdding] = useState(false);
	const [file, setFile] = useState<File | null>(null);
	const [reading, setReading] = useState(false);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();
	const busy = useRef(false);
	const proofs = distinctFiles(transfer.proofs);

	function choose(selected: File | null) {
		setFile(selected);
		setError((selected && paymentProofFileError(selected)) ?? "");
	}

	function save() {
		if (!file || reading || busy.current) return;
		busy.current = true;
		setError("");
		startTransition(async () => {
			const result = await addTransferProof(transfer.id, file, setProgress);
			busy.current = false;
			setProgress(null);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			setFile(null);
			setAdding(false);
			onAdded();
		});
	}

	return (
		<section aria-labelledby="transfer-proofs" className="border-line border-t py-6">
			<h2 className="font-display text-2xl font-semibold" id="transfer-proofs">
				{proofs.length > 1 ? "Comprobantes" : "Comprobante"}
			</h2>
			{proofs.length ? (
				<ul className="divide-line mt-2 divide-y">
					{proofs.map((proof) => (
						<li
							className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 py-2"
							key={proof.id}
						>
							<Paperclip aria-hidden className="text-ink-faint" size={16} />
							<div className="min-w-0">
								<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
									{proof.filename}
								</p>
								<p className="text-ink-muted text-xs leading-5 [overflow-wrap:anywhere]">
									Subido el {formatDateTime(proof.uploadedAt)}
									{transfer.userNames[proof.uploadedByUserId]
										? ` por ${transfer.userNames[proof.uploadedByUserId]}`
										: ""}
								</p>
								<p className="text-ink-muted text-xs leading-5">
									{proof.expenseId !== null
										? "Comprobante de cuota · la casa puede verlo mientras el gasto esté activo"
										: "Solo pueden verlo quien envió el dinero y quien lo recibió"}
								</p>
							</div>
							<a
								aria-label={`Ver comprobante ${proof.filename} en otra pestaña · ${proof.expenseId !== null ? "de cuota, compartido con la casa mientras el gasto esté activo" : "privado entre las dos partes"}`}
								className="text-ink-muted hover:text-ink hover:bg-ink/6 inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-sm font-semibold transition focus-visible:outline-2"
								href={`/api/transfers/${encodeURIComponent(transfer.id)}/proofs/${proof.id}`}
								rel="noreferrer"
								target="_blank"
							>
								Ver <ExternalLink aria-hidden size={14} />
							</a>
						</li>
					))}
				</ul>
			) : (
				<p className="text-ink-muted mt-2 text-sm leading-6">
					Esta transferencia no tiene comprobante.
				</p>
			)}
			{canAdd ? (
				adding ? (
					<div className="mt-4 grid gap-4">
						<AttachmentInput
							accept={PAYMENT_PROOF_CONTENT_TYPES}
							disabled={pending}
							file={file}
							hint={`JPG, PNG o WebP · máximo 10 MB. Solo pueden verlo quien envió el dinero y quien lo recibió.${proofs.length ? " Los anteriores se conservan." : ""}`}
							id="transfer-new-proof"
							label="Nuevo comprobante"
							onChange={choose}
							onClear={() => choose(null)}
							onReadingChange={setReading}
						/>
						{progress !== null ? (
							<p className="text-ink-muted text-sm tabular-nums" role="status">
								{progress < 100 ? `Subiendo comprobante ${progress}%` : "Guardando el comprobante…"}
							</p>
						) : null}
						{error ? (
							<p className="text-danger text-sm" role="alert">
								{error}
							</p>
						) : null}
						<div className="flex flex-wrap gap-2">
							<Button
								disabled={pending || reading || !file || Boolean(paymentProofFileError(file))}
								onClick={save}
							>
								{pending ? (
									<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
								) : null}
								Guardar comprobante
							</Button>
							<Button
								disabled={pending}
								onClick={() => {
									choose(null);
									setAdding(false);
								}}
								variant="ghost"
							>
								Cancelar
							</Button>
						</div>
					</div>
				) : (
					<Button className="mt-3" onClick={() => setAdding(true)} variant="secondary">
						{proofs.length ? "Agregar otro comprobante" : "Agregar comprobante"}
					</Button>
				)
			) : null}
		</section>
	);
}
