"use client";

import { Check, House, LoaderCircle, LogOut, Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { createHousehold, leaveHousehold, selectHousehold } from "@/lib/api/households";
import { HOUSEHOLD_ROLE_LABELS } from "@/lib/const/roles";
import type { HouseholdMembership } from "@/lib/types/household";

interface HouseholdChooserProps {
	currentHouseholdId: string | null;
	next: string;
	memberships: HouseholdMembership[];
}

export function HouseholdChooser({ currentHouseholdId, memberships, next }: HouseholdChooserProps) {
	const router = useRouter();
	const [name, setName] = useState("");
	const [nameError, setNameError] = useState("");
	const [error, setError] = useState("");
	const [leaving, setLeaving] = useState<HouseholdMembership | null>(null);
	const [leaveError, setLeaveError] = useState("");
	const [pending, startTransition] = useTransition();

	function open(householdId: string) {
		setError("");
		startTransition(async () => {
			const result = await selectHousehold(householdId);
			if (result.err) {
				setError(result.val.message);
				return;
			}
			router.push(next);
			router.refresh();
		});
	}

	function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setNameError("");
		setError("");
		startTransition(async () => {
			const result = await createHousehold(name);
			if (result.err) {
				setNameError(result.val.errors?.name?.[0] ?? "");
				if (!result.val.errors?.name) setError(result.val.message);
				return;
			}
			router.push("/");
			router.refresh();
		});
	}

	function confirmLeave() {
		if (!leaving) return;
		setLeaveError("");
		startTransition(async () => {
			const result = await leaveHousehold(leaving.householdId);
			if (result.err) {
				setLeaveError(result.val.message);
				return;
			}
			setLeaving(null);
			router.refresh();
		});
	}

	const leavingIsOnlyMembership = memberships.length === 1;

	return (
		<>
			{memberships.length ? (
				<ul className="mt-8 grid gap-3" aria-label="Casas en las que participas">
					{memberships.map((membership) => {
						const current = membership.householdId === currentHouseholdId;
						return (
							<li
								className="border-line bg-paper/90 flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border p-4 sm:p-5"
								key={membership.householdId}
							>
								<span className="bg-accent/10 text-accent-strong grid size-11 shrink-0 place-items-center rounded-2xl">
									<House aria-hidden size={20} />
								</span>
								<div className="min-w-0 flex-1 basis-40">
									<p className="font-semibold [overflow-wrap:anywhere]">
										{membership.householdName}
									</p>
									<div className="mt-1 flex flex-wrap items-center gap-2">
										<Badge>{HOUSEHOLD_ROLE_LABELS[membership.role]}</Badge>
										{current ? (
											<span className="text-positive-strong flex items-center gap-1 text-xs font-semibold">
												<Check aria-hidden size={14} /> Casa actual
											</span>
										) : null}
									</div>
								</div>
								<div className="flex shrink-0 items-center gap-1">
									{current ? null : (
										<Button disabled={pending} onClick={() => open(membership.householdId)}>
											Abrir
										</Button>
									)}
									<Button
										aria-label={`Salir de ${membership.householdName}`}
										className="size-11 p-0"
										disabled={pending}
										onClick={() => {
											setLeaveError("");
											setLeaving(membership);
										}}
										variant="ghost"
									>
										<LogOut aria-hidden size={18} />
									</Button>
								</div>
							</li>
						);
					})}
				</ul>
			) : null}
			{error ? (
				<p className="text-danger mt-4 text-sm" role="alert">
					{error}
				</p>
			) : null}

			<section
				aria-labelledby="create-household-title"
				className="border-line bg-paper/85 shadow-card mt-8 rounded-3xl border p-4 sm:p-7"
			>
				<h2 className="font-display text-2xl font-semibold" id="create-household-title">
					Crear una casa
				</h2>
				<p className="text-ink-muted mt-1 text-sm leading-6">
					Serás su primera persona administradora y participarás en sus gastos como cualquier otra.
				</p>
				<form
					className="mt-5 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
					noValidate
					onSubmit={create}
				>
					<Field
						disabled={pending}
						error={nameError || undefined}
						id="household-name"
						label="Nombre de la casa"
						maxLength={80}
						onChange={(event) => {
							setName(event.target.value);
							setNameError("");
						}}
						required
						value={name}
					/>
					<Button className="sm:mt-7" disabled={pending} type="submit">
						{pending ? (
							<LoaderCircle aria-hidden className="animate-spin" size={16} />
						) : (
							<Plus aria-hidden size={16} />
						)}
						Crear casa
					</Button>
				</form>
			</section>

			<Dialog
				description={
					leaving
						? `Dejarás de tener acceso a ${leaving.householdName} y sus aplicaciones conectadas a esa casa se desconectarán. Tus gastos y pagos históricos se conservan, y desde esta página podrás seguir viendo y pagando lo que te quede pendiente. Si eres la única persona en la casa, se cerrará y nadie podrá volver a abrirla.${
								leavingIsOnlyMembership
									? " Es tu única casa: no tendrás acceso a gastos hasta crear o unirte a otra."
									: ""
							}`
						: undefined
				}
				onClose={() => {
					if (!pending) setLeaving(null);
				}}
				open={Boolean(leaving)}
				title="Salir de la casa"
			>
				<div className="grid gap-5">
					{leaving?.householdId === currentHouseholdId ? (
						<p className="text-sm">
							¿Quieres dejar todo claro antes?{" "}
							<Link
								className="text-accent-strong decoration-line-strong hover:decoration-accent font-semibold underline underline-offset-4"
								href="/departures"
							>
								Revisa tu salida
							</Link>
							.
						</p>
					) : null}
					<p className="text-sm">
						Los acuerdos entre varias personas que todavía no se aplican quedarán sin efecto. No
						transfieras más dinero por ellos.
					</p>
					{leaveError ? (
						<p
							className="border-danger/20 bg-danger/8 text-danger rounded-xl border px-4 py-3 text-sm"
							role="alert"
						>
							{leaveError}
						</p>
					) : null}
					<div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
						<Button disabled={pending} onClick={() => setLeaving(null)} variant="secondary">
							Cancelar
						</Button>
						<Button disabled={pending} onClick={confirmLeave} variant="danger">
							<LogOut aria-hidden size={17} /> {pending ? "Saliendo…" : "Salir de la casa"}
						</Button>
					</div>
				</div>
			</Dialog>
		</>
	);
}
