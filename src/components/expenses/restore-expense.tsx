"use client";

import { ArrowRight, CheckCircle2, RotateCcw, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, useTransition } from "react";
import { ReviewActions } from "@/components/expenses/review/review-parts";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { apiRequest } from "@/lib/api/client";
import { UNSUPPORTED_RESTORATION_CURRENCY } from "@/lib/const/currencies";
import type { ApiError } from "@/lib/types/api";
import type {
	RestorationDebt,
	RestorationReview,
	RestoreExpenseResponse,
} from "@/lib/types/expense-history";
import { formatDateTime, formatMoney } from "@/lib/util/format";
import { withoutDepartureNote } from "@/lib/util/participant-names";

interface RestoreExpenseProps {
	currency: string;
	currentParticipantId: string;
	deletedAt: string | null;
	deletedBy: string | null;
	expenseId: string;
	expenseName: string;
	/** Null while the expense is active. */
	review: RestorationReview | null;
}

interface Outcome extends RestoreExpenseResponse {
	confirmedVersion: number;
}

const peopleList = new Intl.ListFormat("es-CL", { type: "conjunction" });

function debtLabel({ from, to }: RestorationDebt, currentParticipantId: string): string {
	if (from.id === currentParticipantId) return `Le debes a ${to.name}`;
	if (to.id === currentParticipantId) return `${from.name} te debe`;
	return `${from.name} le debe a ${to.name}`;
}

function ReviewAmount({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex min-w-0 flex-wrap justify-between gap-x-4 gap-y-1 py-2.5">
			<dt className="min-w-0 [overflow-wrap:anywhere]">{label}</dt>
			<dd className="ml-auto font-semibold [overflow-wrap:anywhere] tabular-nums">{value}</dd>
		</div>
	);
}

