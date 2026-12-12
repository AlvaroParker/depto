"use client";

import { MailCheck } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { AuthCard, authPrimaryLinkClassName, AuthText } from "@/components/auth/auth-card";
import { useLinkToken } from "@/components/auth/use-link-token";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { verifyEmail } from "@/lib/api/account-access";

export function EmailVerification() {
	const token = useLinkToken();
	return <VerifyWithToken key={token} token={token} />;
}

/** Mail scanners open links on their own, so only a person's click confirms the address. */
function VerifyWithToken({ token }: { token: string | null }) {
	const [outcome, setOutcome] = useState<
		{ kind: "invalid" } | { email: string; kind: "verified"; username: string } | null
	>(null);
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();

	function verify() {
		setError("");
		startTransition(async () => {
			const result = await verifyEmail(token ?? "");
			if (result.ok) setOutcome({ kind: "verified", ...result.val });
			else if (result.val.code === "LINK_INVALID") setOutcome({ kind: "invalid" });
			else setError(result.val.message);
		});
	}

	if (outcome?.kind === "verified") {
		return (
			<AuthCard focusTitle key="verified" title="Tu correo está verificado">
				<AuthText>
					Usaremos <strong className="text-ink">{outcome.email}</strong> para recuperar la cuenta{" "}
					<strong>{outcome.username}</strong> si olvidas la contraseña.
				</AuthText>
				<Link className={authPrimaryLinkClassName} href="/settings">
					Ir a Ajustes
				</Link>
			</AuthCard>
		);
	}
	if (outcome?.kind === "invalid") {
		return (
			<AuthCard focusTitle key="invalid" title="Este enlace ya no sirve">
				<AuthText>
					Puede haber vencido. También deja de servir si cambias tu correo o tu contraseña. Pide
					otro en Ajustes, en la sección Correo.
				</AuthText>
				<Link className={authPrimaryLinkClassName} href="/settings">
					Ir a Ajustes
				</Link>
			</AuthCard>
		);
	}
	return (
		<AuthCard key="confirm" title="Verifica tu correo">
			<AuthText>
				Confirma que recibiste este enlace. Así podrás recuperar tu cuenta si olvidas la contraseña.
			</AuthText>
			<div className="mt-7 grid gap-4">
				{error ? <FormAlert>{error}</FormAlert> : null}
				<Button className="w-full" disabled={pending || token === null} onClick={verify}>
					<MailCheck aria-hidden size={18} />
					{pending ? "Verificando…" : "Verificar correo"}
				</Button>
			</div>
		</AuthCard>
	);
}
