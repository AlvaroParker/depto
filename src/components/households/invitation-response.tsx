"use client";

import { LogIn, UserPlus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AccountCreationForm } from "@/components/auth/account-creation-form";
import { Button } from "@/components/ui/button";
import { acceptInvitation } from "@/lib/api/households";

interface InvitationResponseProps {
	loginHref: string;
	/** The signed-in username, or null for a visitor without a session. */
	signedInAs: { id: string; username: string } | null;
	token: string;
}

export function InvitationResponse({ loginHref, signedInAs, token }: InvitationResponseProps) {
	const router = useRouter();
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();

	function join() {
		setError("");
		startTransition(async () => {
			if (!signedInAs) return;
			const result = await acceptInvitation(token, signedInAs.id);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			router.replace("/");
			router.refresh();
		});
	}

	if (signedInAs) {
		return (
			<div className="grid gap-4">
				<p className="text-ink-muted text-sm">
					Te unirás con la cuenta <strong className="text-ink">@{signedInAs.username}</strong>.
				</p>
				{error ? (
					<p
						className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
						role="alert"
					>
						{error}
					</p>
				) : null}
				<Button disabled={pending} onClick={join}>
					<UserPlus aria-hidden size={18} /> {pending ? "Uniéndote…" : "Unirme a la casa"}
				</Button>
			</div>
		);
	}

	return (
		<div className="grid gap-4 sm:gap-6">
			<Link
				className="border-line-strong bg-paper inline-flex min-h-12 items-center justify-center gap-2 rounded-full border px-5 text-sm font-semibold"
				href={loginHref}
			>
				<LogIn aria-hidden size={18} /> Ya tengo una cuenta
			</Link>
			<div className="border-line border-t pt-4 sm:pt-6">
				<h2 className="font-display mb-4 text-2xl font-semibold">Crear una cuenta</h2>
				<AccountCreationForm kind="join" token={token} />
			</div>
		</div>
	);
}
