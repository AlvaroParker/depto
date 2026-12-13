import type { Metadata } from "next";
import { CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
	Notice,
	priorReleaseWarning,
	UnsupportedCurrencyNotice,
} from "@/components/transfers/notice";
import { TransferApplicationForm } from "@/components/transfers/transfer-application-form";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findTransferDetail } from "@/lib/db/transfer-history";
import { previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { formatMoney } from "@/lib/util/format";

export const metadata: Metadata = { title: "Aplicar dinero" };

export default async function ApplyTransferPage({ params }: { params: Promise<{ id: string }> }) {
	const { actor } = await requireHouseholdPage();
	const { id } = await params;
	const result = await findTransferDetail(actor, id);
	if (result.err) throw new Error("Could not load transfer.");
	const transfer = result.val;
	if (transfer?.debtorId !== actor.participantId) notFound();
	const href = `/transfers/${encodeURIComponent(id)}`;
	if (!transfer.unappliedMinor || transfer.unsupportedCurrency) redirect(href);
	const debt = await previewActorBulkPayment(transfer.creditorId, actor);
	if (debt.err) throw new Error("Could not load debt.");
	const expenses = debt.val.kind === "preview" ? debt.val.preview.obligations.toReversed() : [];
	const { name } = transfer.creditor;
	const warning = priorReleaseWarning(transfer.allocations);
	return (
		<main className="mx-auto max-w-3xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href={href}
			>
				← Volver a la transferencia
			</Link>
			<header className="mt-4 mb-7">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em]">
					Aplicar {formatMoney(transfer.unappliedMinor)}
				</h1>
				<p className="text-ink-muted mt-3 max-w-xl text-sm leading-6 [overflow-wrap:anywhere]">
					Esta transferencia a {name} ya está registrada. Aquí puedes elegir qué gastos paga.
				</p>
				{warning ? <Notice className="mt-4">{warning}</Notice> : null}
			</header>
			{debt.val.kind === "unsupported_currency" ? (
				<UnsupportedCurrencyNotice />
			) : expenses.length ? (
				<section className="border-line bg-paper shadow-card min-w-0 rounded-[1.75rem] border p-5 sm:p-8">
					<TransferApplicationForm
						expenses={expenses}
						recipientName={name}
						transferId={id}
						unappliedMinor={transfer.unappliedMinor}
					/>
				</section>
			) : (
				<EmptyState
					description={`El dinero queda guardado en esta transferencia. Podrás aplicarlo cuando vuelvas a deberle algo a ${name}.`}
					icon={CheckCircle2}
					title={`Ahora no le debes nada a ${name}`}
				/>
			)}
		</main>
	);
}
