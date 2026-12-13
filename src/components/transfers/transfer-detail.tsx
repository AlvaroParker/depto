"use client";

import { CheckCircle2, ChevronDown, Info } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import {
	HeldMoneyNotice,
	Notice,
	priorReleaseWarning,
	UnsupportedCurrencyNotice,
} from "@/components/transfers/notice";
import { ReleaseDialog, VoidDialog } from "@/components/transfers/transfer-corrections";
import { TransferProofs } from "@/components/transfers/transfer-proofs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import type { TransferAllocation, TransferDetail } from "@/lib/types/transfer";
import { cn } from "@/lib/util/cn";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";
import { withoutDepartureNote } from "@/lib/util/participant-names";

const ORIGINS: Record<TransferDetail["source"], string> = {
	bulk: "Pago total de lo que se debía",
	exact: "Transferencia por un monto exacto",
	initial: "Pago anotado al crear el gasto",
	mark: "Pago marcado en un gasto",
};

const RELEASES: Record<NonNullable<TransferAllocation["releaseReason"]>, string> = {
	expense_edited: "Se editó el gasto",
	released: "Se dejó de aplicar a este gasto",
	reopened: "Se marcó como pendiente",
	voided: "Se anuló la transferencia",
};

interface TransferDetailViewProps {
	initialStatus: { message: string; informational?: boolean } | null;
	/** Whether the person looking made the transfer. The recipient can only read it. */
	sent: boolean;
	transfer: TransferDetail;
}

