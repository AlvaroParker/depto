import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Agreements } from "@/components/departures/agreements";
import { Balances } from "@/components/departures/balances";
import { Charges } from "@/components/departures/charges";
import { DepartureFacts } from "@/components/departures/departure-facts";
import { FinalStatements } from "@/components/departures/final-statements";
import { Transfers } from "@/components/departures/transfers";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { getAccountsForMembers, getDepartureDetails } from "@/lib/db/departure-accounts";
import { findDeparture, listDepartureEvents } from "@/lib/db/departures";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { getDatabase } from "@/lib/db/bindings";
import { findActiveParticipants } from "@/lib/db/participants";
import { findDepartureBill } from "@/lib/services/bill-expenses";
import { BillMonth } from "@/lib/types/household-bills";

export const metadata: Metadata = { title: "Salida de la casa" };

interface DeparturePageProps {
	params: Promise<{ id: string }>;
	/** The monthly bill someone came to prorate. */
	searchParams: Promise<{ month?: string; rule?: string }>;
}

/**
 * A departure as current members see it. Everyone can propose and answer; only the person who
 * leaves and the admins see all their remaining accounts and keep final statements.
 */
export default async function DeparturePage({ params, searchParams }: DeparturePageProps) {
	const { actor } = await requireHouseholdPage();
	const { householdId } = actor;
	const found = await findDeparture(householdId, (await params).id);
	if (found.err) throw new Error("Could not load the departure.");
	if (!found.val) notFound();
	const departure = found.val;
	const { participantId } = departure;
	const own = participantId === actor.participantId;
	const canManage = own || canManageHousehold(actor.householdRole);
	const standing = !departure.cancelledAt;
	const [details, shared, history, kinds, members] = await Promise.all([
		canManage ? getDepartureDetails(actor, departure) : null,
		canManage ? null : getAccountsForMembers(actor, participantId),
		canManage ? null : listDepartureEvents(departure.id),
		listExpenseKinds(householdId),
		findActiveParticipants(householdId),
	]);
	if (details?.err || shared?.err || history?.err || kinds.err || members.err)
		throw new Error("Could not load the departure.");
	const accounts = details?.val?.accounts ?? shared?.val;
	if (!accounts) notFound();
	const { charges, people } = accounts;
	const query = await searchParams;
	const billMonth = BillMonth.safeParse(query.month).data;
	const bill = standing
		? await findDepartureBill(actor, departure, query, charges, getDatabase())
		: null;
	const names = { people, subjectId: participantId, viewerId: actor.participantId };
	const scope = { departureId: departure.id, kind: "member" } as const;
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-4xl px-4 pt-3 pb-12 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 sm:pt-6 lg:px-10"
		>
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href={billMonth ? `/household/bills?month=${billMonth}` : "/departures"}
			>
				<ArrowLeft aria-hidden size={16} /> {billMonth ? "Cuentas del mes" : "Salidas"}
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
				{own
					? "Tu salida de la casa"
					: `Salida de ${people.find(({ id }) => id === participantId)?.name}`}
			</h1>
			{standing ? null : (
				<p className="text-pending-strong mt-3 font-semibold">Esta salida se descartó.</p>
			)}
			<DepartureFacts
				accessEndedAt={departure.accessEndedAt}
				canManage={canManage}
				departure={departure}
				events={details?.val?.events ?? history?.val ?? []}
				former={false}
				names={names}
			/>
			{details?.val ? (
				<>
					<Balances
						accounts={details.val.accounts}
						departureOn={departure.departureOn}
						linksExpenses
						names={names}
					/>
					<Agreements
						agreements={details.val.accounts.agreements}
						left={departure.accessEndedAt !== null && !departure.returned}
						names={names}
					/>
				</>
			) : null}
			<Charges
				bill={bill ?? undefined}
				charges={charges.filter(({ departureId }) => departureId === departure.id)}
				defaultOthers={members.val.map(({ id }) => id)}
				departure={standing ? departure : null}
				kinds={kinds.val.map(({ id, name }) => ({ id, name }))}
				names={names}
				people={people}
				scope={scope}
			/>
			{details?.val ? (
				<>
					<Transfers names={names} transfers={details.val.accounts.transfers} />
					<FinalStatements
						accounts={details.val.accounts}
						names={names}
						review={details.val.review}
						scope={scope}
						statements={details.val.statements.filter(
							({ departureId }) => departureId === departure.id,
						)}
					/>
				</>
			) : null}
		</HouseholdMain>
	);
}
