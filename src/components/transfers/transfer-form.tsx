"use client";

import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import { BankAccountCopyAction } from "@/components/payments/bank-account-copy-action";
import { type ExpenseChoice, ExpensePicker } from "@/components/transfers/expense-picker";
import {
	Notice,
	UnappliedMoneyNotice,
	UnsupportedCurrencyNotice,
} from "@/components/transfers/notice";
import { TransferReviewPanel } from "@/components/transfers/transfer-review-panel";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { previewTransfer, recordTransfer } from "@/lib/api/transfers";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { PAYMENT_PROOF_CONTENT_TYPES } from "@/lib/const/payment-proofs";
import {
	INSUFFICIENT_BALANCE_CODE,
	SELECTION_UNAVAILABLE_CODE,
	TRANSFER_CONFLICT_CODE,
} from "@/lib/const/transfers";
import type { BankTransferDetails } from "@/lib/types/bank-account";
import type {
	TransferError,
	TransferLine,
	TransferReview,
	UnappliedMoney,
} from "@/lib/types/transfer";
import type { PayableExpense } from "@/lib/util/allocate-transfer";
import { paymentProofFileError } from "@/lib/util/attachment-file";
import { addDays, santiagoDate } from "@/lib/util/calendar";
import { parseClpAmount } from "@/lib/util/clp-input";
import { expenseCountLabel, formatMoney } from "@/lib/util/format";

interface TransferFormProps {
	bankTransferDetails: BankTransferDetails | null;
	/** What is owed to the recipient, oldest first. */
	expenses: PayableExpense[];
	recipient: { id: string; name: string };
	/** The current day in Chile when the page was rendered. */
	today: string;
	unapplied: UnappliedMoney | null;
}

interface FieldErrors {
	amount?: string;
	expenses?: string;
	paidOn?: string;
	proof?: string;
}

const FIELD_IDS: [keyof FieldErrors, string][] = [
	["amount", "transfer-amount"],
	["paidOn", "transfer-date"],
	["expenses", "transfer-expenses"],
	["proof", "transfer-proof-section"],
];

/** The amount or the selection is no longer possible. */
const isUnpayable = ({ code }: TransferError) =>
	code === INSUFFICIENT_BALANCE_CODE || code === SELECTION_UNAVAILABLE_CODE;

const total = (expenses: PayableExpense[]) =>
	expenses.reduce((sum, { remainingMinor }) => sum + remainingMinor, 0);