/** Where the money of one transfer is now, where it was before, and how to correct it. */
export function TransferDetailView({ initialStatus, sent, transfer }: TransferDetailViewProps) {
	const router = useRouter();
	// An object, so that doing the same thing twice is announced twice.
	const [status, setStatus] = useState(initialStatus);
	const StatusIcon = status?.informational ? Info : CheckCircle2;
	const statusRef = useRef<HTMLParagraphElement>(null);
	const gesture = useConfirmationGesture();
	const [correction, setCorrection] = useState<{ action: number | "void"; review: string } | null>(
		null,
	);
	const [refreshing, startRefresh] = useTransition();
	const { allocations, creditor, debtor, heldMinor, shares, unappliedMinor, userNames } = transfer;
	const counterparty = sent ? creditor : debtor;
	const name = counterparty.member ? counterparty.name : withoutDepartureNote(counterparty.name);
	const voided = transfer.voidedAt !== null;
	const active = allocations.filter(({ releasedAt }) => !releasedAt);
	const missingBalance = active.some(({ shareId }) => !shares[shareId]);
	const released = allocations.filter(({ releasedAt }) => releasedAt);
	const { unsupportedCurrency } = transfer;
	// Older payments may have lost part of their record. Without pesos there is no total to compare.
	const originalMinor = unsupportedCurrency ? undefined : transfer.originalAmountMinor;
	const recorded = formatMoney(transfer.amountMinor);
	const total = unsupportedCurrency
		? "Otra moneda"
		: formatMoney(originalMinor ?? transfer.amountMinor);
	// A refresh can change the expenses an open confirmation would make pending.
	// A new proof or a changed description leaves the reviewed debts alone.
	const review = JSON.stringify([
		transfer.id,
		voided,
		unsupportedCurrency,
		unappliedMinor,
		active.map(({ id, shareId, held }) => [
			id,
			held,
			shares[shareId]?.remainingMinor,
			shares[shareId]?.reimbursedMinor,
		]),
	]);
	if (correction && correction.review !== review) {
		setCorrection(null);
		setStatus({
			message: "La transferencia cambió. Revisa los saldos antes de confirmar.",
			informational: true,
		});
	}

	// The message is about what just happened, so opening this address again must not repeat it.
	useEffect(() => {
		if (initialStatus) window.history.replaceState(null, "", window.location.pathname);
	}, [initialStatus]);

	// A correction removes the button that started it, so the focus moves to its result.
	useEffect(() => {
		if (!status) return;
		statusRef.current?.focus({ preventScroll: true });
		statusRef.current?.scrollIntoView({ block: "center" });
	}, [status]);

	const refresh = () => startRefresh(() => router.refresh());

	function finish(message: string) {
		setCorrection(null);
		setStatus({ message });
		refresh();
	}

	return (
		<div aria-busy={refreshing}>
			<header className="mt-4 min-w-0">
				<h1 className="[overflow-wrap:anywhere]">
					<span className="text-ink-muted block text-base font-normal">
						{sent ? `Transferiste a ${name}` : `${name} te transfirió`}
					</span>
					<span
						className={cn(
							"font-display mt-1 block text-5xl font-semibold tracking-[-0.03em] tabular-nums",
							voided && "text-ink-faint line-through",
						)}
					>
						{originalMinor === null ? <span className="text-2xl">Al menos </span> : null}
						{total}
					</span>
				</h1>
				<p className="text-ink-muted mt-3 text-sm leading-6 [overflow-wrap:anywhere]">
					{transfer.paidOn ? `Hecha el ${formatExpenseDate(transfer.paidOn)}` : "Sin fecha de pago"}
					{" · "}Registrada el {formatDateTime(transfer.recordedAt)}
					{userNames[transfer.recordedByUserId] &&
					userNames[transfer.recordedByUserId] !== debtor.name
						? ` por ${userNames[transfer.recordedByUserId]}`
						: ""}
				</p>
				{originalMinor === undefined || originalMinor === transfer.amountMinor ? null : (
					<p className="text-ink-muted mt-2 max-w-xl text-sm leading-6">
						{originalMinor === null
							? `No conservamos el monto original de este pago. Solo tenemos registro de ${recorded}, pero pudo ser mayor.`
							: `Este pago se confirmó por ${total}, pero solo conservamos el registro de ${recorded}. No sabemos qué pasó con el resto, así que no se puede aplicar a ningún gasto.`}
					</p>
				)}
				{counterparty.member ? null : <Badge className="mt-3">{name} ya no está en el hogar</Badge>}
			</header>

			{status ? (
				<p
					className={cn(
						"mt-5 flex items-start gap-2 rounded-2xl border px-4 py-3 text-sm leading-5 [overflow-wrap:anywhere] outline-none",
						status.informational
							? "border-line bg-paper text-ink"
							: "border-positive/20 bg-positive/8 text-positive-strong",
					)}
					ref={statusRef}
					role="status"
					tabIndex={-1}
				>
					<StatusIcon aria-hidden className="mt-0.5 shrink-0" size={16} /> {status.message}
				</p>
			) : null}

			<div className="mt-5 grid gap-3 empty:hidden">
				{unsupportedCurrency ? <UnsupportedCurrencyNotice /> : null}
				{voided ? (
					<Notice>
						<p>
							<strong>Anulada.</strong>{" "}
							{userNames[transfer.voidedByUserId ?? ""] ?? "Alguien que ya no está"} indicó el{" "}
							{formatDateTime(transfer.voidedAt!)} que esta transferencia no se hizo. No paga ningún
							gasto. El registro y sus comprobantes se conservan como antecedente.
						</p>
					</Notice>
				) : null}
				{!unsupportedCurrency && !voided && unappliedMinor ? (
					<Notice>
						<p>
							<strong className="tabular-nums">{formatMoney(unappliedMinor)}</strong> de esta
							transferencia no {unappliedMinor === 1 ? "paga" : "pagan"} ningún gasto, así que no
							rebajan la deuda.{" "}
							{sent
								? (priorReleaseWarning(released) ??
									"Puedes aplicarlos a otros gastos con esta persona.")
								: `Solo ${debtor.name} puede aplicarlos.`}
						</p>
						{sent ? (
							<Link
								className="bg-ink text-paper hover:bg-ink/85 focus-visible:outline-ink mt-3 inline-flex min-h-11 items-center rounded-full px-5 font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2"
								href={`/transfers/${encodeURIComponent(transfer.id)}/apply`}
							>
								Aplicar a gastos
							</Link>
						) : null}
					</Notice>
				) : null}
				{!unsupportedCurrency && heldMinor ? (
					<HeldMoneyNotice
						amountMinor={heldMinor}
						expenseNames={active.filter(({ held }) => held).map(({ expenseName }) => expenseName)}
						sent={sent}
					/>
				) : null}
			</div>

			<div className="border-line bg-paper mt-5 min-w-0 rounded-[1.75rem] border px-5 sm:px-8">
				<section aria-labelledby="transfer-pays" className="py-6">
					<h2 className="font-display text-2xl font-semibold" id="transfer-pays">
						Qué paga
					</h2>
					{missingBalance && !unsupportedCurrency ? (
						<div className="mt-2 text-sm leading-6" role="alert">
							No pudimos comprobar todos los saldos. Actualiza antes de corregir la transferencia.
							<Button disabled={refreshing} onClick={refresh} variant="ghost">
								Actualizar saldos
							</Button>
						</div>
					) : null}
					{active.length ? (
						<ul className="divide-line mt-2 divide-y">
							{active.map((allocation) => {
								const share = shares[allocation.shareId];
								const reassigned = allocation.appliedAt
									? `Reasignado el ${formatDateTime(allocation.appliedAt)}`
									: null;
								return (
									<li
										className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 py-3"
										key={allocation.id}
									>
										<div className="min-w-0">
											{allocation.held ? (
												<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
													{allocation.expenseName}
												</p>
											) : (
												<Link
													className="decoration-line-strong hover:decoration-ink text-sm leading-5 font-medium [overflow-wrap:anywhere] underline underline-offset-4"
													href={`/expenses/${encodeURIComponent(allocation.expenseId)}`}
												>
													{allocation.expenseName}
												</Link>
											)}
											<p className="text-ink-muted mt-1 text-xs leading-5 tabular-nums">
												{share ? formatExpenseDate(share.expenseDate) : null}
												{allocation.held
													? " · Gasto eliminado"
													: unsupportedCurrency || !share
														? null
														: share.remainingMinor
															? ` · Quedan ${formatMoney(share.remainingMinor)} por pagar`
															: " · Pagado por completo"}
											</p>
											{reassigned ? (
												<p className="text-ink-muted text-xs leading-5 tabular-nums">
													{reassigned}
												</p>
											) : null}
											{share &&
											!allocation.held &&
											!allocation.appliedAt &&
											transfer.paidOn &&
											share.expenseDate > transfer.paidOn ? (
												<p className="text-ink-muted text-xs leading-5">
													Compra posterior a la transferencia. La deuda baja desde el día de la
													compra.
												</p>
											) : null}
										</div>
										<p className="text-right text-sm leading-5 font-semibold tabular-nums">
											{unsupportedCurrency ? null : formatMoney(allocation.amountMinor)}
										</p>
										{sent && share && !unsupportedCurrency && !allocation.held ? (
											<Button
												aria-label={`Dejar de aplicar a ${allocation.expenseName}, ${formatExpenseDate(share.expenseDate)}, ${formatMoney(allocation.amountMinor)}${reassigned ? ` · ${reassigned}` : ""}`}
												className="col-span-2 -mb-1 -ml-3 justify-self-start px-3"
												disabled={refreshing}
												onClick={(event) => {
													gesture.remember(event);
													setCorrection({ action: allocation.id, review });
												}}
												variant="ghost"
											>
												<span className="decoration-line-strong text-sm underline underline-offset-4">
													Dejar de aplicar
												</span>
											</Button>
										) : null}
									</li>
								);
							})}
						</ul>
					) : (
						<p className="text-ink-muted mt-2 text-sm leading-6">Ahora no paga ningún gasto.</p>
					)}
					{released.length ? (
						<details className="group border-line mt-2 border-t">
							<summary className="text-ink-muted hover:text-ink flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
								<ChevronDown
									aria-hidden
									className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
									size={16}
								/>
								Lo que pagó antes ({released.length})
							</summary>
							<ul className="divide-line divide-y">
								{released.map((allocation) => (
									<li
										className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-3"
										key={allocation.id}
									>
										<div className="min-w-0">
											<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
												{allocation.expenseName}
											</p>
											<p className="text-ink-muted text-xs leading-5 [overflow-wrap:anywhere]">
												{allocation.releaseReason
													? RELEASES[allocation.releaseReason]
													: "No quedó registrado el motivo"}
												{" · "}
												{formatDateTime(allocation.releasedAt!)}
												{userNames[allocation.releasedByUserId ?? ""]
													? ` · ${userNames[allocation.releasedByUserId!]}`
													: ""}
											</p>
										</div>
										<p className="text-ink-muted text-right text-sm leading-5 tabular-nums">
											{unsupportedCurrency ? null : formatMoney(allocation.amountMinor)}
										</p>
									</li>
								))}
							</ul>
						</details>
					) : null}
				</section>
				<TransferProofs
					canAdd={sent && !voided && !unsupportedCurrency}
					onAdded={() => finish("Comprobante guardado.")}
					transfer={transfer}
				/>
				{sent && !voided && !unsupportedCurrency && !missingBalance ? (
					<section aria-labelledby="transfer-void" className="border-line border-t py-6">
						<h2 className="text-sm font-semibold" id="transfer-void">
							¿La registraste por error?
						</h2>
						<p className="text-ink-muted mt-1 text-sm leading-6">
							{heldMinor
								? "No puedes anularla mientras un gasto eliminado retenga parte del dinero. Primero hay que restaurar ese gasto."
								: "Anúlala si el dinero nunca se movió. Verás qué vuelves a deber antes de confirmar."}
						</p>
						{heldMinor ? null : (
							<Button
								className="text-danger-strong mt-3"
								disabled={refreshing}
								onClick={(event) => {
									gesture.remember(event);
									setCorrection({ action: "void", review });
								}}
								variant="secondary"
							>
								Anular transferencia
							</Button>
						)}
					</section>
				) : null}
			</div>

			<p className="text-ink-muted mt-5 flex items-start gap-2 text-xs leading-5">
				<Info aria-hidden className="mt-0.5 shrink-0" size={14} />
				<span>
					{ORIGINS[transfer.source]}.
					{transfer.evidence === "recorded"
						? null
						: " Es anterior al historial de transferencias, así que la reconstruimos a partir de los pagos que ya estaban registrados."}
					{transfer.evidence === "reconstructed_unverified" && unsupportedCurrency
						? " El pago original pudo cubrir más de lo que se ve aquí."
						: null}
				</span>
			</p>

			<ReviewTaps.Provider value={gesture.lastTap}>
				<ReleaseDialog
					allocation={
						unsupportedCurrency
							? null
							: (active.find(({ id }) => id === correction?.action) ?? null)
					}
					key={correction?.action ?? "closed"}
					onChanged={refresh}
					onClose={() => setCorrection(null)}
					onDone={finish}
					transfer={transfer}
				/>
				<VoidDialog
					key={correction?.action === "void" ? "voiding" : "idle"}
					onChanged={refresh}
					onClose={() => setCorrection(null)}
					onDone={finish}
					open={
						correction?.action === "void" &&
						!voided &&
						!heldMinor &&
						!unsupportedCurrency &&
						!missingBalance
					}
					transfer={transfer}
				/>
			</ReviewTaps.Provider>
		</div>
	);
}
