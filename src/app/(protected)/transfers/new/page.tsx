import type { Metadata } from "next";
import { CheckCircle2, ChevronRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { UnsupportedCurrencyNotice } from "@/components/transfers/notice";
import { TransferForm } from "@/components/transfers/transfer-form";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findBankTransferDetails } from "@/lib/db/bank-accounts";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { findUnappliedMoney } from "@/lib/db/transfer-history";
import { previewActorBulkPayment } from "@/lib/services/bulk-payments";
import type { SessionActor } from "@/lib/types/actor";
import { santiagoDate } from "@/lib/util/calendar";
import { expenseCountLabel, formatMoney } from "@/lib/util/format";

export const metadata: Metadata = { title: "Registrar transferencia" };

async function RecipientChoice({ actor }: { actor: SessionActor }) {
	const summary = await getDashboardSummary({
		currentParticipantId: actor.participantId,
		householdId: actor.householdId,
	});
	if (summary.err) throw new Error("Could not load debts.");
	const debts = summary.val.debtsByParticipant.filter(
		({ amountOwedMinor, unsupportedCurrency }) => amountOwedMinor > 0 && !unsupportedCurrency,
	);
	const blocked = summary.val.debtsByParticipant.some((debt) => debt.unsupportedCurrency);
	if (!debts.length) {
		if (blocked) return <UnsupportedCurrencyNotice />;
		return (
			<EmptyState
				description="Cuando tengas gastos pendientes con alguien, podrás registrar aquí lo que le transferiste."
				icon={CheckCircle2}
				title="No le debes a nadie"
			/>
		);
	}
	return (
		<section aria-labelledby="transfer-recipient">
			{blocked ? (
				<div className="mb-5">
					<UnsupportedCurrencyNotice />
				</div>
			) : null}
			<h2 className="font-display text-2xl font-semibold" id="transfer-recipient">
				¿A quién le transferiste?
			</h2>
			<ul className="border-line divide-line bg-paper mt-5 divide-y overflow-hidden rounded-3xl border">
				{debts.map(({ amountOwedExpenseCount, amountOwedMinor, participant }) => (
					<li key={participant.id}>
						<Link
							className="hover:bg-paper-strong/70 focus-visible:outline-ink grid min-h-18 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 px-5 py-4 transition focus-visible:outline-2 focus-visible:-outline-offset-2"
							href={`/transfers/new?to=${encodeURIComponent(participant.id)}`}
						>
							<span className="min-w-0">
								<span className="block font-semibold [overflow-wrap:anywhere]">
									{participant.name}
								</span>
								<span className="text-ink-muted block text-xs leading-5">
									{expenseCountLabel(amountOwedExpenseCount)}
								</span>
							</span>
							<span className="font-semibold tabular-nums">{formatMoney(amountOwedMinor)}</span>
							<ChevronRight aria-hidden className="text-ink-faint" size={18} />
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}

async function TransferTo({ actor, recipientId }: { actor: SessionActor; recipientId: string }) {
	const [debt, bankTransferDetails, unapplied] = await Promise.all([
		previewActorBulkPayment(recipientId, actor),
		findBankTransferDetails(actor.householdId, recipientId),
		findUnappliedMoney(actor),
	]);
	if (debt.err || bankTransferDetails.err || unapplied.err) throw new Error("Could not load debt.");
	if (debt.val.kind === "unsupported_currency") return <UnsupportedCurrencyNotice />;
	if (debt.val.kind !== "preview") notFound();
	const { obligations, paidToParticipant } = debt.val.preview;
	if (!obligations.length) {
		return (
			<EmptyState
				action={
					<Link
						className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-5 text-sm font-semibold"
						href="/transfers"
					>
						Ver transferencias
					</Link>
				}
				description="Si ya registraste lo que transferiste, lo encuentras en tus transferencias."
				icon={CheckCircle2}
				title={`No le debes nada a ${paidToParticipant.name}`}
			/>
		);
	}
	return (
		<section className="border-line bg-paper shadow-card min-w-0 rounded-[1.75rem] border p-5 sm:p-8">
			<TransferForm
				bankTransferDetails={bankTransferDetails.val}
				expenses={obligations.toReversed()}
				key={paidToParticipant.id}
				recipient={{ id: paidToParticipant.id, name: paidToParticipant.name }}
				today={santiagoDate()}
				unapplied={unapplied.val[paidToParticipant.id] ?? null}
			/>
		</section>
	);
}

export default async function NewTransferPage({
	searchParams,
}: {
	searchParams: Promise<{ to?: string | string[] }>;
}) {
	const { actor } = await requireHouseholdPage();
	const { to } = await searchParams;
	const recipientId = typeof to === "string" && to ? to : null;
	return (
		<main className="mx-auto max-w-3xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href={recipientId ? "/" : "/transfers"}
			>
				{recipientId ? "← Volver al resumen" : "← Transferencias"}
			</Link>
			<header className="mt-4 mb-7">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em]">
					Registrar transferencia
				</h1>
				<p className="text-ink-muted mt-3 max-w-xl text-sm leading-6">
					Anota dinero que ya transferiste. Puede ser cualquier monto, aunque no cubra toda la
					deuda. Depto no mueve dinero.
				</p>
			</header>
			{recipientId ? (
				<TransferTo actor={actor} recipientId={recipientId} />
			) : (
				<RecipientChoice actor={actor} />
			)}
		</main>
	);
}
