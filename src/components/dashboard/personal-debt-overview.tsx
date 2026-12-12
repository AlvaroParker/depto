"use client";

import { ArrowDownLeft, ArrowUpRight, CheckCircle2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BulkPaymentDialog } from "@/components/dashboard/bulk-payment-dialog";
import { Button } from "@/components/ui/button";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import type { BulkPaymentResponse } from "@/lib/types/bulk-payment";
import type { PersonalDebtByParticipant } from "@/lib/types/dashboard";
import type { BankTransferDetails } from "@/lib/types/bank-account";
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
}

export function PersonalDebtOverview({
	bankTransferDetailsByParticipantId = {},
	debts,
}: PersonalDebtOverviewProps) {
	const router = useRouter();
	const [selectedDebt, setSelectedDebt] = useState<PersonalDebtByParticipant | null>(null);
	const trigger = useConfirmationGesture();
	const [success, setSuccess] = useState("");

	function showPaid(payment: BulkPaymentResponse) {
		const summary = `${expenseCountLabel(payment.paidExpenseCount)} por ${formatMoney(payment.amountPaidMinor)} a ${payment.paidToParticipant.name}.`;
		const unknown =
			payment.evidence === "reconstructed_unverified"
				? ` Solo conservamos el registro de ${formatMoney(payment.recordedMinor)}. No sabemos qué pasó con el resto.`
				: "";
		const since = payment.voidedAt
			? " Después se anuló."
			: payment.unappliedMinor
				? ` Después se reabrieron gastos, y ${formatMoney(payment.unappliedMinor)} de ese pago ya no cubren ninguno.`
				: "";
		setSuccess(
			payment.replayed
				? `Este pago ya estaba registrado ${payment.proofAttached ? "con" : "sin"} comprobante: ${summary}${unknown}${since} El reintento no modificó los comprobantes. Puedes revisarlos o cambiarlos en cada gasto.`
				: `Pago registrado: ${summary}`,
		);
		setSelectedDebt(null);
		router.refresh();
	}

	return (
		<section className="border-line bg-paper mt-4 max-w-full min-w-0 overflow-hidden rounded-3xl border">
			<header className="border-line border-b px-5 py-4 sm:px-6">
				<h2 className="font-display text-2xl font-semibold">Deudas por persona</h2>
				<p className="text-ink-muted mt-1 text-sm">Tus saldos activos, de mayor a menor.</p>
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
					className="divide-line max-h-80 [scrollbar-gutter:stable] divide-y overflow-y-auto overscroll-contain"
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
								<DebtAmounts debt={debt} />
							</div>
							{debt.amountOwedMinor ? (
								<div className="flex justify-end">
									<Button
										aria-label={`Registrar pago total a ${debt.participant.name}: ${formatMoney(debt.amountOwedMinor)}`}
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
					/>
				</ReviewTaps>
			) : null}
		</section>
	);
}
