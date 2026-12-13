"use client";

import { LoaderCircle, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { BulkPaymentReview } from "@/components/dashboard/bulk-payment-review";
import { BankAccountCopyAction } from "@/components/payments/bank-account-copy-action";
import { UnappliedMoneyNotice } from "@/components/transfers/notice";
import { AttachmentInput } from "@/components/ui/attachment-input";
import { Button } from "@/components/ui/button";
import { useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { Dialog } from "@/components/ui/dialog";
import { fetchBulkPaymentPreview, payAllDebt } from "@/lib/api/bulk-payments";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import {
	MAX_PAYMENT_PROOF_SIZE_BYTES,
	PAYMENT_PROOF_CONTENT_TYPES,
	SHARED_PAYMENT_PROOF_HINT,
} from "@/lib/const/payment-proofs";
import type { BankTransferDetails } from "@/lib/types/bank-account";
import type { BulkPaymentPreview, BulkPaymentResponse } from "@/lib/types/bulk-payment";
import type { PersonalDebtByParticipant } from "@/lib/types/dashboard";
import type { UnappliedMoney } from "@/lib/types/transfer";
import { sameUnappliedMoney } from "@/lib/util/bulk-payments";
import { expenseCountLabel, formatMoney } from "@/lib/util/format";

interface BulkPaymentDialogProps {
	bankTransferDetails: BankTransferDetails | null;
	debt: PersonalDebtByParticipant;
	/** The unapplied money the page showed. It holds the place of the warning while loading. */
	expectedUnapplied?: UnappliedMoney | null;
	onClose: () => void;
	onPaid: (payment: BulkPaymentResponse) => void;
}

/** A payment rejected because the debt changed, with what the person had reviewed before. */
interface RejectedReview {
	message: string;
	previous: BulkPaymentPreview;
}

const missingBalance =
	"No pudimos verificar si hay dinero sin aplicar. Espera a que termine la actualización y vuelve a revisar el pago.";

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

export function BulkPaymentDialog({
	bankTransferDetails,
	debt,
	expectedUnapplied,
	onClose,
	onPaid,
}: BulkPaymentDialogProps) {
	const gesture = useConfirmationGesture();
	const router = useRouter();
	const recipientId = debt.participant.id;
	const [preview, setPreview] = useState<BulkPaymentPreview | null>(null);
	const recipientName = preview?.paidToParticipant.name ?? debt.participant.name;
	const attempted = useRef(false);
	const [loadError, setLoadError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [rejected, setRejected] = useState<RejectedReview | null>(null);
	const [changesReviewed, setChangesReviewed] = useState(false);
	const [separateTransfer, setSeparateTransfer] = useState(false);
	const [file, setFile] = useState<File | null>(null);
	const [readingProof, setReadingProof] = useState(false);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();
	const noticeRef = useRef<HTMLDivElement>(null);
	const noticeId = useId();

	useEffect(() => {
		let ignored = false;
		void fetchBulkPaymentPreview(recipientId).then((result) => {
			if (ignored) return;
			if (result.err) setLoadError(result.val.message);
			else if (result.val?.unapplied === undefined) setLoadError(missingBalance);
			else setPreview(result.val);
		});
		return () => {
			ignored = true;
		};
	}, [attempt, recipientId]);

	useEffect(() => {
		if (rejected) noticeRef.current?.focus();
	}, [rejected]);

	const nothingPending = preview !== null && preview.confirmationToken === null;
	const unapplied = preview ? preview.unapplied : loadError ? null : expectedUnapplied;
	const total = formatMoney(preview?.totalAmountMinor ?? 0);
	const amountChanged =
		rejected && rejected.previous.totalAmountMinor !== preview?.totalAmountMinor;
	const unusedBefore = rejected?.previous.unapplied?.amountMinor ?? 0;
	const unusedNow = unapplied?.amountMinor ?? 0;
	const summary = preview
		? `${expenseCountLabel(preview.expenseCount)} por un total de ${total}. Confirma solo si ya pagaste. Depto no transfiere dinero.`
		: loadError
			? "Falta verificar el monto y los gastos incluidos. No se ha registrado ningún pago."
			: "Estamos verificando los gastos y el monto pendiente. Depto no transfiere dinero.";
	const nothingPendingMessage = rejected
		? undefined // The notice already says so.
		: `Ya no tienes gastos pendientes con ${recipientName}.`;

	function retryLoading() {
		setLoadError("");
		setAttempt((current) => current + 1);
	}

	function close() {
		if (pending) return;
		// The payment could have committed even if the browser never received its response.
		if (
			attempted.current ||
			(preview &&
				(preview.totalAmountMinor !== debt.amountOwedMinor ||
					preview.amountDueToMeMinor !== debt.amountDueToMeMinor ||
					preview.expenseCount !== debt.amountOwedExpenseCount ||
					!sameUnappliedMoney(preview.unapplied, expectedUnapplied)))
		) {
			router.refresh();
		}
		onClose();
	}

	function submitPayment() {
		if (readingProof || !preview?.confirmationToken) return;
		const { confirmationToken } = preview;
		const validationError = file ? validateFile(file) : null;
		setError(validationError ?? "");
		if (validationError) return;
		attempted.current = true;
		startTransition(async () => {
			const result = await payAllDebt(
				recipientId,
				confirmationToken,
				file,
				setProgress,
				separateTransfer,
			);
			setProgress(null);
			if (result.ok) {
				onPaid(result.val);
				return;
			}
			const legacyReview = result.val.preview && result.val.preview.unapplied === undefined;
			if (legacyReview || result.val.code === UNSUPPORTED_PAYMENT_CURRENCY.code) {
				setPreview(null);
				setRejected(null);
				setFile(null);
				setChangesReviewed(false);
				setSeparateTransfer(false);
				setLoadError(legacyReview ? missingBalance : result.val.message);
				return;
			}
			if (!result.val.preview) {
				setError(result.val.message);
				return;
			}
			setRejected({ message: result.val.message, previous: preview });
			setChangesReviewed(false);
			setSeparateTransfer(false);
			setPreview(result.val.preview);
		});
	}

	return (
		<Dialog
			description={nothingPending ? nothingPendingMessage : summary}
			onClose={close}
			open
			title={`Registrar pago a ${recipientName}`}
		>
			<div className="grid grid-cols-1 gap-5">
				{rejected ? (
					<div
						aria-labelledby={noticeId}
						className="border-warning/25 bg-warning/8 focus-visible:outline-warning-strong grid grid-cols-[auto_1fr] gap-3 rounded-2xl border p-4 text-sm leading-5 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2"
						ref={noticeRef}
						role="alert"
						tabIndex={-1}
					>
						<TriangleAlert aria-hidden className="text-warning-strong mt-0.5" size={16} />
						<div id={noticeId}>
							<p>{rejected.message}</p>
							{nothingPending ? null : (
								<>
									<p className="mt-1 font-semibold tabular-nums">
										{amountChanged
											? `El total pasó de ${formatMoney(rejected.previous.totalAmountMinor)} a ${total}.`
											: `El total sigue siendo ${total}.`}
									</p>
									{unusedBefore !== unusedNow ? (
										<p className="mt-1 tabular-nums">
											El dinero ya transferido que no paga ningún gasto pasó de{" "}
											{formatMoney(unusedBefore)} a {formatMoney(unusedNow)}.
										</p>
									) : null}
									{amountChanged ? (
										<p className="mt-1">Si ya pagaste otro monto, cancela este registro.</p>
									) : null}
								</>
							)}
						</div>
					</div>
				) : null}
				{nothingPending ? null : (
					<>
						{unapplied ? (
							<UnappliedMoneyNotice money={unapplied} recipientName={recipientName} />
						) : null}
						<BulkPaymentReview
							error={loadError}
							expectedCount={debt.amountOwedExpenseCount}
							// A new review starts at the top of the list, where its changes are.
							key={preview?.confirmationToken}
							obligations={preview?.obligations ?? null}
							onRetry={retryLoading}
							previous={rejected?.previous.obligations ?? null}
						/>
						<BankAccountCopyAction details={bankTransferDetails} disabled={!preview || pending} />
						{preview?.amountDueToMeMinor ? (
							<p className="border-line bg-paper-strong text-ink-muted rounded-2xl border px-4 py-3 text-sm leading-5 [overflow-wrap:anywhere]">
								{recipientName} todavía te deberá{" "}
								<strong className="text-ink">{formatMoney(preview.amountDueToMeMinor)}</strong>.
								Este pago no compensa esa deuda.
							</p>
						) : null}
						<AttachmentInput
							accept={PAYMENT_PROOF_CONTENT_TYPES}
							disabled={!preview || pending}
							file={file}
							hint={SHARED_PAYMENT_PROOF_HINT}
							id="bulk-payment-proof"
							onReadingChange={setReadingProof}
							label="Comprobante de pago (opcional)"
							onChange={(selected) => {
								gesture.reset();
								setError("");
								setChangesReviewed(false);
								setFile(selected);
							}}
							onClear={() => {
								gesture.reset();
								setError("");
								setChangesReviewed(false);
								setFile(null);
							}}
						/>
					</>
				)}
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
				{rejected && !nothingPending ? (
					<label className="border-warning/25 bg-warning/8 grid cursor-pointer grid-cols-[auto_1fr] gap-3 rounded-2xl border p-4 text-sm [overflow-wrap:anywhere]">
						<input
							checked={changesReviewed}
							className="accent-accent mt-0.5 size-4"
							disabled={pending}
							onChange={(event) => {
								// Checking the revised obligations ends the previous payment gesture.
								gesture.reset();
								setChangesReviewed(event.target.checked);
							}}
							type="checkbox"
						/>
						<span className="leading-5">
							Revisé los cambios y confirmo que pagué{" "}
							<strong className="text-ink tabular-nums">{total}</strong>
							{file ? " y que el comprobante corresponde a ese monto." : "."}
						</span>
					</label>
				) : null}
				{unapplied && !nothingPending ? (
					<label className="border-warning/25 bg-warning/8 grid cursor-pointer grid-cols-[auto_1fr] gap-3 rounded-2xl border p-4 text-sm [overflow-wrap:anywhere]">
						<input
							checked={separateTransfer}
							className="accent-accent mt-0.5 size-4"
							disabled={!preview || pending}
							onChange={(event) => {
								gesture.reset();
								setSeparateTransfer(event.target.checked);
							}}
							type="checkbox"
						/>
						<span className="leading-5">
							Es otra transferencia, distinta de los{" "}
							<strong className="text-ink tabular-nums">
								{formatMoney(unapplied.amountMinor)}
							</strong>{" "}
							que ya estaban registrados.
						</span>
					</label>
				) : null}
				<div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:justify-end">
					<Button
						disabled={pending}
						onClick={close}
						variant={nothingPending ? "secondary" : "ghost"}
					>
						{nothingPending ? "Cerrar" : "Cancelar"}
					</Button>
					{nothingPending ? null : (
						<Button
							className="min-w-0 py-1 max-sm:px-3"
							disabled={
								pending ||
								readingProof ||
								!preview ||
								(rejected !== null && !changesReviewed) ||
								(Boolean(unapplied) && !separateTransfer)
							}
							onPointerDown={gesture.onPointerDown}
							onClick={(event) => {
								if (gesture.accept(event)) submitPayment();
							}}
						>
							{pending ? (
								<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
							) : null}
							{!preview
								? "Registrar pago"
								: file
									? `Registrar ${total} con comprobante`
									: `Registrar pago de ${total}`}
						</Button>
					)}
				</div>
			</div>
		</Dialog>
	);
}
