"use client";

import { Landmark } from "lucide-react";
import { useRouter } from "next/navigation";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useEffectEvent,
	useId,
	useRef,
	useState,
} from "react";
import { LeavePrompt } from "@/components/departures/leave-prompt";
import { ErrorMessage } from "@/components/departures/parts";
import { type DialogGuard, useDialogGuard } from "@/components/departures/use-dialog-guard";
import { useRequest } from "@/components/departures/use-request";
import { Notice } from "@/components/transfers/notice";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { previewFormerTransfer, recordFormerTransfer } from "@/lib/api/departures";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { PAYMENT_PROOF_CONTENT_TYPES } from "@/lib/const/payment-proofs";
import { REDIRECT_REVIEW_REQUIRED } from "@/lib/const/redirect-review";
import { INSUFFICIENT_BALANCE_CODE } from "@/lib/const/transfers";
import type { ApiError } from "@/lib/types/api";
import type { FormerTransferReview } from "@/lib/types/departure";
import { paymentProofFileError } from "@/lib/util/attachment-file";
import { parseClpAmount } from "@/lib/util/clp-amount";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

export interface Recipient {
	id: string;
	name: string;
}

interface TransferFormProps {
	/** Money this recipient already has that pays nothing. Using it avoids paying twice. */
	availableMinor: number;
	maxDay: string;
	owedMinor: number;
	participantId: string;
	recipient: Recipient;
}

/** Exactly what was sent, even if the person changes the fields afterwards. */
interface Attempt {
	proof: File | null;
	transfer: Parameters<typeof recordFormerTransfer>[1];
}

interface Submission {
	/** The key already recorded other data. Only the person can decide to start another one. */
	conflict: boolean;
	/**
	 * One key for the whole form, even after correcting something. If an attempt was recorded but its
	 * answer got lost, the next one finds it instead of recording another.
	 */
	key: string | null;
	/** An attempt without an answer, so it may already be recorded. */
	unanswered: Attempt | null;
}

const NEW_SUBMISSION: Submission = { conflict: false, key: null, unanswered: null };

/** What a failed submission says about the transfer. Anything unexpected may have recorded it. */
function outcomeOf({ code, httpStatus }: ApiError): "changed" | "conflict" | "refused" | "unknown" {
	if (code === "REQUEST_CONFLICT") return "conflict";
	// The server looks for an earlier attempt first, so these mean that nothing was recorded.
	if (
		code === "DEPARTURE_CHANGED" ||
		code === REDIRECT_REVIEW_REQUIRED.code ||
		code === "TRANSFER_PROOF_NOT_SAVED" ||
		code === INSUFFICIENT_BALANCE_CODE ||
		code === UNSUPPORTED_PAYMENT_CURRENCY.code
	)
		return "changed";
	return httpStatus && httpStatus < 500 && httpStatus !== 408 ? "refused" : "unknown";
}

/** Records a transfer that already happened in the bank, after showing exactly what it pays. */
export function TransferForm(props: TransferFormProps) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	// Kept while the dialog is closed, so an unanswered attempt can still be repeated as it was.
	const [submission, setSubmission] = useState(NEW_SUBMISSION);
	const pageOutdated = useRef(false);
	const request = useRequest();
	const guard = useDialogGuard({
		onClose: () => {
			request.clear();
			setOpen(false);
			// Not before: once the debt is paid, refreshing removes this form and what it explains.
			if (pageOutdated.current) router.refresh();
			pageOutdated.current = false;
		},
		open,
		pending: request.pending,
	});
	return (
		<>
			<Button className="mt-1" onClick={() => setOpen(true)} variant="secondary">
				<Landmark aria-hidden size={16} />{" "}
				{submission.unanswered ? "Retomar registro sin confirmar" : "Registrar una transferencia"}
			</Button>
			<Dialog
				description="Haz primero la transferencia en tu banco. Depto solo la registra: no mueve dinero."
				onClose={guard.dismiss}
				open={open}
				title={`Transferencia a ${props.recipient.name}`}
			>
				<div {...guard.contentProps}>
					{open ? (
						<TransferSteps
							{...props}
							guard={guard}
							onPageOutdated={() => {
								pageOutdated.current = true;
							}}
							onSubmission={setSubmission}
							request={request}
							submission={submission}
						/>
					) : null}
				</div>
			</Dialog>
		</>
	);
}

