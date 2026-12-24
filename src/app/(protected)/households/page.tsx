import type { Metadata } from "next";
import { FormerHouseholds } from "@/components/departures/former-households";
import { HouseholdChooser } from "@/components/households/household-chooser";
import { requireAccountPage } from "@/lib/auth/page";
import { listFormerHouseholds } from "@/lib/db/departures";
import { safeLocalPath } from "@/lib/util/request";

export const metadata: Metadata = { title: "Tus casas" };

interface HouseholdsPageProps {
	searchParams: Promise<{ next?: string | string[] }>;
}

export default async function HouseholdsPage({ searchParams }: HouseholdsPageProps) {
	const context = await requireAccountPage();
	const next = safeLocalPath((await searchParams).next);
	const former = await listFormerHouseholds(context.account.id);
	if (former.err) throw new Error("Could not load former households.");
	const memberships = context.kind === "no_household" ? [] : context.memberships;
	const currentHouseholdId = context.kind === "household" ? context.membership.householdId : null;
	return (
		<main className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11">
			<div className="mx-auto max-w-3xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Tus casas
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
					{memberships.length === 0
						? "Todavía no participas en ninguna casa."
						: context.kind === "household_required"
							? "¿En qué casa quieres trabajar?"
							: "Cada casa, con sus propias cuentas."}
				</h1>
				<p className="text-ink-muted mt-3 max-w-2xl text-sm leading-6">
					{memberships.length === 0
						? "Crea una casa para empezar a registrar gastos, o abre el enlace de invitación que te enviaron."
						: "Tus gastos, saldos y permisos son independientes en cada casa. Las aplicaciones conectadas siguen ligadas a la casa que elegiste al conectarlas."}
				</p>
				<HouseholdChooser
					currentHouseholdId={currentHouseholdId}
					memberships={memberships}
					next={next}
				/>
				<FormerHouseholds households={former.val} />
			</div>
		</main>
	);
}
