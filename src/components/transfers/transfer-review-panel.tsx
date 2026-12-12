import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Notice, UnappliedMoneyNotice } from "@/components/transfers/notice";
import { TransferLines } from "@/components/transfers/transfer-lines";
import { Button } from "@/components/ui/button";
import type { TransferLine, TransferReview } from "@/lib/types/transfer";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";

interface TransferReviewPanelProps {
	error: string;
	file: File | null;
	onBack: () => void;
	onConfirm: () => void;
	paidOn: string;
	pending: boolean;
	progress: number | null;
	/** Set when the debt changed after a first confirmation. */
	rejected: { lines: TransferLine[]; message: string } | null;
	review: TransferReview;
	/** Chosen expenses that the amount does not reach. */
	unreached: { expenseId: string; name: string }[];
}

/** Everything the person should know before the transfer is recorded. */
export function TransferReviewPanel({
	error,
	file,
	onBack,
	onConfirm,
	paidOn,
	pending,
	progress,
	rejected,
	review,
	unreached,
}: TransferReviewPanelProps) {
	const [confirmed, setConfirmed] = useState(false);
	const notice = useRef<HTMLDivElement>(null);
	const { amountMinor, lines, paidToParticipant, similar, unapplied } = review;
	const { name } = paidToParticipant;
	const total = formatMoney(amountMinor);
	const possibleDuplicate = similar.length > 0 || unapplied !== null;
	const needsConfirmation = possibleDuplicate || rejected !== null;

	useEffect(() => {
		if (rejected) notice.current?.focus();
	}, [rejected]);

	return (
		<div className="mt-5 grid gap-6">
			{rejected ? (
				<Notice noticeRef={notice} role="alert">
					<p>{rejected.message}</p>
				</Notice>
			) : null}
			<div className="[overflow-wrap:anywhere]">
				<p className="font-display text-4xl font-semibold tabular-nums">{total}</p>
				<p className="text-ink-muted mt-1 text-sm leading-6">
					transferidos a <strong className="text-ink">{name}</strong> el {formatExpenseDate(paidOn)}
					{file ? `, con el comprobante «${file.name}»` : ", sin comprobante"}.
				</p>
			</div>
			{similar.length ? (
				<Notice>
					<p>
						{similar.length === 1
							? `Ya registraste una transferencia de ${total} a ${name}. Revisa que no sea la misma.`
							: `Ya registraste ${similar.length} transferencias de ${total} a ${name}. Revisa que no sea una de ellas.`}
					</p>
					<ul>
						{similar.map((transfer) => (
							<li key={transfer.id}>
								<Link
									className="text-warning-strong inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
									href={`/transfers/${encodeURIComponent(transfer.id)}`}
								>
									{transfer.paidOn
										? `Ver la del ${formatExpenseDate(transfer.paidOn)}`
										: `Ver la registrada el ${formatDateTime(transfer.recordedAt)}`}
								</Link>
							</li>
						))}
					</ul>
				</Notice>
			) : null}
			{unapplied ? <UnappliedMoneyNotice money={unapplied} recipientName={name} /> : null}
			<section aria-labelledby="transfer-lines-heading" className="min-w-0">
				<h3 className="mb-2 text-sm font-medium" id="transfer-lines-heading">
					{lines.length === 1 ? "Paga este gasto" : "Paga estos gastos, en este orden"}
				</h3>
				<TransferLines lines={lines} previous={rejected?.lines ?? null} />
				{unreached.length ? (
					<p className="text-pending-strong mt-2 text-sm leading-5 [overflow-wrap:anywhere]">
						El monto no alcanza para: {unreached.map((expense) => expense.name).join(", ")}.
					</p>
				) : null}
				<p className="mt-3 text-sm leading-6 [overflow-wrap:anywhere]">
					{review.remainingDebtMinor ? (
						<>
							Después le seguirás debiendo{" "}
							<strong className="tabular-nums">{formatMoney(review.remainingDebtMinor)}</strong> a{" "}
							{name}.
						</>
					) : (
						<>Con esto quedas al día con {name}.</>
					)}
					{review.amountDueToMeMinor ? (
						<span className="text-ink-muted">
							{" "}
							Lo que {name} te debe a ti, {formatMoney(review.amountDueToMeMinor)}, no cambia.
						</span>
					) : null}
				</p>
				{lines.every(({ expenseDate }) => expenseDate > paidOn) ? (
					<p className="text-pending-strong mt-2 text-sm leading-5">
						La fecha de la transferencia es anterior a{" "}
						{lines.length === 1 ? "la del gasto" : "la de todos estos gastos"}. Revisa que esté
						bien.
					</p>
				) : null}
			</section>
			<div className="border-line grid gap-4 border-t pt-5">
				{needsConfirmation ? (
					<label className="border-warning/25 bg-warning/8 has-focus-visible:outline-accent grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-2xl border p-4 text-sm leading-5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2">
						<input
							checked={confirmed}
							className="accent-accent size-5 outline-none"
							disabled={pending}
							onChange={(event) => setConfirmed(event.target.checked)}
							type="checkbox"
						/>
						<span>
							{possibleDuplicate
								? `Es otra transferencia: hice una de ${total} que todavía no está registrada.`
								: `Revisé los cambios. Transferí ${total} y quiero registrarlo así.`}
						</span>
					</label>
				) : null}
				<p className="text-ink-muted text-sm leading-5">
					Depto no mueve dinero. Regístrala solo si ya la hiciste en tu banco.
				</p>
				{progress !== null ? (
					<p className="text-ink-muted text-sm tabular-nums" role="status">
						{progress < 100 ? `Subiendo comprobante ${progress}%` : "Guardando el registro…"}
					</p>
				) : null}
				{error ? (
					<p className="text-danger text-sm" role="alert">
						{error}
					</p>
				) : null}
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
					<Button disabled={pending} onClick={onBack} variant="ghost">
						Volver a editar
					</Button>
					<Button disabled={pending || (needsConfirmation && !confirmed)} onClick={onConfirm}>
						{pending ? (
							<LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
						) : null}
						Registrar {total}
					</Button>
				</div>
			</div>
		</div>
	);
}
