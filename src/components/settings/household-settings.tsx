"use client";

import { Building2, LoaderCircle, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { renameHousehold } from "@/lib/api/households";

interface HouseholdSettingsProps {
	initialName: string;
}

/** Household-wide settings that only the household's admins may change. */
export function HouseholdSettings({ initialName }: HouseholdSettingsProps) {
	const router = useRouter();
	const [name, setName] = useState(initialName);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [pending, startTransition] = useTransition();

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError("");
		setNotice("");
		startTransition(async () => {
			const result = await renameHousehold(name);
			if (result.err) {
				setError(result.val.errors?.name?.[0] ?? result.val.message);
				return;
			}
			setName(result.val.household.name);
			setNotice("El nombre de la casa fue actualizado.");
			router.refresh();
		});
	}

	return (
		<section
			aria-labelledby="household-settings-title"
			className="border-line bg-paper/85 shadow-card mt-8 max-w-full min-w-0 rounded-3xl border p-4 sm:p-7"
		>
			<div className="flex min-w-0 flex-wrap items-start gap-4">
				<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
					<Building2 aria-hidden size={21} />
				</span>
				<div className="min-w-0 flex-1 basis-32">
					<h2
						className="font-display text-2xl font-semibold [overflow-wrap:anywhere]"
						id="household-settings-title"
					>
						Datos de la casa
					</h2>
					<p className="text-ink-muted mt-1 text-sm leading-6">
						Así verán la casa sus integrantes y las aplicaciones conectadas.
					</p>
				</div>
			</div>
			<form className="mt-6 grid gap-5" noValidate onSubmit={submit}>
				<Field
					disabled={pending}
					error={error || undefined}
					id="household-name"
					label="Nombre de la casa"
					maxLength={80}
					onChange={(event) => {
						setName(event.target.value);
						setError("");
						setNotice("");
					}}
					required
					value={name}
				/>
				<div className="min-h-5">
					{notice ? (
						<p className="text-positive-strong text-sm" role="status">
							{notice}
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
						{pending ? "Guardando…" : "Guardar nombre"}
					</Button>
				</div>
			</form>
		</section>
	);
}