type Problems = Partial<Record<"amount" | "paidOn" | "proof", string>>;

const STEP_ID = "transfer-step";

function TransferSteps({
	availableMinor,
	guard,
	maxDay,
	onPageOutdated,
	onSubmission,
	owedMinor,
	participantId,
	recipient,
	request: { clear, error, pending, run },
	submission: { conflict, key, unanswered },
}: TransferFormProps & {
	guard: DialogGuard;
	onPageOutdated: () => void;
	onSubmission: (submission: Submission) => void;
	request: ReturnType<typeof useRequest>;
	submission: Submission;
}) {
	const router = useRouter();
	const [amount, setAmount] = useState(
		(unanswered?.transfer.amountMinor ?? owedMinor).toLocaleString("es-CL"),
	);
	const [paidOn, setPaidOn] = useState(unanswered?.transfer.paidOn ?? "");
	const [proof, setProof] = useState(unanswered?.proof ?? null);
	const [readingProof, setReadingProof] = useState(false);
	const [problems, setProblems] = useState<Problems>({});
	const [review, setReview] = useState<{ key: string; preview: FormerTransferReview } | null>(null);
	/** Nothing was recorded, and the page has to catch up before trying again. */
	const [refusal, setRefusal] = useState<{ message: string; title: string } | null>(null);
	/** Correcting the data instead of repeating the unanswered attempt. */
	const [correcting, setCorrecting] = useState(false);

	const step = conflict
		? "conflict"
		: refusal
			? "refusal"
			: review
				? "review"
				: unanswered && !correcting
					? "unanswered"
					: "fields";

	// The button that leads to another step disappears with it. Fields take focus once enabled again.
	const shownStep = useRef(step);
	useEffect(() => {
		if (pending || shownStep.current === step) return;
		shownStep.current = step;
		const invalid = problems.amount
			? "transfer-amount"
			: problems.paidOn
				? "transfer-day"
				: problems.proof
					? "transfer-proof-section"
					: null;
		document.getElementById((step === "fields" && invalid) || STEP_ID)?.focus();
	}, [pending, problems, step]);

	// These steps keep the attempt, so closing them loses nothing and needs no question.
	const closesFreely = step === "conflict" || step === "unanswered";
	const { confirming } = guard;
	const closeFreely = useEffectEvent(guard.discard);
	useEffect(() => {
		if (confirming && closesFreely) closeFreely();
	}, [closesFreely, confirming]);

	function edit(field: keyof Problems, change: () => void) {
		change();
		setProblems((current) => ({ ...current, [field]: undefined }));
		clear();
	}

	function refuse(title: string, { message }: ApiError) {
		setReview(null);
		setRefusal({ message, title });
		onPageOutdated();
	}

	/** Points at the fields that the server did not accept. */
	function correct({ code, errors, httpStatus, message }: ApiError) {
		const proofProblem =
			errors?.proof?.[0] ?? (code === "INVALID_PROOF" || httpStatus === 413 ? message : undefined);
		setProblems({
			amount: errors?.amountMinor?.[0],
			paidOn: errors?.paidOn?.[0],
			proof: proofProblem && `${proofProblem} Elige otro archivo o sigue sin comprobante.`,
		});
		setReview(null);
		setCorrecting(true);
	}

	function check(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (readingProof) return;
		const amountMinor = parseClpAmount(amount);
		const found: Problems = {
			amount: !amountMinor
				? "Ingresa el monto en pesos, sin decimales."
				: amountMinor > owedMinor
					? `No puede superar los ${formatMoney(owedMinor)} que debes.`
					: undefined,
			paidOn: !paidOn
				? "Indica el día en que transferiste."
				: paidOn > maxDay
					? "La fecha no puede ser futura."
					: undefined,
			proof: (proof && paymentProofFileError(proof)) ?? undefined,
		};
		setProblems(found);
		if (!amountMinor || found.amount || found.paidOn || found.proof) return;
		run(
			async () => {
				const result = await previewFormerTransfer(participantId, {
					amountMinor,
					paidOn,
					paidToParticipantId: recipient.id,
				});
				if (result.err) {
					if (outcomeOf(result.val) === "changed")
						refuse("No se puede registrar con estos datos", result.val);
					else if (result.val.httpStatus === 400) correct(result.val);
				}
				return result;
			},
			(preview) => setReview({ key: key ?? crypto.randomUUID(), preview }),
			false,
		);
	}

	function record(attempt: Attempt) {
		run(
			async () => {
				const result = await recordFormerTransfer(participantId, attempt.transfer, attempt.proof);
				if (result.err) settle(attempt, result.val);
				return result;
			},
			() => {
				onSubmission(NEW_SUBMISSION);
				onPageOutdated();
				guard.discard();
			},
			false,
		);
	}

	function settle(attempt: Attempt, failure: ApiError) {
		const sent = { conflict: false, key: attempt.transfer.idempotencyKey, unanswered: null };
		switch (outcomeOf(failure)) {
			case "unknown":
				onSubmission({ ...sent, unanswered: attempt });
				setReview(null);
				setCorrecting(false);
				onPageOutdated();
				break;
			case "conflict":
				onSubmission({ ...sent, conflict: true });
				setReview(null);
				onPageOutdated();
				break;
			case "changed":
				onSubmission(sent);
				refuse("No registramos esta transferencia", failure);
				break;
			case "refused":
				// Refused before looking for an earlier attempt, which may still be recorded.
				onSubmission({ ...sent, unanswered });
				if (failure.httpStatus === 400 || failure.httpStatus === 413) correct(failure);
		}
	}

	if (step === "conflict") {
		return (
			<div className="grid gap-5 text-sm">
				<StepTitle>Ya registraste una transferencia desde aquí</StepTitle>
				<Notice role="alert">
					<p>
						Tu intento anterior a {recipient.name} sí quedó registrado, con otros datos. No
						registramos otra transferencia.
					</p>
					<p className="mt-2">
						Cierra esta ventana y revisa el monto y la fecha en Transferencias, más abajo en esta
						página.
					</p>
				</Notice>
				<Actions>
					<Button
						onClick={() => {
							onSubmission(NEW_SUBMISSION);
							setAmount("");
							setPaidOn("");
							setProof(null);
							setProblems({});
							setCorrecting(false);
							clear();
							router.refresh();
						}}
						variant="secondary"
					>
						Registrar otra distinta
					</Button>
					<Button onClick={guard.discard}>Cerrar y revisar</Button>
				</Actions>
			</div>
		);
	}

	if (refusal) {
		return (
			<div className="grid gap-5 text-sm">
				<StepTitle>{refusal.title}</StepTitle>
				<Notice role="alert">{refusal.message}</Notice>
				<Actions guard={guard}>
					<Button
						onClick={() => {
							setRefusal(null);
							setCorrecting(true);
							clear();
							router.refresh();
						}}
					>
						Ver los datos actuales
					</Button>
				</Actions>
			</div>
		);
	}

	if (review) {
		const { preview } = review;
		return (
			<TransferReview
				error={error}
				guard={guard}
				onBack={() => {
					clear();
					setReview(null);
					setCorrecting(true);
				}}
				onConfirm={() =>
					record({
						proof,
						transfer: {
							amountMinor: preview.amountMinor,
							confirmationToken: preview.confirmationToken,
							idempotencyKey: review.key,
							paidOn,
							paidToParticipantId: recipient.id,
						},
					})
				}
				paidOn={paidOn}
				pending={pending}
				preview={preview}
				proof={proof}
				recipient={recipient}
			/>
		);
	}

	if (unanswered && !correcting) {
		const { proof: sentProof, transfer } = unanswered;
		return (
			<div className="grid gap-5 text-sm">
				<StepTitle>No sabemos si quedó registrada</StepTitle>
				<Notice>
					<p>
						Intentaste registrar {formatMoney(transfer.amountMinor)} a {recipient.name} con fecha{" "}
						{formatExpenseDate(transfer.paidOn)}
						{sentProof ? ` y el comprobante ${sentProof.name}` : ", sin comprobante"}, pero no
						recibimos la confirmación.
					</p>
					<p className="mt-2">
						Al reintentar usamos esos mismos datos. Si ya se había registrado, no se duplica.
					</p>
				</Notice>
				<p className="text-ink-muted">
					Puedes cerrar esta ventana y retomarlo después, mientras no salgas de esta página ni la
					recargues.
				</p>
				{error ? <ErrorMessage>{error.message}</ErrorMessage> : null}
				<Actions>
					<Button
						disabled={pending}
						onClick={() => {
							clear();
							setCorrecting(true);
						}}
						variant="secondary"
					>
						Corregir los datos
					</Button>
					<Button disabled={pending} onClick={() => record(unanswered)}>
						{pending ? "Reintentando…" : "Reintentar registro"}
					</Button>
				</Actions>
			</div>
		);
	}

	return (
		<form className="relative grid gap-5 text-sm" noValidate onSubmit={check}>
			<StepTitle className="sr-only">Datos de la transferencia</StepTitle>
			{unanswered ? (
				<Notice>
					Tu intento por {formatMoney(unanswered.transfer.amountMinor)} del{" "}
					{formatExpenseDate(unanswered.transfer.paidOn)} sigue sin confirmar. Si ya quedó
					registrado, te lo diremos y no registraremos otra transferencia con los datos nuevos.
				</Notice>
			) : null}
			{availableMinor > 0 ? (
				<p className="text-pending-strong font-semibold">
					{recipient.name} ya tiene {formatMoney(availableMinor)} tuyos que no están pagando nada.
					Antes de transferir otra vez, úsalos desde Transferencias, más abajo en esta página.
				</p>
			) : null}
			<Field
				autoComplete="off"
				disabled={pending}
				error={problems.amount}
				hint={`Debes ${formatMoney(owedMinor)}. Paga primero lo más antiguo.`}
				id="transfer-amount"
				inputMode="numeric"
				label="Monto que transferiste"
				onChange={(event) => edit("amount", () => setAmount(event.target.value))}
				value={amount}
			/>
			<Field
				disabled={pending}
				error={problems.paidOn}
				hint="El día que aparece en tu banco, no el de este registro."
				id="transfer-day"
				label="¿Qué día?"
				max={maxDay}
				onChange={(event) => edit("paidOn", () => setPaidOn(event.target.value))}
				type="date"
				value={paidOn}
			/>
			<div className="min-w-0 outline-none" id="transfer-proof-section" tabIndex={-1}>
				<AttachmentInput
					accept={PAYMENT_PROOF_CONTENT_TYPES}
					disabled={pending}
					file={proof}
					hint={`JPG, PNG o WebP de hasta 10 MB. Solo tú y ${recipient.name} pueden verlo.`}
					label="Comprobante (opcional)"
					onChange={(file) => edit("proof", () => setProof(file))}
					onClear={() => edit("proof", () => setProof(null))}
					onReadingChange={setReadingProof}
				/>
				{problems.proof ? (
					<p className="text-danger mt-2" role="alert">
						{problems.proof}
					</p>
				) : null}
			</div>
			{error && !Object.values(problems).some(Boolean) ? (
				<ErrorMessage>{error.message}</ErrorMessage>
			) : null}
			<Actions guard={guard}>
				{unanswered ? (
					<Button
						disabled={pending}
						onClick={() => {
							clear();
							setCorrecting(false);
						}}
						variant="secondary"
					>
						Volver al intento
					</Button>
				) : (
					<Button disabled={pending} onClick={guard.dismiss} variant="secondary">
						Cancelar
					</Button>
				)}
				<Button disabled={pending || readingProof} type="submit">
					{pending ? "Revisando…" : "Revisar"}
				</Button>
			</Actions>
		</form>
	);
}

