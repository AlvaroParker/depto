"use client";

import {
	CheckCircle2,
	Clock3,
	ImagePlus,
	LoaderCircle,
	LockKeyhole,
	PencilLine,
	Paperclip,
} from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useState, useTransition } from "react";
import {
	PaymentProofViewer,
	PreviousPaymentProofs,
} from "@/components/expenses/payment-proof-viewer";
import { BankAccountCopyAction } from "@/components/payments/bank-account-copy-action";
import { UnappliedMoneyNotice } from "@/components/transfers/notice";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { DEFAULT_CURRENCY } from "@/lib/const/currencies";
import {
	MAX_PAYMENT_PROOF_SIZE_BYTES,
	PAYMENT_CHANGED,
	PAYMENT_PROOF_CONTENT_TYPES,
	SHARED_PAYMENT_PROOF_HINT,
	PAYMENT_PROOF_UNCONFIRMED,
	PAYMENT_REVIEW_HEADER,
	paymentReview,
	SHARE_CHANGED_CODE,
	SHARE_CHANGED_MESSAGE,
	SHARE_NOT_FOUND_CODE,
} from "@/lib/const/payment-proofs";
import { apiRequest } from "@/lib/api/client";
import { uploadPaymentProof } from "@/lib/api/payment-proofs";
import type { BankTransferDetails } from "@/lib/types/bank-account";
import type { ExpenseShare, ExpenseSplitMode, OpenShareAmountResponse } from "@/lib/types/expense";
import { CLP_INPUT_ERROR, parseClpAmount } from "@/lib/util/clp-input";
import type { PreviousPaymentProof } from "@/lib/types/payment-proof";
import type { UnappliedMoney } from "@/lib/types/transfer";
import { formatDateTime, formatMoney } from "@/lib/util/format";

interface ReimbursementListProps {
	amountMinor: number;
	currency: string;
	currentUser: { participantId: string };
	expenseId: string;
	initialShares: ExpenseShare[];
	/** The amounts come from the products each person shares. */
	itemized?: boolean;
	participantNames?: Record<string, string>;
	payeeBankTransferDetails: BankTransferDetails | null;
	payeeName: string;
	previousProofs: PreviousPaymentProof[];
	splitMode: ExpenseSplitMode;
	transferProofs?: { shareId: string; transferId: string; id: number; filename: string }[];
	/** Money the current user already sent to the payer that pays nothing. */
	unapplied?: UnappliedMoney | null;
}

/** What the share still owes: zero once it is paid. */
function remainingMinor(share: ExpenseShare): number {
	return share.remainingMinor ?? (share.status === "pending" ? share.shareAmountMinor : 0);
}

