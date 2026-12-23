import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { SettlementSimulationView } from "@/components/settlements/settlement-simulation";
import { AgreementHistory } from "@/components/settlements/agreement-history";
import { StatementContents } from "@/components/statements/statement-position";
import { requireHouseholdPage } from "@/lib/auth/page";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";

export const metadata: Metadata = { title: "Simplificar deudas" };

export default async function SettlementsPage() {
	const { actor } = await requireHouseholdPage();
	const result = await getSettlementSimulation(actor);
	if (result.err) throw new Error("Could not load settlement simulation.");
	if (!result.val) redirect("/households");
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-3xl px-4 pt-3 pb-10 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 sm:pt-6 lg:px-10 max-lg:[&_a]:scroll-mb-28 max-lg:[&_summary]:scroll-mb-28"
		>
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href="/"
			>
				<ArrowLeft aria-hidden size={16} />
				Resumen
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
				Simplificar deudas
			</h1>
			<p className="text-ink-muted mt-4 max-w-prose">
				Una simulación con las deudas pendientes de hoy en la casa. No registra pagos ni cambia lo
				que cada persona debe, salvo una compensación que acepten todas las personas involucradas.
			</p>
			<AgreementHistory agreements={result.val.agreements} />
			<StatementContents label="Detalle de la simulación">
				<SettlementSimulationView simulation={result.val} viewerId={actor.participantId} />
			</StatementContents>
		</HouseholdMain>
	);
}
