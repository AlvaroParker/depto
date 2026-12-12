import type { Metadata } from "next";
import Link from "next/link";
import { auth } from "@/auth";
import { SessionUnavailable } from "@/components/auth/auth-card";
import { InvitationResponse } from "@/components/households/invitation-response";
import { HOUSEHOLD_ROLE_LABELS } from "@/lib/const/roles";
import { findActiveMembership, previewInvitation } from "@/lib/db/households";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Invitación" };

interface InvitationPageProps {
	params: Promise<{ token: string }>;
}

export default async function InvitationPage({ params }: InvitationPageProps) {
	const { token } = await params;
	const valid = /^[A-Za-z0-9_-]{43}$/.test(token);
	const preview = valid ? await previewInvitation(token) : null;
	if (preview?.err) throw new Error("Could not load the invitation.");
	const invitation = preview?.val ?? null;
	const session = await auth();
	if (session?.storageUnavailable) return <SessionUnavailable />;
	const existing =
		session?.user && invitation
			? await findActiveMembership(session.user.id, invitation.householdId)
			: null;
	if (existing?.err) throw new Error("Could not load the invitation.");
	const alreadyMember = Boolean(existing?.val);
	return (
		<div className="flex min-h-screen items-center justify-center px-4 py-5 sm:py-12">
			<section className="animate-rise border-line bg-paper/90 shadow-card w-full max-w-xl rounded-[2rem] border p-5 sm:p-10">
				<p className="text-accent-strong text-xs font-bold tracking-[0.2em]">INVITACIÓN</p>
				{invitation?.status === "pending" && alreadyMember ? (
					<>
						<h1 className="font-display mt-3 text-4xl font-semibold tracking-[-0.03em] [overflow-wrap:anywhere]">
							Ya participas en {invitation.householdName}.
						</h1>
						<p className="text-ink-muted mt-3 text-sm leading-6">
							Tu rol no cambia y el enlace queda disponible para la persona invitada.
						</p>
						<Link
							className="text-accent-strong mt-6 inline-flex min-h-11 items-center text-sm font-semibold"
							href="/households"
						>
							Ir a tus casas
						</Link>
					</>
				) : invitation?.status === "pending" ? (
					<>
						<h1 className="font-display mt-3 text-4xl font-semibold tracking-[-0.03em] [overflow-wrap:anywhere]">
							Únete a {invitation.householdName}
						</h1>
						<p className="text-ink-muted mt-3 mb-4 text-sm leading-6 text-pretty sm:mb-6">
							Participarás como {HOUSEHOLD_ROLE_LABELS[invitation.role].toLowerCase()}. Tus otras
							casas no cambian.
						</p>
						<InvitationResponse
							loginHref={`/login?callbackUrl=${encodeURIComponent(`/invitations/${token}`)}`}
							signedInAs={
								session?.user ? { id: session.user.id, username: session.user.username } : null
							}
							token={token}
						/>
					</>
				) : (
					<>
						<h1 className="font-display mt-3 text-4xl font-semibold tracking-[-0.03em]">
							Esta invitación ya no es válida.
						</h1>
						<p className="text-ink-muted mt-3 text-sm leading-6">
							Puede haber vencido o ya se usó. Pide un nuevo enlace a quien administra la casa.
						</p>
						<Link
							className="text-accent-strong mt-6 inline-flex min-h-11 items-center text-sm font-semibold"
							href="/"
						>
							Ir al inicio
						</Link>
					</>
				)}
			</section>
		</div>
	);
}