export function ReimbursementList({
	amountMinor,
	currency,
	currentUser,
	expenseId,
	initialShares,
	itemized = false,
	participantNames,
	payeeBankTransferDetails,
	payeeName,
	previousProofs,
	splitMode,
	transferProofs = [],
	unapplied = null,
}: ReimbursementListProps) {
	const router = useRouter();
	const gesture = useConfirmationGesture();
	// Keep a successful local change until the next server snapshot arrives.
	// A receipt upload refreshes this page too. Leave the active dialog and its file mounted.
	const [local, setLocal] = useState<{ source: ExpenseShare[]; shares: ExpenseShare[] } | null>(
		null,
	);
	const current = local?.source === initialShares ? local.shares : initialShares;
	const shares = current.map((share) => {
		const name = participantNames?.[share.participant.id];
		// A receipt refresh can change unused money without changing this expense. Keep
		// what the debtor saw in the same snapshot used to compare and submit the review.
		const effect = share.paymentEffect;
		return {
			...share,
			participant: name ? { ...share.participant, name } : share.participant,
			paymentEffect:
				effect?.kind === "record" && share.participant.id === currentUser.participantId
					? { ...effect, unappliedMinor: unapplied?.amountMinor ?? 0 }
					: effect,
		};
	});
	const [dialog, setDialog] = useState<{
		action: "payment" | "revert" | "amount";
		share: ExpenseShare;
		rejectedAt?: ExpenseShare[];
	} | null>(null);
	const [amountValue, setAmountValue] = useState("");
	const openShareAmount = parseClpAmount(amountValue);
	const [file, setFile] = useState<File | null>(null);
	const [readingProof, setReadingProof] = useState(false);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();

	const selected = shares.find((share) => share.id === dialog?.share.id);
	const canPay = currency === DEFAULT_CURRENCY;
	const paymentShare = dialog?.action === "payment" ? dialog.share : null;
	const revertShare = dialog?.action === "revert" ? selected : null;
	const amountShare = dialog?.action === "amount" ? selected : null;
	const proofChanged =
		selected && selected.paymentProof?.uploadedAt !== dialog?.share.paymentProof?.uploadedAt;
	// Only a rejected payment can start a fresh review in place. A correction may have
	// replaced the share. Never carry its proof or switch either party to the payment.
	if (dialog?.rejectedAt && dialog.rejectedAt !== initialShares) {
		const next = shares.find(
			(share) =>
				canPay &&
				share.participant.id === dialog.share.participant.id &&
				share.paidToParticipantId === dialog.share.paidToParticipantId &&
				share.status === "pending" &&
				remainingMinor(share) > 0 &&
				!share.paymentProof,
		);
		setDialog(next ? { action: "payment", share: next } : null);
		if (!next) setError("El gasto cambió. No registramos ningún pago. Revisa la división.");
	} else if (
		dialog &&
		(!canPay ||
			!selected ||
			paymentReview(selected) !== paymentReview(dialog.share) ||
			(dialog.action === "amount" && splitMode !== "open"))
	) {
		setDialog(null);
		setFile(null);
		if (!canPay) setError("");
		else if (proofChanged) setError("Cambió el comprobante de pago. Revísalo antes de continuar.");
		else if (
			selected &&
			(selected.paidAt !== dialog.share.paidAt ||
				selected.paymentEffect?.kind !== dialog.share.paymentEffect?.kind ||
				selected.paymentEffect?.revision !== dialog.share.paymentEffect?.revision)
		)
			setError("Cambió el pago. Revisa su estado antes de continuar.");
		else if (
			selected &&
			selected.paymentEffect?.unappliedMinor !== dialog.share.paymentEffect?.unappliedMinor
		)
			setError("Cambiaron los pagos anteriores. Revísalos antes de registrar otro pago.");
		else setError("Cambió la división. Revisa los montos antes de continuar.");
	}

	function finishUpdate(updated: ExpenseShare | ExpenseShare[]) {
		// After awaiting the request, close the dialog in the refresh transition.
		// Its opener must be enabled again when focus is restored.
		startTransition(() => {
			setError("");
			setLocal({
				source: initialShares,
				shares: Array.isArray(updated)
					? updated
					: current.map((share) => (share.id === updated.id ? updated : share)),
			});
			setDialog(null);
			setFile(null);
			router.refresh();
		});
	}

	function openPaymentDialog(share: ExpenseShare) {
		setError("");
		setFile(null);
		setProgress(null);
		setDialog({ action: "payment", share });
	}

	function openAmountDialog(share: ExpenseShare) {
		setError("");
		setAmountValue(String(share.shareAmountMinor));
		setDialog({ action: "amount", share });
	}

	function submitAmount() {
		if (!amountShare) return;
		if (openShareAmount === null) {
			document.getElementById("open-share-amount")?.focus();
			return;
		}
		setError("");
		startTransition(async () => {
			const result = await apiRequest<OpenShareAmountResponse>(
				`/api/expense-shares/${amountShare.id}/amount`,
				{
					body: JSON.stringify({ shareAmountMinor: openShareAmount }),
					method: "PATCH",
				},
			);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			finishUpdate(result.val.shares);
		});
	}

	function validateFile(candidate: File): string | null {
		if (!PAYMENT_PROOF_CONTENT_TYPES.includes(candidate.type as never)) {
			return "Usa un archivo JPG, PNG o WebP.";
		}
		if (candidate.size > MAX_PAYMENT_PROOF_SIZE_BYTES) {
			return "El comprobante no puede superar 10 MB.";
		}
		if (candidate.size < 1) return "El comprobante está vacío.";
		return null;
	}

	function submitPayment() {
		if (!paymentShare || readingProof) return;
		setError("");
		if (file) {
			const validationError = validateFile(file);
			if (validationError) {
				setError(validationError);
				return;
			}
		}
		startTransition(async () => {
			const result = file
				? await uploadPaymentProof(paymentShare, file, setProgress)
				: await apiRequest<ExpenseShare>(`/api/expense-shares/${paymentShare.id}/status`, {
						headers: {
							[PAYMENT_REVIEW_HEADER]: paymentReview(paymentShare),
						},
						body: JSON.stringify({
							expectedRemainingMinor: remainingMinor(paymentShare),
							status: "paid",
						}),
						method: "PATCH",
					});
			setProgress(null);
			if (result.err) {
				const changed =
					result.val.code === SHARE_CHANGED_CODE || result.val.code === SHARE_NOT_FOUND_CODE;
				if (
					result.val.code === PAYMENT_CHANGED.code ||
					result.val.code === PAYMENT_PROOF_UNCONFIRMED.code
				) {
					setError(result.val.message);
					setFile(null);
					setDialog(null);
					router.refresh();
					return;
				}
				if (!changed) {
					setError(result.val.message);
					return;
				}
				startTransition(() => {
					setError(SHARE_CHANGED_MESSAGE);
					setFile(null);
					setDialog((open) =>
						open === dialog && open?.share.status === "pending"
							? { ...open, rejectedAt: initialShares }
							: open,
					);
					router.refresh();
				});
				return;
			}
			finishUpdate(result.val);
		});
	}

	function markPending(share: ExpenseShare) {
		setError("");
		startTransition(async () => {
			const result = await apiRequest<ExpenseShare>(`/api/expense-shares/${share.id}/status`, {
				headers: { [PAYMENT_REVIEW_HEADER]: paymentReview(share) },
				body: JSON.stringify({
					expectedRemainingMinor: remainingMinor(share),
					status: "pending",
				}),
				method: "PATCH",
			});
			if (result.err) {
				setError(result.val.message);
				if (result.val.code === PAYMENT_CHANGED.code || result.val.code === SHARE_NOT_FOUND_CODE) {
					setDialog(null);
					router.refresh();
				}
				return;
			}
			finishUpdate(result.val);
		});
	}

	const paymentButtonLabel = paymentShare
		? paymentShare.status === "pending"
			? file
				? "Marcar pagado y subir comprobante"
				: "Marcar pagado sin comprobante"
			: paymentShare.paymentProof
				? "Reemplazar comprobante"
				: "Guardar comprobante"
		: "Guardar";

	return (
		<section
			aria-labelledby="division-title"
			className="border-line bg-paper focus-visible:outline-accent mt-9 min-w-0 scroll-mt-4 rounded-[1.75rem] border p-5 focus-visible:outline-2 focus-visible:outline-offset-4 sm:p-7"
			id="division"
			tabIndex={-1}
		>
			<div className="mb-5 flex items-center justify-between gap-4 max-[299px]:flex-wrap">
				<div>
					<h2 className="font-display text-2xl font-semibold" id="division-title">
						División y reembolsos
					</h2>
					<p className="text-ink-muted mt-1 text-xs">
						El hogar puede ver los comprobantes que adjuntes aquí.
					</p>
				</div>
				<span className="text-ink-muted text-xs">
					{itemized
						? "Por producto"
						: splitMode === "open"
							? "Cuenta abierta"
							: splitMode === "custom"
								? "Montos específicos"
								: `Exacta entre ${shares.length}`}
				</span>
			</div>
			{!canPay ? (
				<p className="text-ink-muted mb-3 text-sm" role="status">
					Este gasto se registró en {currency}. Solo puedes modificar partes y registrar pagos en
					pesos chilenos (CLP).
				</p>
			) : null}
			<div className="divide-line divide-y">
				{shares.map((share) => {
					const privateProofs = transferProofs.filter((proof) => proof.shareId === share.id);
					const ownsShare = share.participant.id === currentUser.participantId;
					const linked = Boolean(share.settledMinor);
					const fullyOffset = linked && share.settledMinor === share.shareAmountMinor;
					const manageable =
						share.status !== "settled" && share.shareAmountMinor > 0 && ownsShare && !fullyOffset;
					const amountEditable =
						splitMode === "open" &&
						share.status === "pending" &&
						!share.reimbursedMinor &&
						ownsShare;
					return (
						<div className="grid min-h-20 gap-3 py-4" key={share.id}>
							<div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
								<div className="min-w-0">
									<p className="font-semibold">{share.participant.name}</p>
									{share.status === "settled" ? (
										<Badge tone="settled">
											<LockKeyhole aria-hidden size={13} /> Pagó el gasto
										</Badge>
									) : share.shareAmountMinor === 0 ? (
										<Badge tone="neutral">Sin monto asignado</Badge>
									) : share.status === "paid" ? (
										<Badge tone="paid">
											<CheckCircle2 aria-hidden size={13} /> {linked ? "Saldado" : "Reembolsado"}
										</Badge>
									) : (
										<Badge tone="pending">
											<Clock3 aria-hidden size={13} /> Pendiente
										</Badge>
									)}
									{linked ? (
										<p className="text-ink-muted mt-1 text-sm">
											{formatMoney(share.settledMinor!, currency)} por acuerdo
											{(ownsShare || share.paidToParticipantId === currentUser.participantId) && (
												<Link
													className="text-accent-strong ml-2 underline"
													href="/settlements#agreements"
												>
													Ver acuerdos
												</Link>
											)}
											{share.paidAt && (
												<span className="text-ink-faint mt-1 block text-xs">
													Saldado el {formatDateTime(share.paidAt)}
												</span>
											)}
										</p>
									) : share.paidAt ? (
										<p className="text-ink-faint mt-1 text-xs">
											Marcado {formatDateTime(share.paidAt)}
										</p>
									) : null}
								</div>
								<strong className="font-display min-w-0 text-xl [overflow-wrap:anywhere]">
									{formatMoney(share.shareAmountMinor, currency)}
									{share.status === "pending" && !!share.reimbursedMinor && (
										<small className="block">
											Pendiente {formatMoney(share.remainingMinor ?? 0, currency)}
										</small>
									)}
								</strong>
							</div>

							{privateProofs.length > 0 ? (
								<div className="grid min-w-0 justify-items-start">
									<p className="text-ink-muted text-xs leading-5">
										Solo visibles para quien transfirió y quien recibió el pago
									</p>
									{privateProofs.map(({ transferId, id, filename }) => (
										<a
											className="text-accent inline-flex min-h-11 max-w-full items-center gap-2 text-sm font-semibold underline underline-offset-4 focus-visible:outline-2"
											href={`/api/transfers/${encodeURIComponent(transferId)}/proofs/${id}`}
											key={id}
											rel="noreferrer"
											target="_blank"
										>
											<Paperclip aria-hidden className="shrink-0" size={14} />
											<span className="min-w-0 [overflow-wrap:anywhere]">
												Ver comprobante de transferencia {filename}
												<span className="sr-only"> en otra pestaña</span>
											</span>
										</a>
									))}
								</div>
							) : null}
							{share.paymentProof ? (
								<PaymentProofViewer proof={share.paymentProof} share={share} />
							) : share.status === "paid" && !fullyOffset && privateProofs.length === 0 ? (
								<p className="text-ink-faint flex items-center gap-2 text-xs">
									<Paperclip aria-hidden size={14} />{" "}
									{ownsShare || share.paidToParticipantId === currentUser.participantId
										? "Sin comprobante de pago"
										: "Sin comprobante compartido con el hogar"}
								</p>
							) : null}

							{canPay && (manageable || amountEditable) ? (
								<div className="flex flex-wrap justify-end gap-2">
									{amountEditable ? (
										<Button
											aria-label={`Cambiar monto: ${share.participant.name}`}
											disabled={pending}
											onClick={(event) => {
												gesture.remember(event);
												openAmountDialog(share);
											}}
											variant="secondary"
										>
											<PencilLine aria-hidden size={16} /> Cambiar monto
										</Button>
									) : null}
									{manageable && share.status === "paid" ? (
										<>
											<Button
												aria-label={`${share.paymentProof ? "Reemplazar" : "Agregar"} comprobante: ${share.participant.name}`}
												disabled={pending}
												onClick={(event) => {
													gesture.remember(event);
													openPaymentDialog(share);
												}}
												variant="secondary"
											>
												<ImagePlus aria-hidden size={16} />
												{share.paymentProof ? "Reemplazar" : "Agregar comprobante"}
											</Button>
											<Button
												aria-label={`Marcar pendiente: ${share.participant.name}`}
												disabled={pending}
												onClick={(event) => {
													gesture.remember(event);
													setError("");
													setDialog({ action: "revert", share });
												}}
												variant="ghost"
											>
												Marcar pendiente
											</Button>
										</>
									) : manageable ? (
										<Button
											aria-label={`Marcar pagado: ${share.participant.name}`}
											disabled={pending}
											onClick={(event) => {
												gesture.remember(event);
												openPaymentDialog(share);
											}}
										>
											Marcar pagado
										</Button>
									) : null}
								</div>
							) : null}
						</div>
					);
				})}
			</div>
			<PreviousPaymentProofs expenseId={expenseId} proofs={previousProofs} />

			<Dialog
				description={
					amountShare
						? `El saldo que no asigne ${amountShare.participant.name} quedará en la parte de ${payeeName}. Total: ${formatMoney(amountMinor, currency)}.`
						: undefined
				}
				onClose={() => !pending && setDialog(null)}
				open={Boolean(amountShare)}
				title="Ajustar monto abierto"
			>
				<div className="grid gap-5">
					<Field
						disabled={pending}
						error={openShareAmount === null ? CLP_INPUT_ERROR : undefined}
						hint="Puede ser $0. El máximo es el saldo disponible."
						id="open-share-amount"
						inputMode="numeric"
						label="Monto que pagará"
						onChange={(event) => {
							gesture.reset();
							setError("");
							setAmountValue(event.target.value);
						}}
						value={amountValue}
					/>
					{error ? (
						<p className="text-danger text-sm" role="alert">
							{error}
						</p>
					) : null}
					<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={() => setDialog(null)} variant="ghost">
							Cancelar
						</Button>
						<Button
							disabled={pending || !amountValue.trim()}
							onPointerDown={gesture.onPointerDown}
							onClick={(event) => {
								if (gesture.accept(event)) submitAmount();
							}}
						>
							{pending ? <LoaderCircle aria-hidden className="animate-spin" size={16} /> : null}
							Guardar monto
						</Button>
					</div>
				</div>
			</Dialog>

			<Dialog
				description={
					paymentShare
						? paymentShare.status === "paid"
							? paymentShare.settledMinor
								? `La parte de ${paymentShare.participant.name} se saldó con ${formatMoney(paymentShare.shareAmountMinor - paymentShare.settledMinor, currency)} pagados a ${payeeName} y ${formatMoney(paymentShare.settledMinor, currency)} por acuerdo.`
								: `La parte de ${paymentShare.participant.name} (${formatMoney(paymentShare.shareAmountMinor, currency)}) figura pagada a ${payeeName}.`
							: `${paymentShare.participant.name} debe ${formatMoney(paymentShare.remainingMinor ?? paymentShare.shareAmountMinor, currency)} a ${payeeName}.`
						: undefined
				}
				onClose={() => !pending && setDialog(null)}
				open={Boolean(paymentShare)}
				title={paymentShare?.status === "paid" ? "Comprobante de pago" : "Registrar pago"}
			>
				<div className="grid gap-5">
					{paymentShare?.status === "pending" ? (
						<p className="text-ink-muted text-sm leading-6">
							{paymentShare.paymentEffect?.kind === "reuse"
								? `Volveremos a aplicar ${formatMoney(paymentShare.paymentEffect.amountMinor, currency)} del dinero que ya registraste. No se sumará otra transferencia.`
								: `Registraremos una nueva transferencia por ${formatMoney(remainingMinor(paymentShare), currency)}. Depto no mueve dinero.`}
						</p>
					) : null}
					{unapplied &&
					paymentShare?.status === "pending" &&
					paymentShare.paymentEffect?.kind !== "reuse" ? (
						<UnappliedMoneyNotice money={unapplied} recipientName={payeeName} />
					) : null}
					<BankAccountCopyAction details={payeeBankTransferDetails} />
					<AttachmentInput
						accept={PAYMENT_PROOF_CONTENT_TYPES}
						disabled={pending}
						file={file}
						hint={SHARED_PAYMENT_PROOF_HINT}
						id="payment-proof"
						onReadingChange={setReadingProof}
						label={
							paymentShare?.status === "paid"
								? "Comprobante de pago"
								: "Comprobante de pago (opcional)"
						}
						onChange={(file) => {
							gesture.reset();
							setError("");
							setFile(file);
						}}
						onClear={() => {
							gesture.reset();
							setError("");
							setFile(null);
						}}
					/>
					{progress !== null ? (
						<p className="text-ink-muted text-sm" role="status">
							Subiendo comprobante {progress}%
						</p>
					) : null}
					{error ? (
						<p className="text-danger text-sm" role="alert">
							{error}
						</p>
					) : null}
					<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={() => setDialog(null)} variant="ghost">
							Cancelar
						</Button>
						<Button
							disabled={pending || readingProof || (paymentShare?.status === "paid" && !file)}
							onPointerDown={gesture.onPointerDown}
							onClick={(event) => {
								if (gesture.accept(event)) submitPayment();
							}}
						>
							{pending ? <LoaderCircle aria-hidden className="animate-spin" size={16} /> : null}
							{paymentButtonLabel}
						</Button>
					</div>
				</div>
			</Dialog>

			<Dialog
				description={
					revertShare
						? `Volverás a deber ${formatMoney(revertShare.paymentEffect?.amountMinor ?? revertShare.shareAmountMinor, currency)} a ${payeeName}. El pago y sus comprobantes se conservan en el historial.`
						: undefined
				}
				onClose={() => !pending && setDialog(null)}
				open={Boolean(revertShare)}
				title="Marcar como pendiente"
			>
				{error ? (
					<p className="text-danger mb-4 text-sm" role="alert">
						{error}
					</p>
				) : null}
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<Button disabled={pending} onClick={() => setDialog(null)} variant="ghost">
						Cancelar
					</Button>
					<Button
						disabled={pending}
						onPointerDown={gesture.onPointerDown}
						onClick={(event) => {
							if (revertShare && gesture.accept(event)) markPending(revertShare);
						}}
						variant="danger"
					>
						{pending ? <LoaderCircle aria-hidden className="animate-spin" size={16} /> : null}
						Dejar pendiente
					</Button>
				</div>
			</Dialog>

			{error && !dialog ? (
				<p className="text-danger mt-4 text-sm" role="alert">
					{error}
				</p>
			) : null}
		</section>
	);
}
