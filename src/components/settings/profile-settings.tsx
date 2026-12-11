"use client";

import { LoaderCircle, Save, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { updateProfile } from "@/lib/api/users";

interface ProfileSettingsProps {
	displayName: string;
	email: string;
	username: string;
}

/** The account's own profile. It is the same in every household the person belongs to. */
export function ProfileSettings({ displayName, email, username }: ProfileSettingsProps) {
	const router = useRouter();
	const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		setErrors({});
		setNotice("");
		startTransition(async () => {
			const result = await updateProfile({
				displayName: String(data.get("displayName") ?? ""),
				email: String(data.get("email") ?? ""),
				username: String(data.get("username") ?? ""),
			});
			if (result.err) {
				setErrors(result.val.errors ?? { form: [result.val.message] });
				return;
			}
			setNotice("Tus datos fueron actualizados.");
			router.refresh();
		});
	}

	return (
		<section
			aria-labelledby="profile-settings-title"
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<UserRound aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<h2 className="font-display text-2xl font-semibold" id="profile-settings-title">
						Tus datos
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6">
						Se muestran en todas tus casas. Solo tú puedes cambiarlos.
					</p>
				</div>
			</div>
			<form className="mt-6 grid gap-5" noValidate onSubmit={submit}>
				<Field
					autoComplete="name"
					defaultValue={displayName}
					disabled={pending}
					error={errors.displayName?.[0]}
					id="profile-displayName"
					label="Nombre visible"
					name="displayName"
					required
				/>
				<div className="grid gap-5 sm:grid-cols-2">
					<Field
						autoCapitalize="none"
						autoComplete="username"
						defaultValue={username}
						disabled={pending}
						error={errors.username?.[0]}
						id="profile-username"
						label="Usuario"
						name="username"
						required
					/>
					<Field
						autoCapitalize="none"
						autoComplete="email"
						defaultValue={email}
						disabled={pending}
						error={errors.email?.[0]}
						id="profile-email"
						label="Correo"
						name="email"
						required
						type="email"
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
				<div className="flex justify-end">
					<Button className="w-full sm:w-auto" disabled={pending} type="submit">
						{pending ? (
							<LoaderCircle aria-hidden className="animate-spin" size={16} />
						) : (
							<Save aria-hidden size={16} />
						)}
						{pending ? "Guardando…" : "Guardar datos"}
					</Button>
				</div>
			</form>
		</section>
	);
}
