import type { Metadata } from "next";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { NotificationSettings } from "@/components/settings/notification-settings";
import { requireHouseholdPage } from "@/lib/auth/page";
import { canManageHousehold } from "@/lib/const/roles";
import { getBindings } from "@/lib/db/bindings";
import { readNotificationSettings } from "@/lib/db/notification-settings";
import { getNoticeMailConfig } from "@/lib/email/household-notice";

export const metadata: Metadata = { title: "Avisos por correo" };

export default async function NotificationsPage() {
	const { actor, membership } = await requireHouseholdPage();
	const settings = await readNotificationSettings(actor);
	if (settings.err || !settings.val) throw new Error("Could not load notification settings.");

	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="px-4 py-7 sm:px-7 lg:px-12 lg:py-11"
		>
			<div className="mx-auto max-w-3xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] [overflow-wrap:anywhere] uppercase">
					{membership.householdName}
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
					Avisos por correo
				</h1>
				<p className="text-ink-muted mt-3 max-w-2xl text-sm leading-6">
					Elige si quieres que te avisemos y sobre qué. Tus preferencias valen solo para esta casa.
				</p>
				<NotificationSettings
					canManage={canManageHousehold(actor.householdRole)}
					householdName={membership.householdName}
					initialSettings={settings.val}
					mailAvailable={getNoticeMailConfig(getBindings()) !== null}
				/>
			</div>
		</HouseholdMain>
	);
}
