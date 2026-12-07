import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { getPageContext } from "@/lib/auth/page";

export const dynamic = "force-dynamic";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
	const context = await getPageContext();
	if (context.kind === "anonymous") redirect("/login");
	return (
		<AppShell
			membership={context.kind === "household" ? context.membership : null}
			membershipCount={context.kind === "no_household" ? 0 : context.memberships.length}
			user={context.account}
		>
			{children}
		</AppShell>
	);
}