/** Records a transfer that already happened: first what it was, then a review of what it pays. */
export function TransferForm({
	bankTransferDetails,
	expenses,
	recipient,
	today,
	unapplied,
}: TransferFormProps) {
	const router = useRouter();
	const [amount, setAmount] = useState("");
	const [paidOn, setPaidOn] = useState("");
	const [choice, setChoice] = useState<ExpenseChoice>({ mode: "oldest", order: [] });
	const [file, setFile] = useState<File | null>(null);
	const [errors, setErrors] = useState<FieldErrors>({});
	const [error, setError] = useState("");
	const [unsupported, setUnsupported] = useState(false);
	const [review, setReview] = useState<TransferReview | null>(null);
	/** The review that was rejected because the debt changed, and why. */
	const [rejected, setRejected] = useState<{ lines: TransferLine[]; message: string } | null>(null);
	/** The transfer this form had already recorded with other data. */
	const [conflict, setConflict] = useState<{ message: string; transferId?: string } | null>(null);
	const [progress, setProgress] = useState<number | null>(null);
	const [pending, startTransition] = useTransition();
	const busy = useRef(false);
	// One key for the whole form, even after going back to correct something. If the first attempt was
	// recorded but its answer got lost, the next one finds it instead of recording another.
	const idempotencyKey = useRef<string | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const moveFocus = useRef<"heading" | keyof FieldErrors | null>(null);

	const amountMinor = parseClpAmount(amount) || null;
	const owed = new Map(expenses.map((expense) => [expense.expenseId, expense]));
	const chosen = choice.order.flatMap((id) => owed.get(id) ?? []);
	const selectedIds =
		choice.mode === "chosen" ? chosen.map(({ expenseId }) => expenseId) : undefined;
	const payable = total(choice.mode === "chosen" ? chosen : expenses);
	// Always something to offer, so choosing the first expense does not add a button above the list.
	const suggestedAmount = payable || total(expenses);

	useEffect(() => {
		const target = moveFocus.current;
		if (!target) return;
		moveFocus.current = null;
		if (target === "heading") {
			heading.current?.focus({ preventScroll: true });
			heading.current?.scrollIntoView({ block: "start" });
			return;
		}
		const id = FIELD_IDS.find(([field]) => field === target)![1];
		document.getElementById(id)?.focus();
	}, [errors, review]);

	function edit(change: () => void, field: keyof FieldErrors) {
		change();
		setError("");
		setErrors((current) => ({ ...current, [field]: undefined }));
	}

	function showErrors(next: FieldErrors) {
		moveFocus.current = FIELD_IDS.find(([field]) => next[field])?.[0] ?? null;
		setErrors(next);
	}

	function validate(): FieldErrors {
		const next: FieldErrors = {};
		if (!amount.trim()) next.amount = "Ingresa el monto que transferiste.";
		else if (amountMinor === null)
			next.amount =
				"Escribe un monto mayor que cero, en pesos y sin decimales. Por ejemplo, 25.000.";
		else if (choice.mode === "oldest" && amountMinor > payable)
			next.amount = `No puede superar lo que le debes: ${formatMoney(payable)}.`;
		if (!paidOn) next.paidOn = "Indica qué día hiciste la transferencia.";
		else if (paidOn > santiagoDate()) next.paidOn = "La fecha no puede ser futura.";
		if (choice.mode === "chosen") {
			if (!chosen.length) next.expenses = "Elige al menos un gasto.";
			else if (amountMinor !== null && amountMinor > payable)
				next.expenses = `Los gastos elegidos suman ${formatMoney(payable)}, menos de lo que transferiste. Elige más gastos.`;
		}
		const fileError = file && paymentProofFileError(file);
		if (fileError) next.proof = fileError;
		return next;
	}

	/** Runs one request at a time, even if two taps arrive before the button is disabled. */
	function run(action: () => Promise<void>) {
		if (busy.current) return;
		busy.current = true;
		setError("");
		startTransition(async () => {
			try {
				await action();
			} finally {
				busy.current = false;
			}
		});
	}

	function backToFields(failure: TransferError) {
		const field =
			failure.code === SELECTION_UNAVAILABLE_CODE || choice.mode === "chosen"
				? "expenses"
				: "amount";
		setReview(null);
		setRejected(null);
		showErrors({ [field]: failure.message });
		router.refresh();
	}

	function showFailure(failure: TransferError) {
		if (failure.code === UNSUPPORTED_PAYMENT_CURRENCY.code) setUnsupported(true);
		else if (isUnpayable(failure)) backToFields(failure);
		else setError(failure.message);
	}

	function submitFields(event: FormEvent) {
		event.preventDefault();
		const invalid = validate();
		showErrors(invalid);
		if (amountMinor === null || Object.values(invalid).some(Boolean)) return;
		run(async () => {
			const result = await previewTransfer({
				amountMinor,
				expenseIds: selectedIds,
				paidOn,
				paidToParticipantId: recipient.id,
			});
			if (result.ok) {
				moveFocus.current = "heading";
				setReview(result.val);
			} else showFailure(result.val);
		});
	}

	function record(reviewed: TransferReview) {
		run(async () => {
			idempotencyKey.current ??= crypto.randomUUID();
			const result = await recordTransfer(
				{
					amountMinor: reviewed.amountMinor,
					confirmationToken: reviewed.confirmationToken,
					expenseIds: selectedIds,
					idempotencyKey: idempotencyKey.current,
					paidOn,
					paidToParticipantId: recipient.id,
				},
				file,
				setProgress,
			);
			setProgress(null);
			if (result.ok) {
				const { payment, replayed } = result.val;
				router.replace(
					`/transfers/${encodeURIComponent(payment.id)}?aviso=${replayed ? "ya-registrada" : "registrada"}`,
				);
				router.refresh();
				return;
			}
			const failure = result.val;
			if (failure.review) {
				setRejected({ lines: reviewed.lines, message: failure.message });
				setReview(failure.review);
			} else if (failure.code === TRANSFER_CONFLICT_CODE) setConflict(failure);
			else showFailure(failure);
		});
	}

	function editAgain() {
		moveFocus.current = "heading";
		setReview(null);
		setRejected(null);
		setConflict(null);
		setError("");
	}

	function startOver() {
		idempotencyKey.current = null;
		setAmount("");
		setPaidOn("");
		setChoice({ mode: "oldest", order: [] });
		setFile(null);
		editAgain();
		router.refresh();
	}

	if (unsupported) return <UnsupportedCurrencyNotice />;
	if (review) {
		const paidIds = new Set(review.lines.map(({ expenseId }) => expenseId));
		return (
			<section aria-labelledby="transfer-step">
				<h2
					className="font-display scroll-mt-6 text-2xl font-semibold outline-none"
					id="transfer-step"
					ref={heading}
					tabIndex={-1}
				>
					Revisa antes de registrar
				</h2>
				{conflict ? (
					<Notice className="mt-5" role="alert">
						<p>{conflict.message}</p>
						<div className="mt-1 flex flex-wrap items-center gap-x-5">
							{conflict.transferId ? (
								<Link
									className="text-warning-strong inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
									href={`/transfers/${encodeURIComponent(conflict.transferId)}`}
								>
									Ver la transferencia registrada
								</Link>
							) : null}
							<button
								className="text-ink-muted hover:text-ink min-h-11 font-semibold underline underline-offset-4"
								onClick={startOver}
								type="button"
							>
								Registrar otra distinta
							</button>
						</div>
					</Notice>
				) : (
					<TransferReviewPanel
						error={error}
						file={file}
						// A changed review asks again for every confirmation.
						key={review.confirmationToken}
						onBack={editAgain}
						onConfirm={() => record(review)}
						paidOn={paidOn}
						pending={pending}
						progress={progress}
						rejected={rejected}
						review={review}
						unreached={
							choice.mode === "chosen"
								? chosen.filter(({ expenseId }) => !paidIds.has(expenseId))
								: []
						}
					/>
				)}
			</section>
		);
	}

	return (
		<form aria-labelledby="transfer-step" className="grid gap-7" noValidate onSubmit={submitFields}>
			<div>
				<h2
					className="font-display scroll-mt-6 text-2xl font-semibold [overflow-wrap:anywhere] outline-none"
					id="transfer-step"
					ref={heading}
					tabIndex={-1}
				>
					¿Cuánto le transferiste a {recipient.name}?
				</h2>
				<p className="text-ink-muted mt-1 text-sm leading-6 tabular-nums">
					Le debes {formatMoney(total(expenses))} en {expenseCountLabel(expenses.length)}.
				</p>
			</div>
			{unapplied ? <UnappliedMoneyNotice money={unapplied} recipientName={recipient.name} /> : null}
			<BankAccountCopyAction details={bankTransferDetails} disabled={pending} />
			<div className="grid gap-x-5 gap-y-6 sm:grid-cols-2">
				<div className="min-w-0">
					<Field
						autoComplete="off"
						className="text-lg font-semibold tabular-nums"
						disabled={pending}
						error={errors.amount}
						hint="En pesos, el monto exacto."
						id="transfer-amount"
						inputMode="numeric"
						label="Monto transferido"
						onChange={(event) => edit(() => setAmount(event.target.value), "amount")}
						placeholder="$0"
						value={amount}
					/>
					<Button
						className="mt-2 px-4"
						disabled={pending}
						onClick={() =>
							edit(
								() => setAmount(new Intl.NumberFormat("es-CL").format(suggestedAmount)),
								"amount",
							)
						}
						variant="secondary"
					>
						Usar {formatMoney(suggestedAmount)}
					</Button>
				</div>
				<div className="min-w-0">
					<Field
						disabled={pending}
						error={errors.paidOn}
						hint="El día en que la hiciste, no el de este registro."
						id="transfer-date"
						label="Fecha de la transferencia"
						max={today}
						onChange={(event) => edit(() => setPaidOn(event.target.value), "paidOn")}
						type="date"
						value={paidOn}
					/>
					<div className="mt-2 flex gap-2">
						{[
							{ days: 0, label: "Hoy" },
							{ days: -1, label: "Ayer" },
						].map(({ days, label }) => (
							<Button
								className="px-4"
								disabled={pending}
								key={label}
								onClick={() => edit(() => setPaidOn(addDays(santiagoDate(), days)), "paidOn")}
								variant="secondary"
							>
								{label}
							</Button>
						))}
					</div>
				</div>
			</div>
			<ExpensePicker
				amountMinor={amountMinor}
				choice={choice}
				disabled={pending}
				error={errors.expenses}
				expenses={expenses}
				onChange={(next) => edit(() => setChoice(next), "expenses")}
			/>
			<div className="outline-none" id="transfer-proof-section" tabIndex={-1}>
				<AttachmentInput
					accept={PAYMENT_PROOF_CONTENT_TYPES}
					disabled={pending}
					file={file}
					hint="JPG, PNG o WebP · máximo 10 MB. Solo tú y quien recibe la transferencia pueden verlo."
					id="transfer-proof"
					label="Comprobante (opcional)"
					onChange={(selected) => edit(() => setFile(selected), "proof")}
					onClear={() => edit(() => setFile(null), "proof")}
				/>
				{errors.proof ? (
					<p className="text-danger mt-2 text-sm" role="alert">
						{errors.proof}
					</p>
				) : null}
			</div>
			<div className="border-line grid gap-3 border-t pt-5">
				{error ? (
					<p className="text-danger text-sm" role="alert">
						{error}
					</p>
				) : null}
				<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
					<p className="text-ink-muted text-sm leading-5">
						Todavía no se registra nada. Primero verás qué paga.
					</p>
					<Button className="sm:shrink-0" disabled={pending} type="submit">
						{pending ? (
							<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
						) : null}
						Revisar transferencia
					</Button>
				</div>
			</div>
		</form>
	);
}
