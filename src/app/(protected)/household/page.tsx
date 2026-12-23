import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, CalendarDays, Wallet } from "lucide-react";
import { HouseholdInformationDirectory } from "@/components/household/household-information-directory";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { listHouseholdInformation } from "@/lib/db/household-information";

export const metadata: Metadata = { title: "Casa" };

export default async function HouseholdPage() {
	const { actor } = await requireHouseholdPage();
	const result = await listHouseholdInformation(actor.householdId);
	if (result.err) throw new Error("Could not load household information.");

	return (
		<main className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11">
			<div className="mx-auto max-w-6xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Libreta del hogar
				</p>
				<h1 className="font-display mt-2 max-w-3xl text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
					Lo importante de la casa, siempre a mano.
				</h1>
				<p className="text-ink-muted mt-3 max-w-2xl text-sm leading-6">
					Números de cliente, proveedores, enlaces de pago y otras referencias útiles para el día a
					día.
				</p>
				<div className="mt-3 flex flex-wrap gap-x-7">
					<Link
						href="/household/bills"
						className="text-accent-strong inline-flex min-h-11 items-center gap-2 font-semibold hover:underline focus-visible:outline-offset-4"
					>
						<CalendarDays aria-hidden size={19} /> Cuentas del mes{" "}
						<ArrowRight aria-hidden size={17} />
					</Link>
					<Link
						href="/household/budgets"
						className="text-accent-strong inline-flex min-h-11 items-center gap-2 font-semibold hover:underline focus-visible:outline-offset-4"
					>
						<Wallet aria-hidden size={19} /> Presupuestos <ArrowRight aria-hidden size={17} />
					</Link>
				</div>
				<HouseholdInformationDirectory
					canManage={canManageHousehold(actor.householdRole)}
					initialItems={result.val}
				/>
			</div>
		</main>
	);
}
