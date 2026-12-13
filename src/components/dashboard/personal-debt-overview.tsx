"use client";

import { ArrowDownLeft, ArrowUpRight, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BulkPaymentDialog } from "@/components/dashboard/bulk-payment-dialog";
import { UnappliedMoneyNotice } from "@/components/transfers/notice";
import { Button } from "@/components/ui/button";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import type { BulkPaymentResponse } from "@/lib/types/bulk-payment";
import type { PersonalDebtByParticipant } from "@/lib/types/dashboard";
import type { BankTransferDetails } from "@/lib/types/bank-account";
import type { UnappliedMoney } from "@/lib/types/transfer";
import { expenseCountLabel, formatMoney } from "@/lib/util/format";

function DebtAmounts({ debt }: { debt: PersonalDebtByParticipant }) {
	return (
		<div className="grid max-w-full min-w-0 gap-1.5 text-left sm:shrink-0 sm:text-right">
			{debt.amountOwedMinor ? (
				<div>
					<p className="text-pending-strong flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold [overflow-wrap:anywhere] sm:justify-end">
						<ArrowUpRight aria-hidden className="shrink-0" size={13} /> Debes{" "}
						{formatMoney(debt.amountOwedMinor)}
					</p>
					<p className="text-ink-faint mt-0.5 text-[0.7rem]">
						{expenseCountLabel(debt.amountOwedExpenseCount)} pendiente
						{debt.amountOwedExpenseCount === 1 ? "" : "s"}
					</p>
				</div>
			) : null}
			{debt.amountDueToMeMinor ? (
				<p className="text-positive-strong flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold [overflow-wrap:anywhere] sm:justify-end">
					<ArrowDownLeft aria-hidden className="shrink-0" size={13} /> Te debe{" "}
					{formatMoney(debt.amountDueToMeMinor)}
				</p>
			) : null}
		</div>
	);
}

interface PersonalDebtOverviewProps {
	bankTransferDetailsByParticipantId?: Record<string, BankTransferDetails>;
	debts: PersonalDebtByParticipant[];
	/** Transfers the person made whose money is not paying an existing expense. */
	openTransferCount?: number;
	/** Money already sent that pays nothing, by recipient. */
	unappliedByParticipantId?: Record<string, UnappliedMoney>;
}

