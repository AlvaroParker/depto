"use client";

import { House } from "lucide-react";
import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import type { ApiResult } from "@/lib/api/client";
import { registerHousehold } from "@/lib/api/households";
import { bootstrapInstallation } from "@/lib/api/users";
import type { NewHouseholdInput } from "@/lib/types/user";

interface NewHouseholdFormProps {
	create: (input: NewHouseholdInput) => Promise<ApiResult<{ householdId: string }>>;
}

/** Creates an account and the household it will administer, then signs in. */
function NewHouseholdForm({ create }: NewHouseholdFormProps) {
	const router = useRouter();
	const formRef = useRef<HTMLFormElement>(null);
	const [formError, setFormError] = useState("");
	const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
	const [pending, startTransition] = useTransition();

	// The first rejected field may be off screen on a phone, far above the submit button.
	useEffect(() => {
		formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
	}, [fieldErrors]);

	// onSubmit, not a form action: React resets action forms, which would erase a rejected entry.
	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const formData = new FormData(event.currentTarget);
		setFormError("");
		setFieldErrors({});
		const username = String(formData.get("username") ?? "");
		const password = String(formData.get("password") ?? "");
		startTransition(async () => {
			const result = await create({
				displayName: String(formData.get("displayName") ?? ""),
				email: String(formData.get("email") ?? ""),
				householdName: String(formData.get("householdName") ?? ""),
				password,
				passwordConfirmation: String(formData.get("passwordConfirmation") ?? ""),
				username,
			});
			if (result.err) {
				setFormError(result.val.message);
				setFieldErrors(result.val.errors ?? {});
				return;
			}
			const signedIn = await signIn("credentials", { password, redirect: false, username });
			router.replace(signedIn?.error ? "/login" : "/");
			router.refresh();
		});
	}

	return (
		<form className="grid gap-5" method="post" onSubmit={submit} ref={formRef}>
			<Field
				autoComplete="off"
				error={fieldErrors.householdName?.[0]}
				hint="Por ejemplo, el nombre de la calle o del departamento."
				id="householdName"
				label="Nombre de la casa"
				maxLength={80}
				name="householdName"
				required
			/>
			<Field
				autoComplete="name"
				error={fieldErrors.displayName?.[0]}
				hint="Así te verán las demás personas de la casa."
				id="displayName"
				label="Tu nombre"
				maxLength={80}
				name="displayName"
				required
			/>
			<div className="grid gap-5 sm:grid-cols-2 sm:items-start">
				<Field
					autoCapitalize="none"
					autoComplete="username"
					error={fieldErrors.username?.[0]}
					hint="De 3 a 32 letras, números, puntos o guiones."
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
			</div>
			<div className="grid gap-5 sm:grid-cols-2 sm:items-start">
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
			<Button className="mt-1 w-full" disabled={pending} type="submit">
				<House aria-hidden size={18} />
				{pending ? "Creando la casa…" : "Crear la casa"}
			</Button>
			{/* Below the button, so it never moves the button away from the pointer. */}
			{formError ? (
				<p
					className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
					role="alert"
				>
					{formError}
				</p>
			) : null}
		</form>
	);
}

/** The first account of an empty installation. */
export function BootstrapForm() {
	return <NewHouseholdForm create={bootstrapInstallation} />;
}

/** Anyone else starting a household, with a creation link unless registration is public. */
export function RegistrationForm({ token }: { token?: string }) {
	return <NewHouseholdForm create={(input) => registerHousehold({ ...input, token })} />;
}