/** What the transfer pays, and everything that could make recording it a mistake. */
function TransferReview({
	error,
	guard,
	onBack,
	onConfirm,
	paidOn,
	pending,
	preview: { amountMinor, lines, similarCount, unappliedMinor },
	proof,
	recipient,
}: {
	error: ApiError | null;
	guard: DialogGuard;
	onBack: () => void;
	onConfirm: () => void;
	paidOn: string;
	pending: boolean;
	preview: FormerTransferReview;
	proof: File | null;
	recipient: Recipient;
}) {
	const [confirmed, setConfirmed] = useState(false);
	const warningsId = useId();
	const possibleDuplicate = similarCount > 0 || unappliedMinor > 0;
	// A debt cannot go down before its expense exists, whatever the day of the transfer.
	const laterMinor = lines
		.filter(({ expenseDate }) => expenseDate > paidOn)
		.reduce((sum, line) => sum + line.amountMinor, 0);
	return (
		<form
			className="grid gap-5 text-sm"
			onSubmit={(event) => {
				event.preventDefault();
				if (confirmed && !pending) onConfirm();
			}}
		>
			<div className="outline-none" id={STEP_ID} tabIndex={-1}>
				<p className="text-ink-muted [overflow-wrap:anywhere]">
					El {formatExpenseDate(paidOn)} transferiste a {recipient.name}
				</p>
				<p className="font-display text-4xl font-semibold">{formatMoney(amountMinor)}</p>
			</div>
			{possibleDuplicate ? (
				<div className="grid gap-3" id={warningsId}>
					{similarCount > 0 ? (
						<Notice>
							<p>
								{similarCount === 1
									? `Ya hay una transferencia a ${recipient.name} por el mismo monto que podría ser esta.`
									: `Ya hay ${similarCount} transferencias a ${recipient.name} por el mismo monto. Una podría ser esta.`}
							</p>
							<p className="mt-2">
								Compara la cartola de tu banco con Transferencias, más abajo en esta página. Ahí
								puede faltar alguna de antes de que salieras.
							</p>
						</Notice>
					) : null}
					{unappliedMinor > 0 ? (
						<Notice>
							{recipient.name} ya tiene {formatMoney(unappliedMinor)} tuyos que no están pagando
							nada. Si es el mismo dinero, no lo registres otra vez: úsalo desde Transferencias, más
							abajo en esta página.
						</Notice>
					) : null}
				</div>
			) : null}
			<div>
				<h3 className="font-semibold">Qué paga</h3>
				<ul className="divide-line mt-1 divide-y">
					{lines.map((line) => (
						<li className="flex justify-between gap-4 py-2" key={line.shareId}>
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{line.name}
								<span className="text-ink-muted block">
									{line.remainingMinor
										? `Quedan ${formatMoney(line.remainingMinor)}`
										: "Queda pagado"}
								</span>
							</span>
							<strong className="shrink-0 whitespace-nowrap">
								{formatMoney(line.amountMinor)}
							</strong>
						</li>
					))}
				</ul>
				{laterMinor ? (
					<p className="text-pending-strong mt-2">
						{formatMoney(laterMinor)} pagan gastos posteriores al {formatExpenseDate(paidOn)}.
						Revisa que la fecha de la transferencia esté bien.
					</p>
				) : null}
				{proof ? (
					<p className="text-ink-muted mt-2 [overflow-wrap:anywhere]">
						Con el comprobante {proof.name}
					</p>
				) : null}
			</div>
			<label className="border-line-strong has-checked:border-accent has-checked:bg-accent/8 flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2">
				<input
					aria-describedby={possibleDuplicate ? warningsId : undefined}
					checked={confirmed}
					className="accent-accent size-5 shrink-0"
					disabled={pending}
					onChange={({ target }) => setConfirmed(target.checked)}
					type="checkbox"
				/>
				{possibleDuplicate
					? "Ya hice esta transferencia en mi banco y es distinta de las que ya están registradas."
					: "Ya hice esta transferencia en mi banco."}
			</label>
			{error ? <ErrorMessage>No registramos este envío. {error.message}</ErrorMessage> : null}
			<Actions guard={guard}>
				<Button disabled={pending} onClick={onBack} variant="secondary">
					Volver a editar
				</Button>
				<Button disabled={pending || !confirmed} type="submit">
					{pending ? "Registrando…" : "Registrar transferencia"}
				</Button>
			</Actions>
		</form>
	);
}

/** Takes focus when a step replaces another one. */
function StepTitle({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<h3 className={className ?? "text-base font-semibold outline-none"} id={STEP_ID} tabIndex={-1}>
			{children}
		</h3>
	);
}

/** The buttons of a step. Leaving one with something to lose asks in their place. */
function Actions({ children, guard }: { children: ReactNode; guard?: DialogGuard }) {
	return guard?.confirming ? (
		<LeavePrompt guard={guard} />
	) : (
		<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">{children}</div>
	);
}
