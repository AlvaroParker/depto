import { ArrowLeft, ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { DepartureDayForm } from "@/components/departures/departure-day-form";
import { heading, panel } from "@/components/departures/parts";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { listDeparturePeople, listDepartures } from "@/lib/db/departures";
import { formatExpenseDate } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";

export const metadata: Metadata = { title: "Salidas de la casa" };

export default async function DeparturesPage() {
	const { actor } = await requireHouseholdPage();
	const [departures, people] = await Promise.all([
		listDepartures(actor.householdId),
		listDeparturePeople(actor.householdId),
	]);
	if (departures.err || people.err) throw new Error("Could not load departures.");
	const stated = new Set(
		departures.val.filter(({ returned }) => !returned).map(({ participantId }) => participantId),
	);
	const admin = canManageHousehold(actor.householdRole);
	const available = people.val
		.filter(({ id }) => !stated.has(id) && (admin || id === actor.participantId))
		// Your own departure is the likeliest one, so it starts selected.
		.sort((a, b) => Number(b.id === actor.participantId) - Number(a.id === actor.participantId));
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-4xl px-4 pt-3 pb-12 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 sm:pt-6 lg:px-10"
		>
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href="/settings"
			>
				<ArrowLeft aria-hidden size={16} /> Ajustes
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
				Salidas de la casa
			</h1>
			<p className="text-ink-muted mt-3 max-w-prose">
				El último día de una persona sirve para repartir las cuentas que faltan y dejar por escrito
				lo pendiente. No le quita el acceso ni cambia lo que ya está registrado.
			</p>
			{departures.val.length ? (
				<ul className="mt-6 grid gap-3">
					{departures.val.map(({ accessEndedAt, departureOn, id, participantId, returned }) => (
						<li key={id}>
							<Link
								className="border-line bg-paper hover:border-accent/35 focus-visible:outline-accent flex min-w-0 items-center gap-4 rounded-2xl border p-4 transition sm:px-6"
								href={`/departures/${encodeURIComponent(id)}`}
							>
								<span className="min-w-0 flex-1">
									<strong className="block text-base">
										{people.val.find((person) => person.id === participantId)?.name ?? "Alguien"}
										{participantId === actor.participantId ? " (tú)" : ""}
									</strong>
									<span className="text-ink-muted block">
										Último día: {formatExpenseDate(departureOn)} ·{" "}
										{returned
											? "Volvió a entrar"
											: accessEndedAt
												? `Sin acceso desde el ${formatExpenseDate(santiagoDay(accessEndedAt))}`
												: "Todavía tiene acceso"}
									</span>
								</span>
								<ChevronRight aria-hidden className="text-ink-muted shrink-0" size={18} />
							</Link>
						</li>
					))}
				</ul>
			) : null}
			{available.length ? (
				<section aria-labelledby="new-departure-title" className="mt-8">
					<h2 className={heading} id="new-departure-title">
						{available.length === 1 && available[0].id === actor.participantId
							? "¿Te vas de la casa?"
							: "¿Alguien deja la casa?"}
					</h2>
					<div className={`${panel} mt-4 py-5`}>
						<DepartureDayForm
							opensDeparture
							people={available.map(({ active, id, name }) => ({
								id,
								name: active ? name : `${name} (ya salió)`,
							}))}
							viewerId={actor.participantId}
						/>
					</div>
				</section>
			) : null}
		</HouseholdMain>
	);
}
