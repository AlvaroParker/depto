"use client";

import { KeyRound, LoaderCircle, Save } from "lucide-react";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";

interface PasswordSettingsProps {
	/** Whether this device stays remembered after the change signs it in again. */
	remembered: boolean;
	username: string;
}

export function PasswordSettings({ remembered, username }: PasswordSettingsProps) {
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();
	const router = useRouter();

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const form = event.currentTarget;
		const data = new FormData(form);
		setErrors({});
		setNotice("");
		startTransition(async () => {
			const result = await apiRequest<null>("/api/profile/password", {
				body: JSON.stringify(Object.fromEntries(data)),
				method: "PUT",
			});
			if (result.err) {
				setErrors(result.val.errors ?? { form: [result.val.message] });
				return;
			}
			// The change ends every earlier session, this one included, so sign this tab back in.
			const renewed = await signIn("credentials", {
				password: String(data.get("newPassword")),
				redirect: false,
				remember: String(remembered),
				username,
			});
			if (renewed?.error) {
				router.push("/login");
				return;
			}
			form.reset();
			setNotice("Tu contraseña fue actualizada. Las otras sesiones se cerraron.");
			router.refresh();
		});
	}

	return (
		<section
			aria-labelledby="password-settings-title"
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<KeyRound aria-hidden size={21} />
				</span>
				<h2
					className="font-display min-w-0 flex-1 basis-32 text-2xl font-semibold"
					id="password-settings-title"
				>
					Tu contraseña
				</h2>
			</div>
			<form className="mt-6 grid gap-5" method="post" noValidate onSubmit={submit}>
				<Field
					autoComplete="current-password"
					disabled={pending}
					error={errors.currentPassword?.[0]}
					id="current-password"
					label="Contraseña actual"
					name="currentPassword"
					required
					type="password"
				/>
				<div className="grid items-start gap-5 sm:grid-cols-2">
					<Field
						autoComplete="new-password"
						disabled={pending}
						error={errors.newPassword?.[0]}
						hint="Mínimo 12 caracteres."
						id="new-password"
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
						id="new-password-confirmation"
						label="Repetir contraseña nueva"
						name="newPasswordConfirmation"
						required
						type="password"
					/>
				</div>
				<div className="min-h-5">
					{notice ? (
						<p className="text-positive-strong text-sm" role="status">
							{notice}
						</p>
					) : errors.form ? (
						<p className="text-danger text-sm" role="alert">
							{errors.form[0]}
						</p>
					) : null}
				</div>
				<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
					<Link
						className="text-accent-strong focus-visible:outline-accent inline-flex min-h-11 items-center justify-center rounded-lg text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
						href="/recover"
					>
						Olvidé mi contraseña
					</Link>
					<Button className="w-full sm:w-auto" disabled={pending} type="submit">
						{pending ? (
							<LoaderCircle aria-hidden className="animate-spin" size={16} />
						) : (
							<Save aria-hidden size={16} />
						)}
						{pending ? "Guardando…" : "Cambiar contraseña"}
					</Button>
				</div>
			</form>
		</section>
	);
}
