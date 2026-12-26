import type { Metadata } from "next";
import { MonthlyBudgets } from "@/components/household/monthly-budgets";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { getMonthlyBudget } from "@/lib/db/monthly-budgets";
import { BillMonth, santiagoDate } from "@/lib/types/household-bills";

export const metadata: Metadata = { title: "Presupuestos" };

export default async function BudgetsPage({
	searchParams,
}: {
	searchParams: Promise<{ month?: string; scope?: string }>;
}) {
	const { actor } = await requireHouseholdPage();
	const params = await searchParams;
	const now = new Date();
	const month = BillMonth.safeParse(params.month).data ?? santiagoDate(now).slice(0, 7);
	const scope = params.scope === "household" ? "household" : "personal";
	const report = await getMonthlyBudget(actor, { month, scope }, undefined, now);
	if (report.err || !report.val) throw new Error("Could not load monthly budgets.");
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-6xl px-4 py-5 sm:px-7 lg:px-12 lg:py-9"
		>
			<MonthlyBudgets
				key={actor.participantId + month + scope}
				report={report.val}
				canEdit={scope === "personal" || canManageHousehold(actor.householdRole)}
			/>
		</HouseholdMain>
	);
}
