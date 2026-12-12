"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
	ReceiptReplacementDialog,
	type ReceiptUploadStep,
	useReceiptUpload,
} from "@/components/expenses/review/receipt-replacement";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type { StoredReceipt } from "@/lib/types/receipt";
import { receiptFileError } from "@/lib/util/receipt-file";

export function ReceiptField({
	expenseId,
	receipt,
}: {
	expenseId: string;
	/** The file on this page, which is the only one an upload from here may replace. */
	receipt: StoredReceipt | null;
}) {
	const router = useRouter();
	const [error, setError] = useState("");
	const upload = useReceiptUpload();
	const { progress } = upload;

	function settle(step: ReceiptUploadStep) {
		if (step.kind === "failed") setError(step.message);
		// After an uncertain attempt, the page shows which file is stored.
		if (step.kind === "attached" || (step.kind === "failed" && step.unconfirmed)) router.refresh();
	}

	async function select(file: File) {
		const problem = receiptFileError(file);
		setError(problem ?? "");
		if (problem) return;
		if (receipt) upload.ask({ changed: false, current: receipt, expenseId, file });
		else settle(await upload.upload(expenseId, file, null));
	}

	return (
		<div>
			<AttachmentInput
				accept={RECEIPT_CONTENT_TYPES}
				chooseLabel={
					progress !== null
						? `Subiendo ${progress}%`
						: receipt
							? "Cambiar comprobante"
							: "Subir comprobante"
				}
				disabled={progress !== null}
				hint="JPG, PNG, WebP o PDF · máximo 10 MB"
				label="Comprobante"
				onChange={(file) => void select(file)}
			/>
			<p aria-live="polite" className="sr-only" role="status">
				{progress !== null ? `Subiendo comprobante: ${progress}%` : ""}
			</p>
			{error && !upload.dialog.question ? (
				<p className="text-danger mt-2 text-sm" role="alert">
					{error}
				</p>
			) : null}
			<ReceiptReplacementDialog
				{...upload.dialog}
				onClose={upload.close}
				onConfirm={() => {
					setError("");
					void upload.confirm().then(settle);
				}}
				pending={progress !== null}
			/>
		</div>
	);
}
