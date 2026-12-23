import Link from "next/link";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { CalendarDays, DoorOpen } from "lucide-react";
import { cookies } from "next/headers";
import { EmailReminder } from "@/components/dashboard/email-reminder";
import { isAccountMailAvailable } from "@/lib/services/account-email";
import { requireHouseholdPage } from "@/lib/auth/page";
import { PersonalDebtOverview } from "@/components/dashboard/personal-debt-overview";
import { PersonalObligations } from "@/components/dashboard/personal-obligations";
import { PersonalSummaryCards } from "@/components/dashboard/personal-summary-cards";
import { ExpenseList } from "@/components/expenses/expense-list";
import { UnsupportedCurrencyNotice } from "@/components/transfers/notice";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { pendingRedirect } from "@/lib/db/settlements";
import { canManageHousehold } from "@/lib/const/roles";
import { listWaitingDepartures } from "@/lib/db/departures";
import { findActiveParticipants } from "@/lib/db/participants";
import { findBankTransferDetailsByParticipantIds } from "@/lib/db/bank-accounts";
import { findUnappliedMoney, paymentCredits } from "@/lib/db/transfer-history";
import { formatMoney } from "@/lib/util/format";
import type { ExpenseSummary } from "@/lib/types/expense";

function RecentExpenses({
	expenses,
	participantId,
}: {
	expenses: ExpenseSummary[];
	participantId: string;
}) {
	return (
		<section className="mt-10">
			<div className="mb-5 flex flex-wrap items-end justify-between gap-4">
				<div className="min-w-0">
					<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
						Últimos movimientos
					</p>
					<h2 className="font-display mt-1 text-3xl font-semibold">Tus gastos recientes</h2>
				</div>
				<Link
					className="text-accent-strong inline-flex min-h-11 items-center text-sm font-semibold whitespace-nowrap"
					href="/expenses"
				>
					Ver todos
				</Link>
			</div>
			<ExpenseList
				expenses={expenses}
				personalParticipantId={participantId}
				showPersonalEmptyState={false}
			/>
		</section>
	);
}

export default async function DashboardPage() {
	const { account, actor, recoveryEmailVerified } = await requireHouseholdPage();
	const remindAboutEmail =
		!recoveryEmailVerified &&
		isAccountMailAvailable() &&
		(await cookies()).get("depto-email-reminder")?.value !== account.id;
	const [result, waiting] = await Promise.all([
		getDashboardSummary({
			currentParticipantId: actor.participantId,
			householdId: actor.householdId,
		}),
		listWaitingDepartures(actor.participantId),
	]);
	if (waiting.err) throw new Error("Could not load pending agreements.");
	if (result.err) throw new Error("Could not load dashboard.");
	const dashboard = result.val;
	const [bankTransferDetails, unapplied, credits, firstMembers, review] = await Promise.all([
		findBankTransferDetailsByParticipantIds(
			actor.householdId,
			dashboard.debtsByParticipant
				.filter(
					({ amountOwedMinor, unsupportedCurrency }) => amountOwedMinor > 0 && !unsupportedCurrency,
				)
				.map(({ participant }) => participant.id),
		),
		findUnappliedMoney(actor),
		paymentCredits(actor),
		!dashboard.recentExpenses.length && canManageHousehold(actor.householdRole)
			? findActiveParticipants(actor.householdId)
			: null,
		pendingRedirect(actor),
	]);
	if (bankTransferDetails.err) throw new Error("Could not load bank transfer details.");
	if (unapplied.err) throw new Error("Could not load payments.");
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11"
		>
			<div className="mx-auto max-w-6xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Tu resumen
				</p>
				<h1 className="font-display mt-2 max-w-full text-4xl font-semibold tracking-[-0.035em] [overflow-wrap:anywhere] sm:text-5xl">
					Hola, {account.displayName}.
				</h1>
				<div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
					<p className="text-ink-muted max-w-xl text-sm leading-6">
						Lo que debes, lo que te deben y cuánto has gastado hasta ahora.
					</p>
					<div className="flex flex-wrap items-center gap-x-4">
						<Link
							href="/statements"
							prefetch={false}
							className="border-line-strong bg-paper text-accent-strong hover:border-accent focus-visible:outline-accent inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-semibold"
						>
							<CalendarDays aria-hidden size={17} /> Estado de cuenta
						</Link>
						<Link
							href="/settlements"
							prefetch={false}
							className="text-accent-strong decoration-line-strong hover:decoration-accent inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4"
						>
							Simplificar deudas
						</Link>
					</div>
				</div>
				{firstMembers?.ok && firstMembers.val.length === 1 ? (
					<Link
						className="text-accent-strong mt-2 inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4"
						href="/settings/users#household-invitations-title"
					>
						Invitar personas a la casa
					</Link>
				) : null}
				{remindAboutEmail ? <EmailReminder accountId={account.id} /> : null}
				{review && (
					<p className="border-pending/30 bg-pending/10 text-pending-strong mt-5 rounded-2xl border px-4 py-3 text-sm leading-6">
						Antes de volver a pagar, comprueba si ya hiciste la transferencia acordada.{" "}
						<Link
							href={`/settlements/${encodeURIComponent(review.id)}`}
							prefetch={false}
							className="font-semibold underline underline-offset-4"
						>
							Revisar pago acordado
						</Link>
					</p>
				)}
				{dashboard.debtsByParticipant.some((debt) => debt.unsupportedCurrency) ? (
					<div className="mt-5">
						<UnsupportedCurrencyNotice />
					</div>
				) : null}
				{waiting.val.map(({ id, name, participantId }) => (
					<Link
						className="border-pending/25 bg-pending/10 text-pending-strong hover:border-pending focus-visible:outline-pending mt-5 flex min-h-12 min-w-0 items-center gap-3 rounded-2xl border px-4 py-3 text-sm font-semibold"
						href={`/departures/${encodeURIComponent(id)}`}
						key={id}
					>
						<DoorOpen aria-hidden className="shrink-0" size={18} />
						<span className="min-w-0 [overflow-wrap:anywhere]">
							{participantId === actor.participantId
								? "Hay una propuesta de tu salida por responder"
								: `Hay una propuesta de la salida de ${name} por responder`}
						</span>
					</Link>
				))}
				<PersonalObligations summary={dashboard} />
				{credits.length > 0 && (
					<section
						className="border-positive/20 bg-positive/5 mt-4 rounded-3xl border px-5 py-4 sm:px-6"
						aria-labelledby="credit-title"
					>
						<h2 id="credit-title" className="font-display text-2xl font-semibold">
							Saldo a favor
						</h2>
						<dl className="divide-positive/15 mt-1 divide-y">
							{credits.map(({ id, name, amountMinor }) => (
								<div key={id} className="flex flex-wrap justify-between gap-x-4 py-2">
									<dt className="min-w-0 [overflow-wrap:anywhere]">Con {name}</dt>
									<dd className="text-positive-strong font-semibold tabular-nums">
										{formatMoney(amountMinor)}
									</dd>
								</div>
							))}
						</dl>
						<p className="text-ink-muted text-sm">
							Se descontará automáticamente de tus próximos gastos con cada persona.
						</p>
					</section>
				)}
				<PersonalDebtOverview
					bankTransferDetailsByParticipantId={bankTransferDetails.val}
					debts={dashboard.debtsByParticipant}
					unappliedByParticipantId={unapplied.val}
				/>
				<PersonalSummaryCards summary={dashboard} />
				<RecentExpenses
					expenses={dashboard.recentExpenses}
					participantId={dashboard.participantId}
				/>
			</div>
		</HouseholdMain>
	);
}
