"use client";

import { Copy, Link2, LoaderCircle, Trash2 } from "lucide-react";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/field";
import { createInvitation, revokeInvitation } from "@/lib/api/households";
import { HOUSEHOLD_ROLE_LABELS, type HouseholdRole } from "@/lib/const/roles";
import type { HouseholdInvitationSummary } from "@/lib/types/household";
import { formatDateTime } from "@/lib/util/format";

interface HouseholdInvitationsProps {
	initialInvitations: HouseholdInvitationSummary[];
}

export function HouseholdInvitations({ initialInvitations }: HouseholdInvitationsProps) {
	const [invitations, setInvitations] = useState(initialInvitations);
	const [role, setRole] = useState<HouseholdRole>("member");
	const [link, setLink] = useState<{ id: string; url: string } | null>(null);
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();

	function create() {
		setError("");
		setMessage("");
		startTransition(async () => {
			const result = await createInvitation(role);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			const { token, ...summary } = result.val.invitation;
			setInvitations((current) => [summary, ...current]);
			setLink({ id: summary.id, url: `${window.location.origin}/invitations/${token}` });
			setMessage(
				"Comparte este enlace solo con la persona invitada. Sirve una vez durante 7 días.",
			);
		});
	}

	function revoke(id: string) {
		setError("");
		setMessage("");
		startTransition(async () => {
			const result = await revokeInvitation(id);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			setInvitations((current) => current.filter((invitation) => invitation.id !== id));
			setLink((current) => (current?.id === id ? null : current));
			setMessage("La invitación fue anulada.");
		});
	}

	async function copy() {
		try {
			if (link) await navigator.clipboard.writeText(link.url);
			setMessage("Enlace copiado.");
		} catch {
			setMessage("Copia el enlace manualmente.");
		}
	}

	return (
		<section
			aria-labelledby="household-invitations-title"
			className="border-line bg-paper/85 shadow-card mt-6 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<Link2 aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<h2
						className="font-display scroll-mt-8 text-2xl font-semibold [overflow-wrap:anywhere]"
						id="household-invitations-title"
						tabIndex={-1}
					>
						Invitar con enlace
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6">
						Al abrir el enlace, la persona invitada puede usar su cuenta o crear una.
					</p>
				</div>
			</div>
			<div className="mt-6 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
				<SelectField
					disabled={pending}
					id="invitation-role"
					label="Rol de la persona invitada"
					onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "member")}
					value={role}
				>
					<option value="member">{HOUSEHOLD_ROLE_LABELS.member}</option>
					<option value="admin">{HOUSEHOLD_ROLE_LABELS.admin}</option>
				</SelectField>
				<Button disabled={pending} onClick={create}>
					{pending ? (
						<LoaderCircle aria-hidden className="animate-spin" size={16} />
					) : (
						<Link2 aria-hidden size={16} />
					)}
					Crear enlace
				</Button>
			</div>
			{link ? (
				<div className="border-line bg-paper-strong/60 mt-4 flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border p-3">
					<code className="min-w-0 flex-1 basis-48 text-xs break-all">{link.url}</code>
					<Button onClick={copy} variant="secondary">
						<Copy aria-hidden size={16} /> Copiar
					</Button>
				</div>
			) : null}
			<div className="mt-3 min-h-5">
				{message ? (
					<p className="text-ink-muted text-sm" role="status">
						{message}
					</p>
				) : null}
			</div>
			{error ? (
				<p className="text-danger mt-1 text-sm" role="alert">
					{error}
				</p>
			) : null}
			{invitations.length ? (
				<ul className="mt-4 grid gap-2">
					{invitations.map((invitation) => (
						<li
							className="border-line flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2 text-sm"
							key={invitation.id}
						>
							<span className="min-w-0">
								{HOUSEHOLD_ROLE_LABELS[invitation.role]} · vence{" "}
								{formatDateTime(invitation.expiresAt)}
							</span>
							<Button
								aria-label="Anular invitación"
								className="size-11 p-0"
								disabled={pending}
								onClick={() => revoke(invitation.id)}
								variant="ghost"
							>
								<Trash2 aria-hidden size={16} />
							</Button>
						</li>
					))}
				</ul>
			) : null}
		</section>
	);
}
