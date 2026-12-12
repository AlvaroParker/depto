"use client";

import { FilePenLine, Save } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import {
	draftContentFromFields,
	ExpenseFields,
	useExpenseFields,
} from "@/components/expenses/expense-fields";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/api/client";
import { createDraft, uploadDraftReceipt } from "@/lib/api/expense-drafts";
import { uploadReceipt } from "@/lib/api/receipts";
import { DEFAULT_EXPENSE_KIND_ID } from "@/lib/const/expense-kinds";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { createId } from "@/lib/util/ids";
import { receiptFileError } from "@/lib/util/receipt-file";

interface ExpenseFormProps {
	canEditFinancials?: boolean;
	defaultDate: string;
	expense?: ExpenseDetail;
	expenseKinds: ExpenseKind[];
	participants: Participant[];
	payers?: Participant[];
}

export function ExpenseForm({
	canEditFinancials = true,
	defaultDate,
	expense,
	expenseKinds,
	participants,
	payers = participants,
}: ExpenseFormProps) {
	const router = useRouter();
	const fields = useExpenseFields(
		{
			amountMinor: expense?.amountMinor ?? null,
			description: expense?.description ?? "",
			expenseDate: expense?.expenseDate ?? defaultDate,
			initialPaidParticipantIds: [],
			kindId:
				expense?.kind.id ??
				expenseKinds.find((kind) => kind.id === DEFAULT_EXPENSE_KIND_ID)?.id ??
				// Households created later have their own IDs; their "Otros" category uses this icon.
				expenseKinds.find((kind) => kind.iconKey === "other")?.id ??
				expenseKinds[0]?.id ??
				"",
			name: expense?.name ?? "",
			participantIds: expense
				? expense.shares.map((share) => share.participant.id)
				: participants.map((participant) => participant.id),
			payerId: expense?.payer.id ?? "",
			sendEmailNotifications: true,
			shareAmounts: expense
				? Object.fromEntries(
						expense.shares.map((share) => [share.participant.id, share.shareAmountMinor]),
					)
				: Object.fromEntries(participants.map((participant) => [participant.id, 0])),
			splitMode: expense?.splitMode ?? "equal",
		},
		participants,
		{
			financialFieldsLocked: Boolean(expense?.splitMode === "open" && !canEditFinancials),
		},
	);
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [formError, setFormError] = useState("");
	const [receiptProgress, setReceiptProgress] = useState<number | null>(null);
	const [receipt, setReceipt] = useState<File | null>(null);
	/** Where the saved record is when only its file failed, so it is never saved a second time. */
	const [saved, setSaved] = useState<{ href: string; label: string } | null>(null);
	const draftKey = useRef("");
	const [saving, setSaving] = useState<"draft" | "expense">("expense");
	const [pending, startTransition] = useTransition();

	function resetErrors(): boolean {
		setErrors({});
		setFormError("");
		if (fields.focusAmountError()) return false;
		const receiptError = receipt && receiptFileError(receipt);
		if (receiptError) setErrors({ receipt: [receiptError] });
		return !receiptError;
	}

	function submit(formData: FormData) {
		if (!resetErrors()) return;
		if (fields.manualAllocationInvalid) {
			setErrors({
				shareAllocations: [
					fields.allocatedTotal > fields.amountMinor
						? "Los montos elegidos superan el total del gasto."
						: "Los montos deben sumar exactamente el total del gasto.",
				],
			});
			return;
		}
		if (fields.focusPaidError()) return;
		const input: ExpenseInput = {
			amountMinor: fields.amountMinor,
			currency: "CLP",
			description: fields.description.trim() || null,
			expenseDate: fields.expenseDate,
			kindId: fields.kindId,
			name: fields.name,
			paidByParticipantId: fields.payerId,
			participantIds: fields.participantIds,
			shareAllocations: fields.shareAllocations,
			splitMode: fields.splitMode,
		};
		setSaving("expense");
		startTransition(async () => {
			const result = await apiRequest<ExpenseDetail>(
				expense ? `/api/expenses/${expense.id}` : "/api/expenses",
				{
					body: JSON.stringify({
						...input,
						...(expense
							? { resetPaidReimbursements: formData.get("resetPaidReimbursements") === "on" }
							: {
									initialPaidParticipantIds: fields.initialPaidParticipantIds,
									sendEmailNotifications: fields.sendEmailNotifications,
								}),
					}),
					method: expense ? "PATCH" : "POST",
				},
			);
			if (result.err) {
				setErrors(result.val.errors ?? {});
				setFormError(result.val.message);
				return;
			}
			const href = `/expenses/${result.val.id}`;
			if (receipt) {
				setReceiptProgress(0);
				const upload = await uploadReceipt(result.val.id, receipt, setReceiptProgress);
				setReceiptProgress(null);
				if (upload.err) {
					setSaved({ href, label: "Ir al gasto para subirlo" });
					setFormError(
						"El gasto se guardó sin el comprobante. Abre el gasto para volver a subir el archivo.",
					);
					return;
				}
			}
			router.push(href);
			router.refresh();
		});
	}

	function saveAsDraft() {
		if (!resetErrors()) return;
		draftKey.current ||= createId();
		setSaving("draft");
		startTransition(async () => {
			const result = await createDraft(draftContentFromFields(fields), draftKey.current);
			if (result.err) {
				setErrors(result.val.errors ?? {});
				setFormError(result.val.message);
				return;
			}
			const { id, version } = result.val.draft;
			if (receipt) {
				setReceiptProgress(0);
				const upload = await uploadDraftReceipt(id, receipt, version, setReceiptProgress);
				setReceiptProgress(null);
				if (upload.err) {
					setSaved({ href: `${expenseDraftPath(id)}/edit`, label: "Ir al borrador para subirlo" });
					setFormError(
						"El borrador se guardó sin el comprobante. Ábrelo para volver a subir el archivo.",
					);
					return;
				}
			}
			router.push(expenseDraftPath(id));
			router.refresh();
		});
	}

	return (
		<form
			className="grid max-w-full min-w-0 gap-7"
			onSubmit={(event) => {
				event.preventDefault();
				submit(new FormData(event.currentTarget));
			}}
		>
			<ExpenseFields
				autoFocusName
				errors={errors}
				expenseKinds={expenseKinds}
				fields={fields}
				isNew={!expense}
				payers={payers}
				receipt={
					<AttachmentInput
						accept={RECEIPT_CONTENT_TYPES}
						disabled={pending}
						file={receipt}
						hint="JPG, PNG, WebP o PDF · máximo 10 MB"
						id="receipt"
						label="Comprobante (opcional)"
						onChange={(file) => {
							setReceipt(file);
							setErrors((current) => ({ ...current, receipt: undefined }));
						}}
						onClear={() => {
							setReceipt(null);
							setErrors((current) => ({ ...current, receipt: undefined }));
						}}
					/>
				}
			/>
			{expense?.shares.some((share) => share.status === "paid") && !fields.financialFieldsLocked ? (
				<label className="border-warning/25 bg-warning/8 grid grid-cols-[auto_1fr] gap-3 rounded-2xl border p-4 text-sm">
					<input className="mt-1 size-4" name="resetPaidReimbursements" type="checkbox" />
					<span>
						<strong className="text-warning-strong block">Confirmar recálculo financiero</strong>
						<span className="text-ink-muted mt-1 block leading-6">
							Los cambios financieros reiniciarán reembolsos pagados y eliminarán sus comprobantes.
						</span>
					</span>
				</label>
			) : null}

			{formError ? (
				<p
					className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
					role="alert"
				>
					{formError}
				</p>
			) : null}

			{!expense && !saved ? (
				<p className="text-ink-muted text-sm leading-6">
					El borrador es privado y puedes guardarlo incompleto. No modifica saldos ni envía correos
					hasta que lo publiques.
				</p>
			) : null}
			<div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:justify-end">
				<Button
					disabled={pending}
					onClick={() => router.back()}
					variant={expense ? "secondary" : "ghost"}
				>
					Cancelar
				</Button>
				{saved ? (
					<Link
						className="bg-accent text-accent-foreground inline-flex min-h-11 items-center justify-center rounded-full px-5 text-sm font-semibold"
						href={saved.href}
					>
						{saved.label}
					</Link>
				) : null}
				{expense ? null : (
					<Button
						className="sm:min-w-52"
						disabled={pending || Boolean(saved)}
						onClick={saveAsDraft}
						variant="secondary"
					>
						<FilePenLine aria-hidden size={18} />{" "}
						{pending && saving === "draft" ? "Guardando…" : "Guardar borrador"}
					</Button>
				)}
				<Button className="sm:min-w-48" disabled={pending || Boolean(saved)} type="submit">
					<Save aria-hidden size={18} />{" "}
					{pending && saving === "expense"
						? "Guardando…"
						: expense
							? "Guardar cambios"
							: "Guardar gasto"}
				</Button>
				{receiptProgress !== null ? (
					<span className="text-ink-muted self-center text-sm">
						Subiendo comprobante {receiptProgress}%
					</span>
				) : null}
			</div>
		</form>
	);
}
