import { House, LogIn } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { auth } from "@/auth";
import { AccountCreationForm } from "@/components/auth/account-creation-form";
import { SessionUnavailable } from "@/components/auth/auth-card";
import { registrationAccess } from "@/lib/const/registration";
import { getRegistrationMode } from "@/lib/db/bindings";
import { findUsableCreationInvitation } from "@/lib/db/household-registration";
import { hasAnyAccount } from "@/lib/db/users";
import { InvitationTokenSchema } from "@/lib/types/household";

const LINK_CLASS =
	"inline-flex min-h-12 items-center justify-center gap-2 rounded-full border px-5 text-center text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2";
const PRIMARY_LINK_CLASS = `${LINK_CLASS} bg-accent text-accent-foreground hover:bg-accent-strong focus-visible:outline-accent border-transparent`;
const SECONDARY_LINK_CLASS = `${LINK_CLASS} border-line-strong bg-paper hover:border-ink/40 focus-visible:outline-ink`;

/** Signing in leads to "Tus casas", where an existing account creates another household. */
const LOGIN_HREF = `/login?callbackUrl=${encodeURIComponent("/households")}`;

function Panel({
	children,
	description,
	title,
}: {
	children: ReactNode;
	description: ReactNode;
	title: string;
}) {
	return (
		<div className="flex min-h-screen items-center justify-center px-4 py-5 sm:py-12">
			<section className="animate-rise border-line bg-paper/90 shadow-card w-full max-w-xl rounded-[2rem] border p-5 sm:p-10">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em] text-balance">
					{title}
				</h1>
				<p className="text-ink-muted mt-3 text-sm leading-6 text-pretty [overflow-wrap:anywhere]">
					{description}
				</p>
				{children}
			</section>
		</div>
	);
}

function LoginLink({ className = SECONDARY_LINK_CLASS }: { className?: string }) {
	return (
		<Link className={className} href={LOGIN_HREF}>
			<LogIn aria-hidden size={18} /> Ya tengo una cuenta
		</Link>
	);
}

function formatExpiry(expiresAt: string): string {
	return new Intl.DateTimeFormat("es-CL", {
		day: "numeric",
		month: "long",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
		timeZone: "America/Santiago",
	}).format(new Date(expiresAt));
}

/** The whole registration page: the form, or why this visitor cannot or need not use it. */
export async function RegistrationPanel({ token }: { token?: string }) {
	const configured = await hasAnyAccount();
	if (configured.err) throw new Error("Could not check bootstrap status.");
	if (!configured.val) redirect("/setup");

	const session = await auth();
	if (session?.storageUnavailable) return <SessionUnavailable />;
	if (session?.user) {
		return (
			<Panel
				description={
					<>
						Iniciaste sesión como <strong className="text-ink">@{session.user.username}</strong>.
						Puedes crear otra casa con esta misma cuenta, sin una invitación.
					</>
				}
				title="Ya tienes una cuenta"
			>
				<div className="mt-7 grid">
					<Link className={PRIMARY_LINK_CLASS} href="/households">
						<House aria-hidden size={18} /> Ir a Tus casas
					</Link>
				</div>
			</Panel>
		);
	}

	const mode = getRegistrationMode();
	const access = registrationAccess(mode, token !== undefined);
	if (access !== "allowed") {
		return (
			<Panel
				description={
					access === "closed"
						? "Si te invitaron a una casa, abre el enlace que te enviaron para unirte."
						: "Pide un enlace a quien administra este sitio. Si te invitaron a una casa que ya existe, abre el enlace que te enviaron."
				}
				title={
					access === "closed"
						? "No se pueden crear casas nuevas por ahora"
						: "Necesitas una invitación para crear una casa"
				}
			>
				<div className="mt-7 grid">
					<LoginLink className={PRIMARY_LINK_CLASS} />
				</div>
			</Panel>
		);
	}

	const invitation =
		token !== undefined && InvitationTokenSchema.safeParse(token).success
			? await findUsableCreationInvitation(token)
			: null;
	if (invitation?.err) throw new Error("Could not load the invitation.");
	if (token !== undefined && !invitation?.val) {
		return (
			<Panel
				description={
					mode === "public"
						? "Puede haber vencido, haberse usado o estar anulada. Aquí también puedes crear una casa sin invitación."
						: "Puede haber vencido, haberse usado o estar anulada. Pide un enlace nuevo a quien te la envió."
				}
				title="Esta invitación ya no es válida"
			>
				<div className="mt-7 grid gap-3">
					{mode === "public" ? (
						<Link className={PRIMARY_LINK_CLASS} href="/register">
							<House aria-hidden size={18} /> Crear una casa
						</Link>
					) : null}
					<LoginLink className={mode === "public" ? SECONDARY_LINK_CLASS : PRIMARY_LINK_CLASS} />
				</div>
			</Panel>
		);
	}

	return (
		<Panel
			description="Tu cuenta administrará la casa y participará en sus gastos. Después podrás invitar a las demás personas desde Ajustes."
			title="Crea tu casa"
		>
			<p className="text-ink-muted mt-3 text-sm leading-6 text-pretty">
				{invitation?.val
					? `Esta invitación sirve una sola vez y vence el ${formatExpiry(invitation.val.expiresAt)} (hora de Santiago).`
					: "¿Te invitaron a una casa? Abre el enlace que te enviaron para unirte."}
			</p>
			<div className="border-line mt-3 grid border-b pb-4 sm:mt-6 sm:pb-6">
				<LoginLink />
			</div>
			<div className="mt-4 sm:mt-6">
				<AccountCreationForm
					kind="create"
					allowWithoutInvitation={mode === "public"}
					token={token}
				/>
			</div>
		</Panel>
	);
}
