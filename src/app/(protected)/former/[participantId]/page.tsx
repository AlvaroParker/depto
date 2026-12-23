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
import { RedirectPayment } from "@/components/settlements/redirect-payment";
import { requireAccountPage } from "@/lib/auth/page";
import { getDepartureDetails } from "@/lib/db/departure-accounts";
import { getRedirectReview } from "@/lib/db/redirect-payment";
import { findCurrentDeparture, findFormerActor } from "@/lib/db/departures";
import { canVoidFormerTransfer } from "@/lib/services/former-transfers";
import { santiagoDay } from "@/lib/util/monthly-statement";

export const metadata: Metadata = { title: "Lo que te quedó pendiente" };

interface FormerPageProps {
	params: Promise<{ participantId: string }>;
}

/**
 * Everything someone who left can still see of a household: what is open between them and others,
 * and how to settle it. Their id has to match the signed-in account on every request.
 */
export default async function FormerPage({ params }: FormerPageProps) {
	const { account } = await requireAccountPage();
	const found = await findFormerActor(account.id, (await params).participantId);
	if (found.err) throw new Error("Could not load the former membership.");
	if (!found.val) notFound();
	const actor = found.val;
	const { accessEndedAt, householdId, householdName, participantId } = actor;
	const current = await findCurrentDeparture(householdId, participantId);
	if (current.err) throw new Error("Could not load the departure.");
	const departure = current.val;
	const details = await getDepartureDetails(actor, departure);
	if (details.err) throw new Error("Could not load the remaining accounts.");
	if (!details.val) notFound();
	const { accounts, events, review, statements } = details.val;
	const { agreements, charges, people, transfers } = accounts;
	const names = { people, subjectId: participantId, viewerId: participantId };
	const scope = { kind: "former", participantId } as const;
	// An approved redirect no longer applies after leaving. The sender may already have
	// sent the money, so they still need to review it before paying either recipient.
	const pending = await Promise.all(
		agreements.map(async (a) => {
			if (
				a.status !== "stale" ||
				a.payment?.payerId !== participantId ||
				a.people.some((p) => !p.agreedAt)
			)
				return null;
			const payment = await getRedirectReview(actor, a.id);
			if (!payment) return null;
			const recipient =
				people.find((p) => p.id === a.payment!.recipientId)?.name ?? "quien recibía el pago";
			return (
				<RedirectPayment
					key={a.id}
					id={a.id}
					formerParticipantId={participantId}
					amountMinor={a.payment.amountMinor}
					recipient={recipient}
					review={payment}
					terms={[]}
					today={santiagoDay(new Date())}
				/>
			);
		}),
	);
	return (
		<main className="mx-auto max-w-4xl px-4 pt-3 pb-12 text-sm leading-6 [overflow-wrap:anywhere] sm:px-7 sm:pt-6 lg:px-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2"
				href="/households"
			>
				<ArrowLeft aria-hidden size={16} /> Tus casas
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
				Lo que te quedó pendiente en {householdName}
			</h1>
			<p className="text-ink-muted mt-3 max-w-prose">
				Ya no tienes acceso a la casa. Aquí solo ves lo que hay entre tú y cada persona.
			</p>
			<DepartureFacts
				accessEndedAt={accessEndedAt}
				canManage
				departure={departure}
				events={events}
				former
				names={names}
			/>
			{pending}
			<Balances
				accounts={accounts}
				departureOn={departure?.departureOn ?? null}
				linksExpenses={false}
				names={names}
				transferFrom={{ maxDay: santiagoDay(new Date()), participantId }}
			/>
			<Agreements agreements={agreements} left names={names} participantId={participantId} />
			<Charges
				charges={charges}
				defaultOthers={people.filter(({ canAgree }) => canAgree).map(({ id }) => id)}
				departure={departure}
				kinds={[]}
				names={names}
				people={people}
				scope={scope}
			/>
			<Transfers
				names={names}
				participantId={participantId}
				transfers={transfers.map((transfer) => ({
					...transfer,
					canVoid: canVoidFormerTransfer(actor, transfer),
				}))}
			/>
			<FinalStatements
				accounts={accounts}
				names={names}
				review={review}
				scope={scope}
				statements={statements}
			/>
		</main>
	);
}
