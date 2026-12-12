"use client";

import { LoaderCircle, Mail, Save, Send } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useId, useState, useSyncExternalStore, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { focusLinkedSection } from "@/components/settings/focus-linked-section";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { useInvalidFieldFocus } from "@/components/ui/use-invalid-field-focus";
import { changeEmail, sendEmailVerification } from "@/lib/api/account-access";
import type { EmailChangeResponse } from "@/lib/types/account-email";

const subscribe = () => () => undefined;

interface EmailSettingsProps {
	email: string | null;
	/** Whether this installation can send the verification and recovery links. */
	mailAvailable: boolean;
	verified: boolean;
}

function savedNotice({ email, verification }: EmailChangeResponse): string {
	switch (verification) {
		case "unchanged":
			return `Tu correo ${email} ya estaba guardado.`;
		case "sent":
			return `Guardamos tu correo y enviamos un enlace a ${email}. Ábrelo y pulsa «Verificar correo».`;
		case "limited":
			return "Guardamos tu correo. Alcanzaste el límite de solicitudes. Espera hasta una hora para pedir otro enlace.";
		case "mail_unavailable":
			return "Guardamos tu correo. Quedará sin verificar mientras la instalación no pueda enviar correos.";
		default:
			return "Guardamos tu correo, pero no pudimos enviar el enlace. Inténtalo de nuevo en unos minutos.";
	}
}

/** The address that receives expense notices and, once verified, can recover the account. */
export function EmailSettings({ email, mailAvailable, verified }: EmailSettingsProps) {
	const router = useRouter();
	const formId = useId();
	const [editing, setEditing] = useState(email === null);
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [notice, setNotice] = useState("");
	const [pendingAction, setPendingAction] = useState<"change" | "send" | null>(null);
	const [pending, startTransition] = useTransition();
	const formRef = useInvalidFieldFocus(pending, errors);
	// Without a saved address the password form is visible before hydration.
	const hydrated = useSyncExternalStore(
		subscribe,
		() => true,
		() => false,
	);
	const disabled = !hydrated || pending;

	function clearFeedback() {
		setErrors({});
		setNotice("");
	}

	function sendLink() {
		if (!email) return;
		clearFeedback();
		setPendingAction("send");
		startTransition(async () => {
			const result = await sendEmailVerification(email);
			// Another tab may have changed or verified the address in the meantime.
			router.refresh();
			if (result.err) {
				setErrors({ form: [result.val.message] });
				return;
			}
			setNotice(
				`Enviamos un enlace a ${email}. Ábrelo y pulsa «Verificar correo» antes de 24 horas.`,
			);
		});
	}

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		clearFeedback();
		setPendingAction("change");
		startTransition(async () => {
			const result = await changeEmail({
				currentPassword: String(data.get("currentPassword") ?? ""),
				email: String(data.get("email") ?? ""),
				previousEmail: email,
			});
			if (result.err) {
				setErrors(result.val.errors ?? { form: [result.val.message] });
				// The server may have saved the change before the connection was lost.
				if (!result.val.errors) router.refresh();
				return;
			}
			setEditing(false);
			setNotice(savedNotice(result.val));
			router.refresh();
		});
	}

	let explanation: string;
	if (!mailAvailable) {
		explanation = `Esta instalación no puede enviar correos por ahora. Mientras tanto, no podrás ${verified ? "" : "verificar tu correo ni "}recuperar tu cuenta si olvidas la contraseña.`;
	} else if (email === null) {
		explanation =
			"Agrega un correo para recuperar tu cuenta si olvidas la contraseña y recibir avisos de gastos.";
	} else if (verified) {
		explanation = "Si olvidas tu contraseña, enviaremos el enlace de recuperación a este correo.";
	} else {
		explanation =
			"Verifícalo para poder recuperar tu cuenta. Si olvidas la contraseña antes, no podremos enviarte un enlace.";
	}

	return (
		<section
			aria-labelledby="email-settings-title"
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 scroll-mt-4 rounded-3xl border p-4 sm:p-7"
			id="correo"
			ref={focusLinkedSection}
			tabIndex={-1}
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<Mail aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
						<h2 className="font-display text-2xl font-semibold" id="email-settings-title">
							Correo
						</h2>
						{email === null ? (
							<Badge tone="pending">Falta agregarlo</Badge>
						) : verified ? (
							<Badge tone="paid">Verificado</Badge>
						) : (
							<Badge tone="pending">Sin verificar</Badge>
						)}
					</div>
					{email ? (
						<p className="mt-2 text-sm font-semibold [overflow-wrap:anywhere]">{email}</p>
					) : null}
					<p className="text-ink-muted mt-1 text-sm leading-6">{explanation}</p>
				</div>
			</div>

			<div className="mt-5 min-h-10 sm:min-h-5">
				{notice ? (
					<p className="text-positive-strong text-sm [overflow-wrap:anywhere]" role="status">
						{notice}
					</p>
				) : errors.form ? (
					<p className="text-danger text-sm" role="alert">
						{errors.form[0]}
					</p>
				) : null}
			</div>

			{email ? (
				<div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
					<Button
						aria-controls={formId}
						aria-expanded={editing}
						disabled={pending}
						onClick={() => {
							clearFeedback();
							setEditing((value) => !value);
						}}
						variant="secondary"
					>
						{editing ? "Cancelar cambio" : "Cambiar correo"}
					</Button>
					{!verified && mailAvailable && !editing ? (
						<Button disabled={pending} onClick={sendLink}>
							{pending && pendingAction === "send" ? (
								<LoaderCircle aria-hidden className="animate-spin" size={16} />
							) : (
								<Send aria-hidden size={16} />
							)}
							{pending && pendingAction === "send" ? "Enviando…" : "Enviar enlace de verificación"}
						</Button>
					) : null}
				</div>
			) : null}

			<form
				className={editing ? "mt-5 grid gap-5" : "hidden"}
				id={formId}
				method="post"
				noValidate
				onSubmit={submit}
				ref={formRef}
			>
				{editing ? (
					<>
						<div className="grid items-start gap-5 sm:grid-cols-2">
							<Field
								autoCapitalize="none"
								autoComplete="email"
								disabled={disabled}
								error={errors.email?.[0]}
								hint={
									!mailAvailable
										? "El correo nuevo quedará sin verificar hasta que se pueda enviar el enlace."
										: verified
											? "Para verificar el correo nuevo, abre el enlace que te enviaremos y pulsa «Verificar correo»."
											: undefined
								}
								id="email-settings-email"
								label={email ? "Correo nuevo" : "Tu correo"}
								name="email"
								required
								type="email"
							/>
							<Field
								autoComplete="current-password"
								disabled={disabled}
								error={errors.currentPassword?.[0]}
								hint="Confirma que eres tú."
								id="email-settings-password"
								label="Tu contraseña"
								name="currentPassword"
								required
								type="password"
							/>
						</div>
						<div className="flex justify-end">
							<Button className="w-full sm:w-auto" disabled={disabled} type="submit">
								{pending ? (
									<LoaderCircle aria-hidden className="animate-spin" size={16} />
								) : (
									<Save aria-hidden size={16} />
								)}
								{pending ? "Guardando…" : "Guardar correo"}
							</Button>
						</div>
					</>
				) : null}
			</form>
		</section>
	);
}
