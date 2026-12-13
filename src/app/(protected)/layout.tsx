import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { TransferDraftScope } from "@/components/transfers/transfer-draft";
import { ACCOUNT_META_NAME } from "@/lib/api/household-header";
import { getPageContext } from "@/lib/auth/page";

export const dynamic = "force-dynamic";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
	const context = await getPageContext();
	if (context.kind === "anonymous") redirect("/login");
	return (
		<AppShell
			key={context.account.id}
			membership={context.kind === "household" ? context.membership : null}
			membershipCount={context.kind === "no_household" ? 0 : context.memberships.length}
			user={context.account}
		>
			<meta content={context.account.id} name={ACCOUNT_META_NAME} />
			<TransferDraftScope>{children}</TransferDraftScope>
		</AppShell>
	);
}
