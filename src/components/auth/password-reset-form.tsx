"use client";

import { KeyRound } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useEffect, useState, useTransition } from "react";
import {
	AuthCard,
	authLinkClassName,
	authPrimaryLinkClassName,
	AuthText,
} from "@/components/auth/auth-card";
import { useLinkToken } from "@/components/auth/use-link-token";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormAlert } from "@/components/ui/form-alert";
import { Skeleton } from "@/components/ui/skeleton";
import { useInvalidFieldFocus } from "@/components/ui/use-invalid-field-focus";
import { checkPasswordReset, resetPassword } from "@/lib/api/account-access";

export function PasswordResetForm() {
	const token = useLinkToken();
	// Another link opened in the same tab only changes the fragment, so it starts over.
	return token === null ? <CheckingLink /> : <ResetWithToken key={token} token={token} />;
}

function CheckingLink() {
	return (
		<AuthCard title="Elige una contraseña nueva">
			<p className="text-ink-muted mt-3 text-sm leading-6" role="status">
				Revisando el enlace…
			</p>
			<div aria-hidden className="mt-7 grid gap-5">
				<Skeleton className="h-20 rounded-xl" />
				<Skeleton className="h-20 rounded-xl" />
				<Skeleton className="h-11 rounded-full" />
			</div>
		</AuthCard>
	);
}

type LinkState =
	| { kind: "checking" }
	| { kind: "done" }
	| { kind: "invalid" }
	| { kind: "unreachable"; message: string }
	| { kind: "valid"; username: string };

function ResetWithToken({ token }: { token: string }) {
	const [link, setLink] = useState<LinkState>({ kind: "checking" });
	const [attempt, setAttempt] = useState(0);
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [pending, startTransition] = useTransition();
	const formRef = useInvalidFieldFocus(pending, errors);

	useEffect(() => {
		let current = true;
		void checkPasswordReset(token).then((result) => {
			if (!current) return;
			if (result.ok) setLink({ kind: "valid", username: result.val.username });
			else if (result.val.code === "LINK_INVALID") setLink({ kind: "invalid" });
			else setLink({ kind: "unreachable", message: result.val.message });
		});
		return () => {
			current = false;
		};
	}, [attempt, token]);

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		setErrors({});
		startTransition(async () => {
			const result = await resetPassword({
				newPassword: String(data.get("newPassword") ?? ""),
				newPasswordConfirmation: String(data.get("newPasswordConfirmation") ?? ""),
				token,
			});
			if (result.ok) setLink({ kind: "done" });
			else if (result.val.code === "LINK_INVALID") setLink({ kind: "invalid" });
			else setErrors(result.val.errors ?? { form: [result.val.message] });
		});
	}

	if (link.kind === "checking") return <CheckingLink />;
	if (link.kind === "done") {
		return (
			<AuthCard focusTitle key="done" title="Tu contraseña cambió">
				<AuthText>
					Cerramos tus sesiones, desconectamos tus aplicaciones y anulamos tus invitaciones
					pendientes. Ingresa con la contraseña nueva para continuar. Si agotaste los intentos de
					ingreso en esta conexión, espera hasta 15 minutos.
				</AuthText>
				{/* A full load, so nothing rendered for the closed session stays on screen. */}
				<a className={authPrimaryLinkClassName} href="/login">
					Ingresar
				</a>
			</AuthCard>
		);
	}
	if (link.kind === "invalid") {
		return (
			<AuthCard focusTitle key="invalid" title="Este enlace ya no sirve">
				<AuthText>
					Puede haber vencido o ya se usó. También deja de servir si cambias tu correo o tu
					contraseña. Si acabas de cambiarla, ingresa con la nueva.
				</AuthText>
				<Link className={authPrimaryLinkClassName} href="/recover">
					Pedir otro enlace
				</Link>
				<Link className={`${authLinkClassName} mt-3`} href="/login">
					Volver a ingresar
				</Link>
			</AuthCard>
		);
	}
	if (link.kind === "unreachable") {
		return (
			<AuthCard focusTitle key="unreachable" title="No pudimos revisar el enlace">
				<AuthText>{link.message}</AuthText>
				<Button
					className="mt-7 w-full"
					onClick={() => {
						setLink({ kind: "checking" });
						setAttempt((value) => value + 1);
					}}
				>
					Reintentar
				</Button>
				<Link className={`${authLinkClassName} mt-3`} href="/login">
					Volver a ingresar
				</Link>
			</AuthCard>
		);
	}
	return (
		<AuthCard key="form" title="Elige una contraseña nueva">
			<AuthText>
				Para la cuenta <strong className="text-ink">{link.username}</strong>. Al guardarla se
				cerrarán tus sesiones, se desconectarán tus aplicaciones y se anularán las invitaciones que
				enviaste y nadie ha usado.
			</AuthText>
			<form className="mt-7 grid gap-5" method="post" noValidate onSubmit={submit} ref={formRef}>
				{/* Lets password managers update the right entry. */}
				<input
					autoComplete="username"
					className="hidden"
					name="username"
					readOnly
					type="text"
					value={link.username}
				/>
				<Field
					autoComplete="new-password"
					disabled={pending}
					error={errors.newPassword?.[0]}
					hint="Mínimo 12 caracteres."
					id="newPassword"
					label="Contraseña nueva"
					minLength={12}
					name="newPassword"
					required
					type="password"
				/>
				<Field
					autoComplete="new-password"
					disabled={pending}
					error={errors.newPasswordConfirmation?.[0]}
					id="newPasswordConfirmation"
					label="Repetir contraseña nueva"
					name="newPasswordConfirmation"
					required
					type="password"
				/>
				{errors.form ? <FormAlert>{errors.form[0]}</FormAlert> : null}
				<Button className="w-full" disabled={pending} type="submit">
					<KeyRound aria-hidden size={18} />
					{pending ? "Guardando…" : "Guardar contraseña"}
				</Button>
			</form>
		</AuthCard>
	);
}
