import type { Metadata } from "next";
import { BillsInbox } from "@/components/household/bills-inbox";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { listHouseholdBills } from "@/lib/db/household-bills";
import { listHouseholdInformation } from "@/lib/db/household-information";
import { BillMonth, santiagoDate } from "@/lib/types/household-bills";

export const metadata: Metadata = { title: "Cuentas del mes" };

export default async function BillsPage({
	searchParams,
}: {
	searchParams: Promise<{ month?: string }>;
}) {
	const { actor } = await requireHouseholdPage();
	const today = santiagoDate();
	const month = BillMonth.safeParse((await searchParams).month).data ?? today.slice(0, 7);
	const canManage = canManageHousehold(actor.householdRole);
	const [inbox, providers, kinds] = await Promise.all([
		listHouseholdBills(actor.householdId, month),
		canManage ? listHouseholdInformation(actor.householdId) : null,
		canManage ? listExpenseKinds(actor.householdId) : null,
	]);
	if (inbox.err || providers?.err || kinds?.err) throw new Error("Could not load bills.");
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-6xl px-4 py-5 sm:px-7 lg:px-12 lg:py-9"
		>
			<BillsInbox
				key={actor.householdId + month}
				inbox={inbox.val}
				today={today}
				viewerId={actor.participantId}
				settings={
					providers && kinds
						? {
								providers: providers.val.map(({ id, title, providerName }) => ({
									id,
									title,
									providerName,
								})),
								kinds: kinds.val,
							}
						: null
				}
			/>
		</HouseholdMain>
	);
}