export function RestoreExpense({
	currency,
	currentParticipantId,
	deletedAt,
	deletedBy,
	expenseId,
	expenseName,
	review,
}: RestoreExpenseProps) {
	const router = useRouter();
	const trigger = useConfirmationGesture();
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<ApiError | null>(null);
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	const [submitting, startSubmit] = useTransition();
	const [refreshing, startRefresh] = useTransition();
	const busy = submitting || refreshing;
	const stale = error?.code === "VERSION_CONFLICT";
	const notice = useRef<HTMLParagraphElement>(null);
	useLayoutEffect(() => {
		if (!open || !stale || busy) return;
		// The old confirmation may still have focus at the bottom of a long review.
		notice.current?.focus({ preventScroll: true });
		notice.current?.scrollIntoView({ block: "start" });
	}, [busy, open, stale]);
	const unavailable =
		error?.httpStatus !== undefined &&
		[401, 403, 404, 409, 422].includes(error.httpStatus) &&
		error.code !== "VERSION_CONFLICT";

	function restore() {
		if (!review || busy || unavailable) return;
		const confirmedVersion = review.version;
		setError(null);
		startSubmit(async () => {
			const result = await apiRequest<RestoreExpenseResponse>(
				`/api/expenses/${expenseId}/restore`,
				{
					body: JSON.stringify({
						expectedVersion: confirmedVersion,
						expectedInactiveParticipantIds: review.inactiveParticipants.map(({ id }) => id),
					}),
					method: "POST",
				},
			);
			if (result.err) {
				setError(result.val);
				if (result.val.code === "VERSION_CONFLICT") {
					// Confirming stays disabled until the new impact is on screen.
					startRefresh(() => router.refresh());
				}
				return;
			}
			setOutcome({ ...result.val, confirmedVersion });
			setOpen(false);
			startRefresh(() => router.refresh());
		});
	}

	// Someone may delete the expense again later, and that deletion needs its own review.
	if (outcome && (!review || review.version === outcome.confirmedVersion)) {
		return (
			<RestoredExpense
				currency={currency}
				currentParticipantId={currentParticipantId}
				expenseId={expenseId}
				outcome={outcome}
			/>
		);
	}
	if (deletedAt && currency !== "CLP") {
		return (
			<p className="bg-paper-strong mt-6 rounded-xl p-4 text-sm leading-6">
				Este gasto sigue eliminado. {UNSUPPORTED_RESTORATION_CURRENCY.message}
			</p>
		);
	}
	if (!review) return null;

	const owedMinor = review.debts.reduce((sum, debt) => sum + debt.addedMinor, 0);
	return (
		<section
			aria-labelledby="deleted-expense-title"
			className="border-line-strong bg-paper-strong/60 mt-8 grid min-w-0 gap-5 rounded-2xl border p-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:p-6"
		>
			<div className="min-w-0">
				<h2
					className="font-display flex items-center gap-2.5 text-xl font-semibold"
					id="deleted-expense-title"
				>
					<Trash2 aria-hidden className="text-ink-muted shrink-0" size={18} /> Este gasto está
					eliminado
				</h2>
				<p className="text-ink-muted mt-2 max-w-prose text-sm leading-6 [overflow-wrap:anywhere]">
					{deletedAt ? (
						<>
							{deletedBy ? `${deletedBy} lo eliminó` : "Se eliminó"} el{" "}
							<time className="whitespace-nowrap" dateTime={deletedAt}>
								{formatDateTime(deletedAt)}
							</time>{" "}
							y ya no cuenta en los saldos.{" "}
						</>
					) : null}
					{owedMinor
						? `Restaurarlo suma ${formatMoney(owedMinor, currency)} a las deudas.`
						: "Si lo restauras, no vuelve ninguna deuda pendiente."}
				</p>
			</div>
			<Button
				className="sm:justify-self-end"
				onClick={(event) => {
					trigger.remember(event);
					setError(null);
					setOpen(true);
				}}
			>
				<RotateCcw aria-hidden size={16} /> Revisar y restaurar
			</Button>

			<Dialog
				description={`“${expenseName}” volverá a los gastos de la casa.`}
				onClose={() => !busy && setOpen(false)}
				open={open}
				scrollableReview
				title="¿Restaurar este gasto?"
			>
				<div className="grid min-w-0 gap-5">
					{stale ? (
						<p
							className="bg-warning/8 text-warning-strong focus-visible:outline-ink rounded-xl p-3 text-sm leading-5 focus-visible:outline-2 focus-visible:-outline-offset-2"
							ref={notice}
							role="alert"
							tabIndex={-1}
						>
							{error.message} Revisa los datos actualizados antes de volver a confirmar.
						</p>
					) : null}
					{review.inactiveParticipants.length ? (
						<p className="text-pending-strong text-sm leading-5 [overflow-wrap:anywhere]">
							{peopleList.format(
								review.inactiveParticipants.map(({ name }) => withoutDepartureNote(name)),
							)}{" "}
							{review.inactiveParticipants.length === 1
								? "ya no participa en la casa."
								: "ya no participan en la casa."}
						</p>
					) : null}
					<dl className="border-line divide-line min-w-0 divide-y border-y text-sm">
						<ReviewAmount
							label={`Total que pagó ${review.payer.name}`}
							value={formatMoney(review.expenseTotalMinor, currency)}
						/>
						<ReviewAmount
							label="Su parte del gasto"
							value={
								review.payer.shareMinor === null
									? "Fuera de la división"
									: formatMoney(review.payer.shareMinor, currency)
							}
						/>
						<ReviewAmount
							label="Deudas que vuelven a contar"
							value={formatMoney(owedMinor, currency)}
						/>
					</dl>
					{review.payments.length ? (
						<div className="min-w-0 text-sm">
							<h3 className="font-semibold [overflow-wrap:anywhere]">
								Pagos registrados a {review.payer.name} que vuelven a contar
							</h3>
							<dl className="divide-line mt-1 divide-y">
								{review.payments.map(({ amountMinor, from, fullyPaid }) => (
									<ReviewAmount
										key={from.id}
										label={`${from.name} · ${fullyPaid ? "Pago completo" : "Pago parcial"}`}
										value={formatMoney(amountMinor, currency)}
									/>
								))}
							</dl>
							<p className="text-ink-muted leading-5">
								Vuelven tal como se registraron. Si se devolvió dinero o un monto no coincide,
								resuélvanlo antes de restaurar. Después, solo quien pagó su parte completa y sigue
								en la casa puede marcarla como pendiente. Un pago parcial o de alguien que ya salió
								podría no tener corrección aquí.
							</p>
						</div>
					) : null}
					{review.debts.length ? (
						<div className="min-w-0 text-sm">
							<h3 className="font-semibold">Deudas totales, hoy y al restaurar</h3>
							<dl className="divide-line mt-1 divide-y">
								{review.debts.map((debt) => (
									<div
										className="relative flex min-w-0 flex-wrap justify-between gap-x-4 gap-y-1 py-2.5"
										key={`${debt.from.id}-${debt.to.id}`}
									>
										<dt className="min-w-0 [overflow-wrap:anywhere]">
											{debtLabel(debt, currentParticipantId)}
										</dt>
										<dd className="ml-auto text-right [overflow-wrap:anywhere] tabular-nums">
											<span className="sr-only">Hoy: </span>
											<span className="text-ink-muted">
												{formatMoney(debt.resultingMinor - debt.addedMinor, currency)}
											</span>
											<ArrowRight
												aria-hidden
												className="text-ink-faint mx-1.5 inline-block align-[-0.125em]"
												size={14}
											/>
											<span className="sr-only">. Al restaurar: </span>
											<strong className="font-semibold">
												{formatMoney(debt.resultingMinor, currency)}
											</strong>
											<span className="text-ink-muted ml-2 inline-block">
												(+{formatMoney(debt.addedMinor, currency)})
											</span>
										</dd>
									</div>
								))}
							</dl>
						</div>
					) : null}
					<ReviewTaps value={trigger.lastTap}>
						<ReviewActions
							cancelLabel="Cancelar"
							confirmLabel={unavailable ? "Volver a gastos eliminados" : "Restaurar gasto"}
							error={stale ? "" : (error?.message ?? "")}
							onCancel={() => setOpen(false)}
							onConfirm={unavailable ? () => router.push("/expenses/deleted") : restore}
							pending={busy}
							pendingLabel={refreshing ? "Actualizando…" : "Restaurando…"}
						>
							{review.debts.length ? null : "Las deudas no cambian. "}
							Se conservan los comprobantes y el historial. Los pagos revertidos siguen anulados.
							Restaurar el gasto no transfiere dinero.
						</ReviewActions>
					</ReviewTaps>
				</div>
			</Dialog>
		</section>
	);
}

