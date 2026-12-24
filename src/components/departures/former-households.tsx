import { ChevronRight, DoorOpen } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import type { FormerHousehold } from "@/lib/types/departure";
import { formatExpenseDate } from "@/lib/util/format";
import { santiagoDay } from "@/lib/util/monthly-statement";

/** The only way back to a household someone left: their own remaining accounts, nothing else. */
export function FormerHouseholds({ households }: { households: FormerHousehold[] }) {
	if (!households.length) return null;
	return (
		<section aria-labelledby="former-households-title" className="mt-10">
			<h2 className="font-display text-2xl font-semibold" id="former-households-title">
				Casas que dejaste
			</h2>
			<p className="text-ink-muted mt-1 text-sm leading-6">
				Ya no ves sus gastos, pero puedes revisar y pagar lo que te quedó pendiente.
			</p>
			<ul className="mt-4 grid gap-3">
				{households.map(({ accessEndedAt, householdName, participantId, waitingCount }) => (
					<li key={participantId}>
						<Link
							className="border-line bg-paper/90 hover:border-accent/35 focus-visible:outline-accent flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border p-4 transition sm:p-5"
							href={`/former/${encodeURIComponent(participantId)}`}
						>
							<span className="bg-ink/6 text-ink grid size-11 shrink-0 place-items-center rounded-2xl">
								<DoorOpen aria-hidden size={20} />
							</span>
							<span className="min-w-0 flex-1 basis-40">
								<span className="block font-semibold [overflow-wrap:anywhere]">
									{householdName}
								</span>
								<span className="text-ink-muted block text-sm">
									{accessEndedAt
										? `Sin acceso desde el ${formatExpenseDate(santiagoDay(accessEndedAt))}`
										: "Sin acceso"}
								</span>
							</span>
							{waitingCount ? (
								<Badge tone="pending">
									{waitingCount === 1
										? "1 propuesta por responder"
										: `${waitingCount} propuestas por responder`}
								</Badge>
							) : null}
							<ChevronRight aria-hidden className="text-ink-muted shrink-0" size={18} />
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}
