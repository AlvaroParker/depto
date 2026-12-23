import {
	Bell,
	Building2,
	DoorOpen,
	Download,
	KeyRound,
	type LucideIcon,
	Split,
	Tags,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { ConnectedApplications } from "@/components/settings/connected-applications";
import { EmailSettings } from "@/components/settings/email-settings";
import { ExportSettings } from "@/components/settings/export-settings";
import { HouseholdSettings } from "@/components/settings/household-settings";
import { PasswordSettings } from "@/components/settings/password-settings";
import { ProfileSettings } from "@/components/settings/profile-settings";
import { SessionSettings } from "@/components/settings/session-settings";
import { requireAccountPage } from "@/lib/auth/page";
import { getSessionPolicy } from "@/lib/auth/session-policy";
import { canManageHousehold, HOUSEHOLD_ROLE_LABELS } from "@/lib/const/roles";
import { listAccountSessions } from "@/lib/db/account-sessions";
import { listOAuthGrantsForUser } from "@/lib/db/oauth";
import { findAppUserById } from "@/lib/db/users";
import { isAccountMailAvailable } from "@/lib/services/account-email";

export const metadata: Metadata = { title: "Ajustes" };

interface SettingsLinkProps {
	description: string;
	href: string;
	icon: LucideIcon;
	iconClassName: string;
	title: string;
}

function SettingsLink({ description, href, icon: Icon, iconClassName, title }: SettingsLinkProps) {
	// Native fragment navigation also moves keyboard focus on repeated visits.
	const Destination = href.startsWith("#") ? "a" : Link;
	return (
		<Destination
			className="border-line bg-paper hover:border-accent/35 flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border p-4 transition sm:flex-nowrap sm:gap-4 sm:p-5"
			href={href}
		>
			<span className={`grid size-11 shrink-0 place-items-center rounded-2xl ${iconClassName}`}>
				<Icon aria-hidden size={21} />
			</span>
			<span className="min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]">
				<strong className="block text-sm">{title}</strong>
				<span className="text-ink-muted mt-1 block text-xs">{description}</span>
			</span>
		</Destination>
	);
}

export default async function SettingsPage() {
	const context = await requireAccountPage();
	const membership = context.kind === "household" ? context.membership : null;
	const canManage = membership ? canManageHousehold(membership.role) : false;
	const [grantsResult, accountResult, sessionsResult] = await Promise.all([
		listOAuthGrantsForUser(context.account.id),
		findAppUserById(context.account.id),
		listAccountSessions(context.account.id, context.sessionId),
	]);
	if (accountResult.err || !accountResult.val) throw new Error("Could not load the account.");
	const account = accountResult.val;
	const sessions = sessionsResult.ok ? sessionsResult.val : null;
	return (
		<main className="px-5 py-8 sm:px-8 lg:px-12 lg:py-11">
			<div className="mx-auto max-w-3xl">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">Ajustes</p>
				<h1 className="font-display mt-2 text-4xl font-semibold [overflow-wrap:anywhere]">
					{membership ? membership.householdName : "Tu cuenta"}
				</h1>
				<p className="text-ink-muted mt-3">
					{membership
						? `Participas como ${HOUSEHOLD_ROLE_LABELS[membership.role].toLowerCase()}. ${
								canManage
									? "Administra las personas, las categorías y los datos de la casa."
									: "Administra tus datos personales y las aplicaciones conectadas."
							}`
						: "Administra tus datos personales y las aplicaciones que pueden acceder a tu cuenta."}
				</p>
				<div className="mt-8 grid gap-4 sm:grid-cols-2">
					{canManage ? (
						<>
							<SettingsLink
								description="Invita personas, asigna roles o retira sus accesos a esta casa."
								href="/settings/users"
								icon={KeyRound}
								iconClassName="bg-accent/10 text-accent-strong"
								title="Administrar usuarios"
							/>
							<SettingsLink
								description="Crea categorías y elige sus iconos."
								href="/settings/categories"
								icon={Tags}
								iconClassName="bg-positive/10 text-positive-strong"
								title="Administrar categorías"
							/>
							<SettingsLink
								description="Elige quién participa y cuándo sugerir cada división."
								href="/settings/split-presets"
								icon={Split}
								iconClassName="bg-accent/10 text-accent-strong"
								title="Divisiones guardadas"
							/>
						</>
					) : null}
					{membership ? (
						<SettingsLink
							description="Elige si quieres un resumen diario y qué incluye."
							href="/settings/notifications"
							icon={Bell}
							iconClassName="bg-accent/10 text-accent-strong"
							title="Avisos por correo"
						/>
					) : null}
					<SettingsLink
						description="Cambia de casa, crea una nueva o sal de una."
						href="/households"
						icon={Building2}
						iconClassName="bg-ink/6 text-ink"
						title="Tus casas"
					/>
					{membership ? (
						<>
							<SettingsLink
								description="Indica el último día de alguien y resuelve lo que quede pendiente."
								href="/departures"
								icon={DoorOpen}
								iconClassName="bg-pending/10 text-pending-strong"
								title="Salidas de la casa"
							/>
							<SettingsLink
								description={
									canManage
										? "Descarga tus movimientos o los de toda la casa, con o sin adjuntos."
										: "Descarga tus gastos y reembolsos. Puedes incluir boletas y comprobantes."
								}
								href="#exportar"
								icon={Download}
								iconClassName="bg-accent/10 text-accent-strong"
								title="Exportar datos"
							/>
						</>
					) : null}
				</div>
				{membership && canManage ? (
					<HouseholdSettings initialName={membership.householdName} />
				) : null}
				<ProfileSettings displayName={account.displayName} username={account.username} />
				<EmailSettings
					email={account.email}
					mailAvailable={isAccountMailAvailable()}
					verified={account.emailVerified}
				/>
				<PasswordSettings remembered={context.remembered} username={account.username} />
				<SessionSettings policy={getSessionPolicy()} sessions={sessions} />
				<ConnectedApplications
					key={context.sessionId}
					initialGrants={grantsResult.ok ? grantsResult.val : null}
				/>
				{membership ? (
					<ExportSettings
						canManage={canManage}
						householdName={membership.householdName}
						key={membership.participantId + membership.role}
					/>
				) : null}
				<div className="border-line mt-8 border-t pt-6 lg:hidden">
					<SignOutButton showLabel />
				</div>
			</div>
		</main>
	);
}
