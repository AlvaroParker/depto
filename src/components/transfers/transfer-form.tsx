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
import {
	forgetTransferDraft,
	keepTransferDraft,
	readTransferDraft,
	type TransferDraft,
} from "@/components/transfers/transfer-draft";
import { TransferReviewPanel } from "@/components/transfers/transfer-review-panel";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { Field } from "@/components/ui/field";
import { previewTransfer, recordTransfer } from "@/lib/api/transfers";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { PAYMENT_PROOF_CONTENT_TYPES } from "@/lib/const/payment-proofs";
import {
	INSUFFICIENT_BALANCE_CODE,
	MAX_SELECTED_EXPENSES,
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

const EMPTY_DRAFT: TransferDraft = {
	amount: "",
	choice: { mode: "oldest", order: [] },
	file: null,
	idempotencyKey: null,
	paidOn: "",
	unanswered: false,
};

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
	const gesture = useConfirmationGesture();
	const [draft] = useState(() => readTransferDraft(recipient.id));
	/** What the form opened with, until the person discards it. */
	const [recovered, setRecovered] = useState(draft);
	const initial = draft ?? EMPTY_DRAFT;
	const [amount, setAmount] = useState(initial.amount);
	const [paidOn, setPaidOn] = useState(initial.paidOn);
	const [choice, setChoice] = useState<ExpenseChoice>(initial.choice);
	const [file, setFile] = useState<File | null>(initial.file);
	const [readingProof, setReadingProof] = useState(false);
	/** The fields whose problem is on screen. The problem itself is always the current one. */
	const [checked, setChecked] = useState<(keyof FieldErrors)[]>([]);
	/** Why the server refused the amount or the selection. */
	const [refusal, setRefusal] = useState<{ field: keyof FieldErrors; message: string } | null>(
		null,
	);
	const [error, setError] = useState("");
	const [unsupported, setUnsupported] = useState(false);
	const [review, setReview] = useState<TransferReview | null>(null);
	/** The review that was rejected because the debt changed, and why. */
	const [rejected, setRejected] = useState<{ lines: TransferLine[]; message: string } | null>(null);
	/** The transfer this form had already recorded with other data. */
	const [conflict, setConflict] = useState<{ message: string; transferId?: string } | null>(null);
	const [progress, setProgress] = useState<number | null>(null);
	const [requesting, startTransition] = useTransition();
	const [refreshing, startRefresh] = useTransition();
	const pending = requesting || refreshing;
	const busy = useRef(false);
	const mounted = useRef(true);
	// One key for the whole form, even after going back to correct something. If the first attempt was
	// recorded but its answer got lost, the next one finds it instead of recording another.
	const idempotencyKey = useRef(initial.idempotencyKey);
	const unanswered = useRef(initial.unanswered);
	const heading = useRef<HTMLHeadingElement>(null);
	const moveFocus = useRef<"heading" | "problem" | null>(null);

	const amountMinor = parseClpAmount(amount) || null;
	const owed = new Map(expenses.map((expense) => [expense.expenseId, expense]));
	const chosen = choice.order.flatMap((id) => owed.get(id) ?? []);
	const selectedIds =
		choice.mode === "chosen" ? chosen.map(({ expenseId }) => expenseId) : undefined;
	const totalOwed = total(expenses);
	const payable = choice.mode === "chosen" ? total(chosen) : totalOwed;
	const exceedsDebt = amountMinor !== null && amountMinor > totalOwed;
	// Always something to offer, so choosing the first expense does not add a button above the list.
	const suggestedAmount = payable || totalOwed;

	function validate(): FieldErrors {
		const next: FieldErrors = {};
		if (!amount.trim()) next.amount = "Ingresa el monto que transferiste.";
		else if (amountMinor === null)
			next.amount =
				"Escribe un monto mayor que cero, en pesos y sin decimales. Por ejemplo, 25.000.";
		// No selection can cover it, so this comes before asking for more expenses. The amount is what
		// the bank says: never suggest writing a smaller one just to get through.
		else if (exceedsDebt)
			next.amount = `Le debes ${formatMoney(totalOwed)} y este monto lo supera en ${formatMoney(amountMinor - totalOwed)}. Revisa en tu banco cuánto transferiste. Si es correcto, puede faltar un gasto por registrar.`;
		if (!paidOn) next.paidOn = "Indica qué día hiciste la transferencia.";
		else if (paidOn > santiagoDate()) next.paidOn = "La fecha no puede ser futura.";
		if (choice.mode === "chosen") {
			if (!chosen.length) next.expenses = "Elige al menos un gasto.";
			else if (amountMinor !== null && !exceedsDebt && amountMinor > payable)
				next.expenses = `Los gastos elegidos suman ${formatMoney(payable)} y faltan ${formatMoney(amountMinor - payable)} por asignar. ${
					chosen.length < MAX_SELECTED_EXPENSES
						? "Elige otro gasto o revisa el monto."
						: "Ya elegiste el máximo: usa «Los más antiguos primero» o revisa el monto."
				}`;
		}
		const fileError = file && paymentProofFileError(file);
		if (fileError) next.proof = fileError;
		return next;
	}

	// The amount and the selection depend on each other, so a message is worked out again on every
	// change instead of being stored.
	const problems = validate();
	const errors: FieldErrors = {};
	for (const field of checked) errors[field] = problems[field];
	if (refusal && !problems.amount && !problems.expenses) errors[refusal.field] = refusal.message;

	useEffect(() => {
		mounted.current = true;
		// Going back can show an older copy of the page than the debt these entries are for.
		if (draft) router.refresh();
		return () => {
			mounted.current = false;
		};
	}, [draft, router]);

	useEffect(() => {
		keepTransferDraft(recipient.id, {
			amount,
			choice,
			file,
			idempotencyKey: idempotencyKey.current,
			paidOn,
			unanswered: unanswered.current,
		});
	}, [amount, choice, file, paidOn, recipient.id]);

	// After every render: a disabled field cannot take the focus until the request is over.
	useEffect(() => {
		const target = moveFocus.current;
		if (!target || (target === "problem" && pending)) return;
		moveFocus.current = null;
		if (target === "heading") {
			heading.current?.focus({ preventScroll: true });
			heading.current?.scrollIntoView({ block: "start" });
			return;
		}
		const invalid = FIELD_IDS.find(([field]) => errors[field]);
		if (!invalid) return;
		document.getElementById(invalid[1])?.focus();
		// The list can be taller than the screen, and its message comes last.
		if (invalid[0] === "expenses")
			document.getElementById(`${invalid[1]}-error`)?.scrollIntoView({ block: "nearest" });
	});

	/** Hides the message of the field being changed, unless it is about how two of them combine. */
	function edit(change: () => void, field: keyof FieldErrors) {
		change();
		setError("");
		if (field === "amount" || field === "expenses") setRefusal(null);
		if (field !== "expenses") setChecked((current) => current.filter((shown) => shown !== field));
	}

	function choose(next: ExpenseChoice) {
		edit(() => setChoice(next), "expenses");
		if (next.mode !== choice.mode)
			setChecked((current) => current.filter((shown) => shown !== "expenses"));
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

	/** Loads the current debt before pointing at a field, so its message names amounts that exist. */
	function backToFields(failure: TransferError) {
		const field =
			failure.code === SELECTION_UNAVAILABLE_CODE || choice.mode === "chosen"
				? "expenses"
				: "amount";
		moveFocus.current = "problem";
		setReview(null);
		setRejected(null);
		setChecked(["amount", "expenses"]);
		setRefusal({ field, message: failure.message });
		startRefresh(() => router.refresh());
	}

	function showFailure(failure: TransferError) {
		if (failure.code === UNSUPPORTED_PAYMENT_CURRENCY.code) setUnsupported(true);
		else if (isUnpayable(failure)) backToFields(failure);
		else setError(failure.message);
	}

	function submitFields(event: FormEvent) {
		event.preventDefault();
		if (readingProof) return;
		const invalid = FIELD_IDS.flatMap(([field]) => (problems[field] ? field : []));
		setRefusal(null);
		setChecked(invalid);
		if (amountMinor === null || invalid.length) {
			moveFocus.current = "problem";
			return;
		}
		run(async () => {
			const result = await previewTransfer({
				amountMinor,
				expenseIds: selectedIds,
				paidOn,
				paidToParticipantId: recipient.id,
			});
			if (result.ok) {
				moveFocus.current = "heading";
				setRecovered(undefined);
				setReview(result.val);
			} else showFailure(result.val);
		});
	}

	/** Leaving while the request runs must not lose the key that keeps it from being repeated. */
	function keepAttempt(noAnswerYet: boolean) {
		unanswered.current = noAnswerYet;
		const attempt = {
			amount,
			choice,
			file,
			idempotencyKey: idempotencyKey.current,
			paidOn,
			unanswered: noAnswerYet,
		};
		keepTransferDraft(recipient.id, attempt);
		return attempt;
	}

	function record(reviewed: TransferReview) {
		run(async () => {
			idempotencyKey.current ??= crypto.randomUUID();
			const attempt = keepAttempt(true);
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
			// Back can reopen this recipient with the same payment key. Only the form
			// that still owns the saved fields may replace or clear them.
			if (readTransferDraft(recipient.id) !== attempt) return;
			if (result.ok) {
				const { payment, replayed } = result.val;
				forgetTransferDraft(recipient.id);
				// Whoever went back while it was being saved is already somewhere else.
				if (mounted.current)
					router.replace(
						`/transfers/${encodeURIComponent(payment.id)}?aviso=${replayed ? "ya-registrada" : "registrada"}`,
					);
				router.refresh();
				return;
			}
			const failure = result.val;
			gesture.reset();
			// The server looks for an earlier attempt first, so these mean that nothing was recorded.
			if (failure.review || isUnpayable(failure)) keepAttempt(false);
			if (!mounted.current) return;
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
		unanswered.current = false;
		forgetTransferDraft(recipient.id);
		setRecovered(undefined);
		setAmount("");
		setPaidOn("");
		setChoice(EMPTY_DRAFT.choice);
		setFile(null);
		setChecked([]);
		setRefusal(null);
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
						onConfirm={(event) => {
							if (gesture.accept(event)) record(review);
						}}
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
					Le debes {formatMoney(totalOwed)} en {expenseCountLabel(expenses.length)}.
				</p>
			</div>
			{recovered ? (
				<div className="border-accent/20 bg-accent/5 flex min-w-0 flex-col gap-3 rounded-2xl border p-4 text-sm leading-5 sm:flex-row sm:items-center sm:justify-between">
					<p role="status">
						{recovered.unanswered
							? "Recuperamos lo que escribiste. No supimos si tu último intento quedó registrado: repítelo con los mismos datos y no se registrará dos veces."
							: "Recuperamos lo que habías escrito. Todavía no está registrado."}
					</p>
					<Button
						className="shrink-0"
						disabled={pending || readingProof}
						onClick={startOver}
						variant="secondary"
					>
						Empezar de nuevo
					</Button>
				</div>
			) : null}
			{unapplied ? <UnappliedMoneyNotice money={unapplied} /> : null}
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
						// Not a way out of an amount that is too big: that one has to be checked first.
						disabled={pending || exceedsDebt}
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
				onChange={choose}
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
					onReadingChange={setReadingProof}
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
					<Button
						className="sm:shrink-0"
						disabled={pending || readingProof}
						onClick={gesture.remember}
						type="submit"
					>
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
