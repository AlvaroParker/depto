import Link from "next/link";
import { CalendarDays } from "lucide-react";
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
import { canManageHousehold } from "@/lib/const/roles";
import { findActiveParticipants } from "@/lib/db/participants";
import { findBankTransferDetailsByParticipantIds } from "@/lib/db/bank-accounts";
import { findUnappliedMoney, listTransfers } from "@/lib/db/transfer-history";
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
	const result = await getDashboardSummary({
		currentParticipantId: actor.participantId,
		householdId: actor.householdId,
	});
	if (result.err) throw new Error("Could not load dashboard.");
	const dashboard = result.val;
	const [bankTransferDetails, unapplied, openTransfers, firstMembers] = await Promise.all([
		findBankTransferDetailsByParticipantIds(
			actor.householdId,
			dashboard.debtsByParticipant
				.filter(
					({ amountOwedMinor, unsupportedCurrency }) => amountOwedMinor > 0 && !unsupportedCurrency,
				)
				.map(({ participant }) => participant.id),
		),
		findUnappliedMoney(actor),
		listTransfers(actor, { filter: "open", page: 1 }),
		!dashboard.recentExpenses.length && canManageHousehold(actor.householdRole)
			? findActiveParticipants(actor.householdId)
			: null,
	]);
	if (bankTransferDetails.err) throw new Error("Could not load bank transfer details.");
	if (unapplied.err || openTransfers.err) throw new Error("Could not load transfers.");
	return (
		<main className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11">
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
					<Link
						href="/statements"
						prefetch={false}
						className="border-line-strong bg-paper text-accent-strong hover:border-accent focus-visible:outline-accent inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-semibold"
					>
						<CalendarDays aria-hidden size={17} /> Estado de cuenta
					</Link>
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
				{dashboard.debtsByParticipant.some((debt) => debt.unsupportedCurrency) ? (
					<div className="mt-5">
						<UnsupportedCurrencyNotice />
					</div>
				) : null}
				<PersonalObligations summary={dashboard} />
				<PersonalDebtOverview
					bankTransferDetailsByParticipantId={bankTransferDetails.val}
					debts={dashboard.debtsByParticipant}
					openTransferCount={openTransfers.val.total}
					unappliedByParticipantId={unapplied.val}
				/>
				<PersonalSummaryCards summary={dashboard} />
				<RecentExpenses
					expenses={dashboard.recentExpenses}
					participantId={dashboard.participantId}
				/>
			</div>
		</main>
	);
}
