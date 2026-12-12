"use client";

import { FilePenLine, Save } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import {
	draftContentFromFields,
	ExpenseFields,
	useExpenseFields,
	usePresetRoster,
} from "@/components/expenses/expense-fields";
import type { ReceiptEditorHandle } from "@/components/expenses/receipt-editor";
import {
	CorrectionDialog,
	type CorrectionStep,
	useCorrectionReview,
} from "@/components/expenses/review/correction-review";
import { DuplicateDialog, useDuplicateReview } from "@/components/expenses/review/duplicate-review";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { createDraft, type CreatedDraft, uploadDraftReceipt } from "@/lib/api/expense-drafts";
import { createReviewedExpense } from "@/lib/api/expense-review";
import { uploadReceipt } from "@/lib/api/receipts";
import { DEFAULT_EXPENSE_KIND_ID } from "@/lib/const/expense-kinds";
import { RECEIPT_CONTENT_TYPES } from "@/lib/const/receipts";
import { useUnsavedChanges } from "@/lib/hooks/use-unsaved-changes";
import type { PresetCatalog } from "@/lib/split-presets";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseCreateInput, ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import { expenseDraftPath } from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { createId } from "@/lib/util/ids";
import { receiptFileError } from "@/lib/util/receipt-file";
import { editableReceipt, toItemizationInput } from "@/lib/util/receipt-lines";

interface ExpenseFormProps {
	canEditFinancials?: boolean;
	defaultDate: string;
	expense?: ExpenseDetail;
	expenseKinds: ExpenseKind[];
	householdName?: string;
	participants: Participant[];
	payers?: Participant[];
	presets?: PresetCatalog | null;
}

interface SavedRecord {
	/** What is written here is not in that record, so it can still be saved as another draft. */
	another?: boolean;
	href?: string;
	label?: string;
}

/**
 * A retry found the draft it had already created, but someone has changed it since. Its latest
 * version stays as it is, and attaching the chosen file becomes a decision made while looking at it.
 */
function changedDraft(
	{ draft, saved }: CreatedDraft,
	file: File | null,
): { message: string; record: SavedRecord } {
	const path = expenseDraftPath(draft.id);
	const another = !saved || draft.status === "discarded";
	const [change, href, label] = draft.publishedExpenseId
		? ["y ya se publicó como gasto", `/expenses/${draft.publishedExpenseId}`, "Ver el gasto"]
		: draft.status === "discarded"
			? ["y después se descartó"]
			: [
					"y cambió después. Conservamos su última versión",
					file ? `${path}/edit#receipt` : path,
					"Abrir el borrador guardado",
				];
	return {
		message: [
			`Este borrador ya se había guardado ${change}.`,
			another ? "Lo que ves aquí no está guardado." : "",
			file
				? `No subimos «${file.name}».${href ? " Ábrelo y decide si quieres adjuntarlo." : ""}`
				: "",
		]
			.filter(Boolean)
			.join(" "),
		record: { another, href, label },
	};
}

