import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { agreementStatus } from "@/components/settlements/agreement-history";
import { requireHouseholdPage } from "@/lib/auth/page";
import { findAgreement } from "@/lib/db/settlements";
import { formatDateTime, formatExpenseDate, formatMoney } from "@/lib/util/format";

export const metadata: Metadata = { title: "Detalle del acuerdo" };

export default async function AgreementPage({ params }: { params: Promise<{ id: string }> }) {
	const { actor } = await requireHouseholdPage();
	const { id } = await params;
	const result = await findAgreement(actor, id);
	if (result.err) throw new Error("Could not read agreement");
	if (!result.val) notFound();
	const { agreement: a, names, participants, lines } = result.val;
	const who = (person: string) => names.get(person) ?? "Exintegrante";
	const reversal = a.kind === "reversal";
	const related = a.reversesId ?? a.reversalId;
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-3xl px-4 py-6 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 lg:px-10"
		>
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href="/settlements#agreements"
			>
				<ArrowLeft aria-hidden size={16} /> Tus acuerdos
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-tight">
				{agreementStatus(a)}
			</h1>
			<p className="text-ink-muted mt-3">
				{who(a.proposedBy)} propuso {reversal ? "deshacer la compensación" : "compensar las deudas"}{" "}
				el {formatDateTime(a.proposedAt)}
			</p>
			<p className="mt-4 font-semibold tabular-nums">
				{formatMoney(a.amountMinor)} por deuda · Sin transferencia de dinero
			</p>
			{a.appliedAt ? (
				<p>
					{reversal ? "Las deudas volvieron a aumentar" : "Se descontó el monto de cada deuda"} el{" "}
					{formatDateTime(a.appliedAt)}
				</p>
			) : (
				<p>
					{a.closedAt && a.closedBy && (
						<span className="block">
							{who(a.closedBy)} cerró la propuesta el {formatDateTime(a.closedAt)}
						</span>
					)}
					Esta propuesta no cambió ningún saldo.
				</p>
			)}
			{a.reversedAt && (
				<p>
					Los pagos reales se conservaron al revertir el acuerdo el {formatDateTime(a.reversedAt)}
				</p>
			)}
			{related && (
				<Link
					href={`/settlements/${encodeURIComponent(related)}`}
					className="text-accent-strong inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
				>
					{reversal ? "Ver compensación original" : "Ver solicitud de reversa"}
				</Link>
			)}
			<h2 className="font-display mt-7 text-2xl font-semibold">Deudas de la propuesta original</h2>
			<p className="text-ink-muted">
				Montos revisados en ese momento, antes y después del descuento.
			</p>
			<ol className="divide-line mt-2 divide-y">
				{lines.map((l) => (
					<li
						key={l.shareId}
						className="grid items-baseline gap-x-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto]"
					>
						<div className="min-w-0">
							<p className="font-semibold">
								{who(l.debtorId)} le debía a {who(l.creditorId)}
							</p>
							<Link
								className="text-accent-strong underline underline-offset-4"
								prefetch={false}
								href={`/expenses/${encodeURIComponent(l.expenseId)}${l.deletedAt ? "/history" : ""}`}
							>
								{l.expenseName}
							</Link>
							<span className="text-ink-muted"> · {formatExpenseDate(l.expenseDate)}</span>
						</div>
						<p className="font-semibold tabular-nums">
							De {formatMoney(l.owedMinor)} a {formatMoney(l.owedMinor - l.amountMinor)}
						</p>
					</li>
				))}
			</ol>
			<h2 className="font-display mt-7 text-2xl font-semibold">Respuestas</h2>
			<ul className="divide-line mt-2 divide-y">
				{participants.map((p) => (
					<li key={p.participantId} className="flex flex-wrap justify-between gap-x-5 py-3">
						<span>{who(p.participantId)}</span>
						<span className="text-ink-muted">
							{p.agreedAt
								? `Aceptó el ${formatDateTime(p.agreedAt)}`
								: a.closedBy === p.participantId && a.closeReason === "declined"
									? "Rechazó"
									: "Sin respuesta"}
						</span>
					</li>
				))}
			</ul>
		</HouseholdMain>
	);
}
