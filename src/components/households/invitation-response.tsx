"use client";

import { LogIn, UserPlus } from "lucide-react";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { acceptInvitation, registerWithInvitation } from "@/lib/api/households";

interface InvitationResponseProps {
	loginHref: string;
	/** The signed-in username, or null for a visitor without a session. */
	signedInAs: { id: string; username: string } | null;
	token: string;
}

export function InvitationResponse({ loginHref, signedInAs, token }: InvitationResponseProps) {
	const router = useRouter();
	const [error, setError] = useState("");
	const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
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

	// onSubmit, not a form action: React resets action forms, which would erase a rejected entry.
	function register(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const formData = new FormData(event.currentTarget);
		setError("");
		setFieldErrors({});
		const username = String(formData.get("username") ?? "");
		const password = String(formData.get("password") ?? "");
		startTransition(async () => {
			const result = await registerWithInvitation({
				displayName: String(formData.get("displayName") ?? ""),
				email: String(formData.get("email") ?? ""),
				password,
				passwordConfirmation: String(formData.get("passwordConfirmation") ?? ""),
				token,
				username,
			});
			if (result.err) {
				setError(result.val.message);
				setFieldErrors(result.val.errors ?? {});
				return;
			}
			const signedIn = await signIn("credentials", { password, redirect: false, username });
			router.replace(signedIn?.error ? "/login" : "/");
			router.refresh();
		});
	}

	const errorMessage = error ? (
		<p
			className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
			role="alert"
		>
			{error}
		</p>
	) : null;

	if (signedInAs) {
		return (
			<div className="grid gap-4">
				<p className="text-ink-muted text-sm">
					Te unirás con la cuenta <strong className="text-ink">@{signedInAs.username}</strong>.
				</p>
				{errorMessage}
				<Button disabled={pending} onClick={join}>
					<UserPlus aria-hidden size={18} /> {pending ? "Uniéndote…" : "Unirme a la casa"}
				</Button>
			</div>
		);
	}

	return (
		<div className="grid gap-6">
			<Link
				className="border-line-strong bg-paper inline-flex min-h-12 items-center justify-center gap-2 rounded-full border px-5 text-sm font-semibold"
				href={loginHref}
			>
				<LogIn aria-hidden size={18} /> Ya tengo una cuenta
			</Link>
			<div className="border-line border-t pt-6">
				<h2 className="font-display text-2xl font-semibold">Crear una cuenta</h2>
				<form className="mt-5 grid gap-5" method="post" onSubmit={register}>
					<Field
						autoComplete="name"
						error={fieldErrors.displayName?.[0]}
						id="displayName"
						label="Tu nombre"
						name="displayName"
						required
					/>
					<Field
						autoCapitalize="none"
						autoComplete="username"
						error={fieldErrors.username?.[0]}
						id="username"
						label="Usuario"
						name="username"
						required
					/>
					<Field
						autoCapitalize="none"
						autoComplete="email"
						error={fieldErrors.email?.[0]}
						id="email"
						label="Correo"
						name="email"
						required
						type="email"
					/>
					<div className="grid gap-5 sm:grid-cols-2">
						<Field
							autoComplete="new-password"
							error={fieldErrors.password?.[0]}
							hint="Mínimo 12 caracteres."
							id="password"
							label="Contraseña"
							minLength={12}
							name="password"
							required
							type="password"
						/>
						<Field
							autoComplete="new-password"
							error={fieldErrors.passwordConfirmation?.[0]}
							id="passwordConfirmation"
							label="Repetir contraseña"
							minLength={12}
							name="passwordConfirmation"
							required
							type="password"
						/>
					</div>
					{errorMessage}
					<Button disabled={pending} type="submit">
						<UserPlus aria-hidden size={18} />{" "}
						{pending ? "Creando cuenta…" : "Crear cuenta y unirme"}
					</Button>
				</form>
			</div>
		</div>
	);
}
