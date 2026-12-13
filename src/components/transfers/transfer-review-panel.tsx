import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { type MouseEventHandler, useEffect, useRef, useState } from "react";
import { Notice, UnappliedMoneyNotice } from "@/components/transfers/notice";
import {
	joinLabels,
	type LabelPurchase,
	type Purchase,
} from "@/components/transfers/purchase-labels";
import { TransferLines } from "@/components/transfers/transfer-lines";
import { Button } from "@/components/ui/button";
import type { TransferLine, TransferReview } from "@/lib/types/transfer";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";

interface TransferReviewPanelProps {
	error: string;
	file: File | null;
	labelOf: LabelPurchase;
	onBack: () => void;
	onConfirm: MouseEventHandler<HTMLButtonElement>;
	paidOn: string;
	pending: boolean;
	progress: number | null;
	/** Set when the debt changed after a first confirmation. */
	rejected: { lines: TransferLine[]; message: string } | null;
	review: TransferReview;
	/** Chosen expenses that the amount does not reach. */
	unreached: Purchase[];
}

function Balance({ amountMinor, label }: { amountMinor: number; label: string }) {
	return (
		<div className="flex items-baseline justify-between gap-4 py-1.5">
			<dt className="min-w-0">{label}</dt>
			<dd className="shrink-0 font-semibold tabular-nums">{formatMoney(amountMinor)}</dd>
		</div>
	);
}

/** Everything the person should know before the transfer is recorded. */
export function TransferReviewPanel({
	error,
	file,
	labelOf,
	onBack,
	onConfirm,
	paidOn,
	pending,
	progress,
	rejected,
	review,
	unreached,
}: TransferReviewPanelProps) {
	// Acknowledgement belongs only to the review the person actually saw.
	const [acknowledged, setAcknowledged] = useState<TransferReview | null>(null);
	const confirmed = acknowledged === review;
	const notice = useRef<HTMLDivElement>(null);
	const { amountMinor, lines, paidToParticipant, similar, unapplied } = review;
	const { name } = paidToParticipant;
	const total = formatMoney(amountMinor);
	const possibleDuplicate = similar.length > 0 || unapplied !== null;
	const needsConfirmation = possibleDuplicate || rejected !== null;
	// A debt cannot go down before its purchase exists, whatever the day of the transfer.
	const later = lines.filter(({ expenseDate }) => expenseDate > paidOn);
	const laterMinor = later.reduce((sum, line) => sum + line.amountMinor, 0);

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
							? `Ya hay una transferencia a esta persona que podría coincidir con este pago de ${total}. Revisa que no sea la misma.`
							: `Hay ${similar.length} transferencias a esta persona que podrían coincidir con este pago de ${total}. Revisa que no sea una de ellas.`}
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
										: `Ver la que no tiene fecha de pago, registrada el ${formatDateTime(transfer.recordedAt)}`}
								</Link>
							</li>
						))}
					</ul>
				</Notice>
			) : null}
			{unapplied ? <UnappliedMoneyNotice money={unapplied} /> : null}
			<section aria-labelledby="transfer-lines-heading" className="min-w-0">
				<h3 className="mb-2 text-sm font-medium" id="transfer-lines-heading">
					{lines.length === 1 ? "Paga este gasto" : "Paga estos gastos, en este orden"}
				</h3>
				<TransferLines
					labelOf={labelOf}
					lines={lines}
					paidOn={paidOn}
					previous={rejected?.lines ?? null}
				/>
				{unreached.length ? (
					<p className="text-pending-strong mt-2 text-sm leading-5 [overflow-wrap:anywhere]">
						El monto no alcanza para: {joinLabels(unreached, labelOf)}.
					</p>
				) : null}
				{later.length ? (
					<p className="text-pending-strong mt-2 text-sm leading-5">
						{formatMoney(laterMinor)}{" "}
						{later.length === 1
							? "son para una compra posterior a esta transferencia. Esa deuda baja desde el día de la compra"
							: "son para compras posteriores a esta transferencia. Cada deuda baja desde el día de su compra"}
						, aunque el pago quede con fecha {formatExpenseDate(paidOn)}. Revisa que la fecha esté
						bien.
					</p>
				) : null}
				<dl className="mt-4 text-sm leading-5">
					<Balance
						amountMinor={review.remainingDebtMinor + amountMinor}
						label="Le debes antes de registrarla"
					/>
					<Balance amountMinor={review.remainingDebtMinor} label="Le deberás después" />
					{review.amountDueToMeMinor ? (
						<Balance
							amountMinor={review.amountDueToMeMinor}
							label="Te debe por separado, no cambia"
						/>
					) : null}
				</dl>
			</section>
			<div className="border-line grid gap-4 border-t pt-5">
				{needsConfirmation ? (
					<label className="border-warning/25 bg-warning/8 has-focus-visible:outline-accent grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] gap-3 rounded-2xl border p-4 text-sm leading-5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2">
						<input
							checked={confirmed}
							className="accent-accent size-5 outline-none"
							disabled={pending}
							onChange={(event) => setAcknowledged(event.target.checked ? review : null)}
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
