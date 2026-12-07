import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { HouseholdInvitations } from "@/components/settings/household-invitations";
import { UserManagement } from "@/components/settings/user-management";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { listHouseholdMembers, listPendingInvitations } from "@/lib/db/households";

export const metadata: Metadata = { title: "Administrar usuarios" };

export default async function UsersPage() {
	const { actor, membership } = await requireHouseholdPage();
	if (!canManageHousehold(actor.householdRole)) redirect("/settings");
	const [users, invitations] = await Promise.all([
		listHouseholdMembers(actor.householdId, actor.userId),
		listPendingInvitations(actor.householdId),
	]);
	if (users.err || invitations.err) throw new Error("Could not load users.");

	return (
		<main className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11">
			<div className="mx-auto max-w-6xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Control de acceso
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
					Las llaves de la casa.
				</h1>
				<p className="text-ink-muted mt-3 max-w-2xl text-sm leading-6">
					Administra quién participa en {membership.householdName} y con qué rol. Al quitar a una
					persona, sus registros financieros permanecen intactos y sus otras casas no cambian.
				</p>
				<UserManagement
					currentUserId={actor.userId}
					householdName={membership.householdName}
					initialUsers={users.val}
				/>
				<HouseholdInvitations initialInvitations={invitations.val} />
			</div>
		</main>
	);
}