function RestoredExpense({
	currency,
	currentParticipantId,
	expenseId,
	outcome,
}: Pick<RestoreExpenseProps, "currency" | "currentParticipantId" | "expenseId"> & {
	outcome: Outcome;
}) {
	const restored = outcome.status === "restored";
	return (
		<section className="border-positive/25 bg-positive/8 mt-8 grid min-w-0 gap-4 rounded-2xl border p-5 sm:p-6">
			<div
				className="focus-visible:outline-positive rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4"
				role="status"
			>
				<h2 className="font-display text-positive-strong flex items-center gap-2.5 text-xl font-semibold">
					<CheckCircle2 aria-hidden className="shrink-0" size={18} />
					{restored ? "Gasto restaurado" : "Este gasto ya estaba activo"}
				</h2>
				<p className="mt-2 text-sm leading-6">
					{restored
						? "Vuelve a contar en los saldos de la casa."
						: "Ya cuenta en los saldos de la casa. Este intento no cambió nada."}
				</p>
			</div>
			{outcome.debts.length ? (
				<div className="min-w-0 text-sm">
					<h3 className="font-semibold">Deudas actualizadas</h3>
					<dl className="divide-positive/15 mt-1 max-w-xl divide-y">
						{outcome.debts.map((debt) => (
							<div
								className="flex min-w-0 flex-wrap justify-between gap-x-4 gap-y-1 py-2.5"
								key={`${debt.from.id}-${debt.to.id}`}
							>
								<dt className="min-w-0 [overflow-wrap:anywhere]">
									{debtLabel(debt, currentParticipantId)}
								</dt>
								<dd className="ml-auto font-semibold [overflow-wrap:anywhere]">
									{formatMoney(debt.resultingMinor, currency)}
								</dd>
							</div>
						))}
					</dl>
				</div>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Link
					className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-5 text-sm font-semibold"
					href={`/expenses/${expenseId}`}
				>
					Ver gasto
				</Link>
				<Link
					className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center rounded-full px-4 text-sm font-semibold"
					href="/"
				>
					Ir a mi resumen
				</Link>
			</div>
		</section>
	);
}