export function PersonalDebtOverview({
	bankTransferDetailsByParticipantId = {},
	debts,
	openTransferCount = 0,
	unappliedByParticipantId = {},
}: PersonalDebtOverviewProps) {
	const router = useRouter();
	const [selectedDebt, setSelectedDebt] = useState<PersonalDebtByParticipant | null>(null);
	const trigger = useConfirmationGesture();
	const [success, setSuccess] = useState("");

	function showPaid(payment: BulkPaymentResponse) {
		// An older confirmation could add up two currencies, even if only pesos remain.
		const { unsupportedCurrency } = payment;
		const paidExpenses = expenseCountLabel(payment.paidExpenseCount);
		const { name } = payment.paidToParticipant;
		const summary = unsupportedCurrency
			? `${paidExpenses} a ${name}. Puede incluir gastos en otra moneda. No podemos confirmar el total en pesos.`
			: `${paidExpenses} por ${formatMoney(payment.amountPaidMinor)} a ${name}.`;
		const unknown =
			payment.evidence !== "reconstructed_unverified"
				? ""
				: unsupportedCurrency
					? " Solo conservamos el registro de una parte. No sabemos qué pasó con el resto."
					: ` Solo conservamos el registro de ${formatMoney(payment.recordedMinor)}. No sabemos qué pasó con el resto.`;
		const since = payment.voidedAt
			? " Después se anuló."
			: payment.unappliedMinor
				? unsupportedCurrency
					? " Hay dinero de ese pago sin aplicar."
					: ` Quedan ${formatMoney(payment.unappliedMinor)} de ese pago sin aplicar.`
				: "";
		const held = payment.heldMinor
			? unsupportedCurrency
				? " Hay dinero reservado para gastos eliminados."
				: ` Hay ${formatMoney(payment.heldMinor)} reservados para gastos eliminados.`
			: "";
		setSuccess(
			payment.replayed
				? `Este pago ya estaba registrado ${payment.proofAttached ? "con" : "sin"} comprobante: ${summary}${unknown}${since}${held} El reintento no modificó los comprobantes. Revisa el pago en Transferencias.`
				: `Pago registrado: ${summary}`,
		);
		setSelectedDebt(null);
		router.refresh();
	}

	return (
		<section className="border-line bg-paper mt-4 max-w-full min-w-0 overflow-hidden rounded-3xl border">
			<header className="border-line flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-5 py-4 sm:px-6">
				<div className="min-w-0">
					<h2 className="font-display text-2xl font-semibold">Deudas por persona</h2>
					<p className="text-ink-muted mt-1 text-sm">Tus saldos activos, de mayor a menor.</p>
				</div>
				<Link
					className="text-accent-strong inline-flex min-h-11 items-center text-sm font-semibold"
					href={openTransferCount ? "/transfers?filter=open" : "/transfers"}
				>
					{openTransferCount
						? `Transferencias (${openTransferCount} por resolver)`
						: "Ver transferencias"}
				</Link>
			</header>
			{success ? (
				<p
					className="border-positive/15 bg-positive/8 text-positive-strong flex min-w-0 items-center gap-2 border-b px-5 py-3 text-sm [overflow-wrap:anywhere] sm:px-6"
					role="status"
				>
					<CheckCircle2 aria-hidden className="shrink-0" size={16} /> {success}
				</p>
			) : null}
			{debts.length ? (
				<ul
					aria-label="Resumen de deudas por persona"
					className="divide-line max-h-[32rem] [scrollbar-gutter:stable] divide-y overflow-y-auto overscroll-contain"
				>
					{debts.map((debt) => (
						<li className="grid min-w-0 gap-3 px-5 py-4 sm:px-6" key={debt.participant.id}>
							<div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
								<div className="flex min-w-0 items-center gap-3">
									<span
										aria-hidden
										className="bg-paper-strong text-ink-muted grid size-9 shrink-0 place-items-center rounded-full text-sm font-bold uppercase"
									>
										{debt.participant.name.slice(0, 1)}
									</span>
									<p className="min-w-0 font-semibold [overflow-wrap:anywhere]">
										{debt.participant.name}
									</p>
								</div>
								{debt.unsupportedCurrency ? (
									<div className="grid gap-1 sm:justify-items-end">
										{debt.amountOwedMinor || debt.amountDueToMeMinor ? (
											<DebtAmounts debt={debt} />
										) : null}
										<p className="text-warning-strong text-sm">
											Hay deudas en otra moneda. No se incluyen en los montos en pesos.
										</p>
									</div>
								) : (
									<DebtAmounts debt={debt} />
								)}
							</div>
							{!debt.unsupportedCurrency &&
							debt.amountOwedMinor &&
							unappliedByParticipantId[debt.participant.id] ? (
								<UnappliedMoneyNotice
									money={unappliedByParticipantId[debt.participant.id]}
									recipientName={debt.participant.name}
								/>
							) : null}
							{!debt.unsupportedCurrency && debt.amountOwedMinor ? (
								<div className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
									<Link
										aria-label={`Registrar otro monto a ${debt.participant.name}`}
										className="border-line-strong hover:border-ink/40 hover:bg-paper-strong focus-visible:outline-ink inline-flex min-h-11 items-center justify-center rounded-3xl border px-3 py-1 text-center transition focus-visible:outline-2 focus-visible:outline-offset-2 sm:px-5"
										href={`/transfers/new?to=${encodeURIComponent(debt.participant.id)}`}
									>
										Registrar otro monto
									</Link>
									<Button
										aria-label={`Registrar pago total a ${debt.participant.name}: ${formatMoney(debt.amountOwedMinor)}`}
										className="rounded-3xl px-3 py-1 sm:px-5"
										onClick={(event) => {
											trigger.remember(event);
											setSelectedDebt(debt);
										}}
										variant="secondary"
									>
										Registrar pago total
									</Button>
								</div>
							) : null}
						</li>
					))}
				</ul>
			) : (
				<div className="text-ink-muted flex items-center gap-3 px-5 py-6 text-sm sm:px-6">
					<span className="bg-positive/10 text-positive-strong grid size-9 place-items-center rounded-full">
						<CheckCircle2 aria-hidden size={17} />
					</span>
					No hay deudas activas con otras personas.
				</div>
			)}

			{selectedDebt ? (
				<ReviewTaps value={trigger.lastTap}>
					<BulkPaymentDialog
						bankTransferDetails={
							bankTransferDetailsByParticipantId[selectedDebt.participant.id] ?? null
						}
						debt={selectedDebt}
						onClose={() => setSelectedDebt(null)}
						onPaid={showPaid}
						expectedUnapplied={unappliedByParticipantId[selectedDebt.participant.id]}
					/>
				</ReviewTaps>
			) : null}
		</section>
	);
}
