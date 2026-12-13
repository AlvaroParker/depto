import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { HouseholdTabSync } from "@/components/layout/household-tab-sync";
import { StatementPositionScope } from "@/components/statements/statement-position";
import { TransferDraftScope } from "@/components/transfers/transfer-draft";
import { ACCOUNT_META_NAME } from "@/lib/api/household-header";
import { getPageContext } from "@/lib/auth/page";

export const dynamic = "force-dynamic";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
	const context = await getPageContext();
	if (context.kind === "anonymous") redirect("/login");
	const membership = context.kind === "household" ? context.membership : null;
	return (
		<HouseholdTabSync accountId={context.account.id} householdId={membership?.householdId ?? null}>
			<AppShell
				key={context.account.id}
				membership={membership}
				membershipCount={context.kind === "no_household" ? 0 : context.memberships.length}
				user={context.account}
			>
				<meta content={context.account.id} name={ACCOUNT_META_NAME} />
				<TransferDraftScope>
					<StatementPositionScope>{children}</StatementPositionScope>
				</TransferDraftScope>
			</AppShell>
		</HouseholdTabSync>
	);
}