export function ExpenseForm({
	canEditFinancials = true,
	defaultDate,
	expense: initialExpense,
	expenseKinds,
	householdName,
	participants: loaded,
	payers: eligiblePayers,
	presets,
}: ExpenseFormProps) {
	const router = useRouter();
	const { participants, payers, include } = usePresetRoster(loaded, eligiblePayers);
	// The editable fields and the version used to save them must come from the same read.
	const [expense] = useState(initialExpense);
	const recordedShares =
		expense &&
		Object.fromEntries(
			expense.shares.map((share) => [share.participant.id, share.shareAmountMinor]),
		);
	const fields = useExpenseFields(
		{
			amountMinor: expense?.amountMinor ?? null,
			description: expense?.description ?? "",
			expenseDate: expense?.expenseDate ?? defaultDate,
			initialPaidParticipantIds: [],
			itemization: expense?.itemization && editableReceipt(expense.itemization),
			kindId:
				expense?.kind.id ??
				expenseKinds.find((kind) => kind.id === DEFAULT_EXPENSE_KIND_ID)?.id ??
				// Households created later have their own IDs; their "Otros" category uses this icon.
				expenseKinds.find((kind) => kind.iconKey === "other")?.id ??
				expenseKinds[0]?.id ??
				"",
			merchantName: expense?.merchantName ?? "",
			name: expense?.name ?? "",
			participantIds: expense
				? (expense.itemization?.defaultParticipantIds ??
					expense.shares.map((share) => share.participant.id))
				: participants.map((participant) => participant.id),
			payerId: expense?.payer.id ?? "",
			sendEmailNotifications: true,
			shareAmounts:
				recordedShares ??
				Object.fromEntries(participants.map((participant) => [participant.id, 0])),
			splitMode: expense?.splitMode ?? "equal",
		},
		participants,
		{
			financialFieldsLocked: Boolean(expense?.splitMode === "open" && !canEditFinancials),
			payers,
			recordedShares: expense?.itemization ? recordedShares : undefined,
		},
	);
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [formError, setFormError] = useState("");
	const [receiptProgress, setReceiptProgress] = useState<number | null>(null);
	const [receipt, setReceipt] = useState<File | null>(null);
	/** The record already exists, so this form must not save it a second time. */
	const [saved, setSaved] = useState<SavedRecord | null>(null);
	const [leaving, setLeaving] = useState(false);
	const draftKey = useRef("");
	const [draftUnconfirmed, setDraftUnconfirmed] = useState(false);
	const [saving, setSaving] = useState<"draft" | "expense">("expense");
	const [pending, startTransition] = useTransition();
	// What is sent is fixed when saving starts. Nothing written later would reach the saved record.
	const locked = pending || leaving || saved !== null;
	const alert = useRef<HTMLParagraphElement>(null);

	// Saving disables whatever had focus, which would leave a keyboard user nowhere.
	useEffect(() => {
		if (!pending && formError && document.activeElement === document.body) alert.current?.focus();
	}, [formError, pending]);

	function leaveTo(href: string) {
		setLeaving(true);
		router.push(href);
		router.refresh();
	}

	const correction = useCorrectionReview(expense);
	const duplicates = useDuplicateReview();
	const receiptEditor = useRef<ReceiptEditorHandle>(null);
	const content = draftContentFromFields(fields);
	const [initialContent] = useState(content);
	const receiptLines = ({ amountMinor, itemization, participantIds }: typeof content) =>
		JSON.stringify([amountMinor, itemization, [...(participantIds ?? [])].sort()]);
	const linesChanged =
		Boolean(fields.itemization) &&
		(fields.hasAmountErrors || receiptLines(content) !== receiptLines(initialContent));
	const hasReceiptWork =
		linesChanged || fields.extras.unusedReceipt !== undefined || fields.extras.pastedText !== "";
	const confirmLeaving = useUnsavedChanges(
		!leaving && (saved ? Boolean(saved.another) : hasReceiptWork || draftUnconfirmed),
		pending,
	);

	function attachReceipt(file: File) {
		setReceipt(file);
		setErrors((current) => ({ ...current, receipt: undefined }));
	}

	function resetErrors(): boolean {
		setErrors({});
		setFormError("");
		if (fields.focusAmountError()) return false;
		const receiptError = receipt && receiptFileError(receipt);
		if (receiptError) setErrors({ receipt: [receiptError] });
		return !receiptError;
	}

	/** Lines nobody touched go back as the shares they already gave, so no peso moves. */
	function divisionInput(): Pick<
		ExpenseInput,
		"itemization" | "participantIds" | "shareAllocations" | "splitMode"
	> {
		const { itemization, participantIds } = fields;
		if (itemization && (linesChanged || !expense?.itemization))
			return { itemization: toItemizationInput(itemization), participantIds };
		if (itemization && expense)
			return {
				participantIds: expense.shares.map((share) => share.participant.id),
				shareAllocations: expense.shares.map((share) => ({
					participantId: share.participant.id,
					shareAmountMinor: share.shareAmountMinor,
				})),
				splitMode: "custom",
			};
		return {
			participantIds,
			shareAllocations: fields.shareAllocations,
			splitMode: fields.splitMode,
		};
	}

	function fail(error: ApiError) {
		setErrors(error.errors ?? {});
		setFormError(error.message);
	}

	/** The expense is saved. What is left is its file, which can fail without losing the expense. */
	async function finish(id: string) {
		correction.close();
		duplicates.close();
		const href = `/expenses/${id}`;
		if (receipt) {
			setReceiptProgress(0);
			const upload = await uploadReceipt(id, receipt, setReceiptProgress);
			setReceiptProgress(null);
			if (upload.err) {
				setSaved({ href, label: "Ir al gasto para subirlo" });
				setFormError(
					"El gasto se guardó sin el comprobante. Abre el gasto para volver a subir el archivo.",
				);
				return;
			}
		}
		leaveTo(href);
	}

	async function continueCorrection(step: CorrectionStep) {
		if (step.kind === "saved") await finish(expense!.id);
		else if (step.kind === "failed") fail(step.error);
	}

	async function create(input: ExpenseCreateInput) {
		const result = await createReviewedExpense(input, duplicates.begin(JSON.stringify(input)));
		if (result.ok) return finish(result.val.id);
		if (!duplicates.handle(result.val)) fail(result.val);
	}

	function submit() {
		if (!resetErrors()) return;
		if (!Number.isSafeInteger(fields.amountMinor) || fields.amountMinor <= 0) {
			setErrors({ amountMinor: ["Ingresa un monto válido en pesos enteros."] });
			document.getElementById("amountMinor")?.focus();
			return;
		}
		// Lines nobody touched are not sent, so an older receipt that does not add up can be renamed.
		const allowUnfinished = Boolean(expense?.itemization) && !linesChanged;
		if (fields.itemization && !receiptEditor.current?.check({ allowUnfinished })) return;
		if (fields.manualAllocationInvalid) {
			setErrors({
				manualTotal: [
					fields.allocatedTotal > fields.amountMinor
						? "Los montos elegidos superan el total del gasto."
						: "Los montos deben sumar exactamente el total del gasto.",
				],
			});
			document.getElementById("shareAllocations")?.focus();
			return;
		}
		if (fields.focusPaidError()) return;
		if (!fields.confirmWithoutReceipt({ paste: true })) return;
		const input: ExpenseInput = {
			amountMinor: fields.amountMinor,
			currency: "CLP",
			description: fields.description.trim() || null,
			expenseDate: fields.expenseDate,
			kindId: fields.kindId,
			merchantName: fields.merchantName.trim() || null,
			name: fields.name,
			paidByParticipantId: fields.payerId,
			...divisionInput(),
		};
		setSaving("expense");
		if (expense) {
			startTransition(async () => continueCorrection(await correction.submit(input)));
			return;
		}
		const purchase: ExpenseCreateInput = {
			...input,
			initialPaidParticipantIds: fields.initialPaidParticipantIds,
			sendEmailNotifications: fields.sendEmailNotifications,
		};
		startTransition(() => create(purchase));
	}

	function saveAsDraft() {
		if (!resetErrors()) return;
		if (fields.itemization && !receiptEditor.current?.check({ allowUnfinished: true })) return;
		if (!fields.confirmWithoutReceipt({ paste: true })) return;
		// Keeping the key makes a retry find the draft an earlier attempt created. A new one is a
		// choice to save what is written here as a separate draft.
		if (saved?.another || !draftKey.current) draftKey.current = createId();
		setSaved(null);
		setSaving("draft");
		startTransition(async () => {
			const result = await createDraft(content, draftKey.current);
			if (result.err) {
				setErrors(result.val.errors ?? {});
				if (result.val.code === "NETWORK_ERROR" || (result.val.httpStatus ?? 0) >= 500) {
					setDraftUnconfirmed(true);
				}
				setFormError(result.val.message);
				return;
			}
			setDraftUnconfirmed(false);
			const { draft, untouched } = result.val;
			if (!untouched) {
				const { message, record } = changedDraft(result.val, receipt);
				setSaved(record);
				setFormError(message);
				return;
			}
			if (receipt) {
				setReceiptProgress(0);
				const upload = await uploadDraftReceipt(
					draft.id,
					receipt,
					draft.version,
					setReceiptProgress,
				);
				setReceiptProgress(null);
				if (upload.err) {
					setSaved({
						href: `${expenseDraftPath(draft.id)}/edit#receipt`,
						label: "Ir al borrador para revisarlo",
					});
					setFormError(
						"El borrador se guardó, pero no pudimos confirmar que el comprobante se subiera. Ábrelo para revisar el archivo.",
					);
					return;
				}
			}
			leaveTo(expenseDraftPath(draft.id));
		});
	}

	return (
		<form
			className="max-w-full min-w-0"
			onSubmit={(event) => {
				event.preventDefault();
				if (!locked) submit();
			}}
		>
			<ExpenseFields
				autoFocusName
				disabled={locked}
				errors={errors}
				expenseKinds={expenseKinds}
				fields={fields}
				isNew={!expense}
				linesRequired={Boolean(expense?.itemization)}
				onAttachReceipt={attachReceipt}
				onPresetApplied={(people) => {
					include(people);
					setErrors({});
					setFormError("");
				}}
				payers={payers.filter(
					(person) =>
						person.active !== false ||
						person.id === fields.payerId ||
						person.id === expense?.payer.id,
				)}
				presets={presets}
				presetsDisabled={pending || Boolean(saved)}
				previousShares={recordedShares}
				receiptEditorRef={receiptEditor}
				receiptOriginal={
					receipt
						? { contentType: receipt.type, filename: receipt.name, source: receipt }
						: expense?.receiptFilename
							? {
									contentType: expense.receiptContentType ?? "",
									filename: expense.receiptFilename,
									source: `/api/expenses/${expense.id}/receipt`,
								}
							: null
				}
				receipt={
					<AttachmentInput
						accept={RECEIPT_CONTENT_TYPES}
						disabled={locked}
						file={receipt}
						hint="JPG, PNG, WebP o PDF · máximo 10 MB"
						id="receipt"
						label="Comprobante (opcional)"
						onChange={attachReceipt}
						onClear={() => {
							setReceipt(null);
							setErrors((current) => ({ ...current, receipt: undefined }));
						}}
					/>
				}
			>
				{formError ? (
					<p
						className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm leading-6 [overflow-wrap:anywhere] outline-none"
						ref={alert}
						role="alert"
						tabIndex={-1}
					>
						{formError}
					</p>
				) : null}
				{draftUnconfirmed ? (
					<p className="text-sm leading-6">
						Es posible que tu borrador ya esté guardado. Vuelve a guardar el borrador o revisa la
						lista antes de registrar el gasto para evitar duplicarlo.{" "}
						<a
							className="font-semibold underline"
							href="/expenses/drafts"
							rel="noreferrer"
							target="_blank"
						>
							Revisar borradores en otra pestaña
						</a>
					</p>
				) : !expense && !saved ? (
					<p className="text-ink-muted text-sm leading-6">
						El borrador es privado y puedes guardarlo incompleto. No modifica saldos ni envía
						correos hasta que lo publiques. Si ya hay una compra parecida, te preguntaremos antes de
						registrar el gasto.
					</p>
				) : null}
				<div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:justify-end">
					<Button
						disabled={pending}
						onClick={() => {
							if (confirmLeaving()) router.back();
						}}
						variant={expense ? "secondary" : "ghost"}
					>
						Cancelar
					</Button>
					{saved?.href ? (
						<Link
							className="bg-accent text-accent-foreground inline-flex min-h-11 items-center justify-center rounded-full px-5 text-sm font-semibold"
							href={saved.href}
							rel={saved.another ? "noreferrer" : undefined}
							target={saved.another ? "_blank" : undefined}
						>
							{saved.label}
							{saved.another ? " en otra pestaña" : ""}
						</Link>
					) : null}
					{expense ? null : (
						<Button
							className="sm:min-w-52"
							disabled={saved?.another ? pending : locked}
							onClick={saveAsDraft}
							variant="secondary"
						>
							<FilePenLine aria-hidden size={18} />{" "}
							{pending && saving === "draft"
								? "Guardando…"
								: saved?.another
									? "Guardar como otro borrador"
									: "Guardar borrador"}
						</Button>
					)}
					{/* Keep the trigger focusable while saving so the review can restore focus. */}
					<Button
						aria-disabled={pending}
						className="aria-disabled:cursor-not-allowed aria-disabled:opacity-55 sm:min-w-48"
						disabled={leaving || Boolean(saved)}
						type="submit"
					>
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
			</ExpenseFields>
			{expense ? (
				<CorrectionDialog
					{...correction.dialog}
					householdName={householdName}
					onClose={correction.close}
					onConfirm={() =>
						startTransition(async () => continueCorrection(await correction.confirm()))
					}
					pending={pending}
				/>
			) : (
				<DuplicateDialog
					{...duplicates.dialog}
					action="save"
					onClose={duplicates.close}
					onConfirm={() => {
						duplicates.acknowledge();
						submit();
					}}
					pending={pending}
				/>
			)}
		</form>
	);
}
