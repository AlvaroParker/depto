"use client";

import { Mail } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useState, useTransition } from "react";
import { AuthCard, authLinkClassName, AuthText } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormAlert } from "@/components/ui/form-alert";
import { useInvalidFieldFocus } from "@/components/ui/use-invalid-field-focus";
import { requestPasswordRecovery } from "@/lib/api/account-access";

export function PasswordRecoveryForm({ back }: { back: { href: string; label: string } }) {
	const [step, setStep] = useState<"form" | "requested" | "retry">("form");
	const [previousIdentifier, setPreviousIdentifier] = useState("");
	const [fieldError, setFieldError] = useState("");
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();
	const formRef = useInvalidFieldFocus(pending, fieldError);

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const identifier = String(new FormData(event.currentTarget).get("identifier") ?? "");
		setError("");
		setFieldError("");
		startTransition(async () => {
			const result = await requestPasswordRecovery(identifier);
			if (result.ok) {
				setPreviousIdentifier(identifier);
				setStep("requested");
				return;
			}
			const invalid = result.val.errors?.identifier?.[0];
			if (invalid) setFieldError(invalid);
			else setError(result.val.message);
		});
	}

	if (step === "requested") {
		return (
			<AuthCard focusTitle key="requested" title="Revisa tu correo">
				<AuthText>
					Si esa cuenta existe y tiene un correo verificado, recibirás un enlace para elegir otra
					contraseña. Vence en 30 minutos.
				</AuthText>
				<h2 className="mt-7 text-sm font-semibold">Si no llega en unos minutos</h2>
				<ul className="text-ink-muted mt-2 grid list-disc gap-2 pl-5 text-sm leading-6">
					<li>Busca en la carpeta de spam y confirma que escribiste bien tus datos.</li>
					<li>
						Si nunca verificaste tu correo, no podemos enviarte el enlace. Si tienes la sesión
						abierta en otro dispositivo, verifícalo ahí en Ajustes y vuelve a pedirlo.
					</li>
					<li>
						Si no tienes otra sesión abierta, pide ayuda a quien mantiene la aplicación. Quien te
						invitó puede ayudarte a contactar a esa persona.
					</li>
				</ul>
				<div className="mt-7 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
					<Button onClick={() => setStep("retry")} variant="secondary">
						Intentar de nuevo
					</Button>
					<Link className={`${authLinkClassName} justify-center`} href={back.href}>
						{back.label}
					</Link>
				</div>
			</AuthCard>
		);
	}

	return (
		<AuthCard focusTitle={step === "retry"} key="form" title="Recupera tu cuenta">
			<AuthText>
				Te enviaremos un enlace para elegir otra contraseña. Solo podemos enviarlo a un correo que
				hayas verificado antes.
			</AuthText>
			<form className="mt-7 grid gap-5" method="post" noValidate onSubmit={submit} ref={formRef}>
				<Field
					autoCapitalize="none"
					autoComplete="username"
					defaultValue={previousIdentifier}
					disabled={pending}
					error={fieldError || undefined}
					id="identifier"
					label="Usuario o correo"
					maxLength={254}
					name="identifier"
					required
					spellCheck={false}
				/>
				{error ? <FormAlert>{error}</FormAlert> : null}
				<Button className="w-full" disabled={pending} type="submit">
					<Mail aria-hidden size={18} />
					{pending ? "Enviando…" : "Enviar enlace"}
				</Button>
			</form>
			<Link className={`${authLinkClassName} mt-4`} href={back.href}>
				{back.label}
			</Link>
		</AuthCard>
	);
}
