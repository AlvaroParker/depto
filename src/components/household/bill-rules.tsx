"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, SelectField } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import { BillRuleInput, type BillRule, type BillInbox } from "@/lib/types/household-bills";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { HouseholdInformationItem } from "@/lib/types/household-information";

export interface RuleSettings {
	providers: Pick<HouseholdInformationItem, "id" | "title" | "providerName">[];
	kinds: ExpenseKind[];
}

export function BillRules({
	inbox,
	names,
	settings,
	saved,
	close,
}: {
	inbox: BillInbox;
	/** Labels that tell namesakes apart. */
	names: ReadonlyMap<string, string>;
	settings: RuleSettings;
	saved: (message: string) => void;
	close: () => void;
}) {
	const [selection, setSelection] = useState<BillRule | "new" | null>(
		inbox.rules.length ? null : "new",
	);
	const [newId] = useState(() => crypto.randomUUID());
	const router = useRouter();
	useEffect(() => {
		// A provider may have just been added in the directory tab. Keep the draft intact.
		const refresh = () => router.refresh();
		window.addEventListener("focus", refresh);
		return () => window.removeEventListener("focus", refresh);
	}, [router]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [generation, setGeneration] = useState(0);
	// The form keeps the version it was opened with, and saves compare its `updatedAt`.
	const rule = selection === "new" ? null : selection;
	const latest = rule && (inbox.rules.find((r) => r.id === rule.id) ?? null);
	const changed = rule !== null && latest?.updatedAt !== rule.updatedAt;
	useEffect(() => {
		// The recovery button leaves with the old version. Continue at the top of the form.
		if (generation) document.getElementById("label")?.focus();
	}, [generation]);
	function reload() {
		setSelection(latest);
		setError("");
		setGeneration((n) => n + 1);
	}
	const members = inbox.participants.filter((p) => p.active);
	const inactive =
		rule &&
		[...rule.participantIds, rule.responsibleId, rule.paidByParticipantId].some(
			(id) => id && !members.some((m) => m.id === id),
		);
	const archived = rule?.providerId && !settings.providers.some((p) => p.id === rule.providerId);
	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (changed) {
			event.currentTarget.querySelector<HTMLButtonElement>("[data-rule-recover]")?.focus();
			return;
		}
		const data = new FormData(event.currentTarget);
		const value = (name: string) => String(data.get(name) ?? "").trim() || undefined;
		const label = value("label");
		if (!label) return setError("Escribe el nombre de la cuenta.");
		const kindId = value("kindId");
		const merchantName = value("merchantName");
		const participantIds = data.getAll("participantIds");
		if (!participantIds.length) return setError("Elige al menos un integrante para la división.");
		const result = BillRuleInput.safeParse({
			id: rule?.id ?? newId,
			updatedAt: rule?.updatedAt ?? null,
			label,
			providerId: value("providerId"),
			responsibleId: value("responsibleId"),
			participantIds,
			startMonth: value("startMonth"),
			endMonth: value("endMonth"),
			intervalMonths: Number(value("intervalMonths")),
			dueDay: Number(value("dueDay")) || undefined,
			expectedAmountMinor: value("amount") ? Number(value("amount")) : undefined,
			enabled: data.has("enabled"),
			kindId,
			merchantName,
			paidByParticipantId: value("paidByParticipantId"),
			expenseName: value("expenseName") ?? (!kindId && !merchantName ? label : undefined),
		});
		if (!result.success) return setError(result.error.issues[0].message);
		setBusy(true);
		const response = await apiRequest("/api/household-bills/rules", {
			method: "PUT",
			body: JSON.stringify(result.data),
		});
		if (response.err) {
			setBusy(false);
			setError(response.val.message);
			// Bring in the other change, so the form can offer its current version.
			if (response.val.httpStatus === 409) router.refresh();
			return;
		}
		saved(result.data.enabled ? "Regla guardada." : "Regla pausada.");
	}
	if (!selection)
		return (
			<Dialog title="Reglas de cuentas" open onClose={close}>
				<div className="divide-line mb-5 divide-y">
					{inbox.rules.map((r) => (
						<div key={r.id} className="flex items-center justify-between gap-3 py-3">
							<div className="min-w-0 [overflow-wrap:anywhere]">
								<h3 className="font-medium">{r.label}</h3>
								<p className="text-ink-muted text-sm">
									{!r.enabled
										? "Pausada"
										: r.intervalMonths === 1
											? "Mensual"
											: "Cada " + r.intervalMonths + " meses"}
									{r.dueDay ? " · Día " + r.dueDay : ""}
								</p>
							</div>
							<Button
								variant="secondary"
								aria-label={"Editar " + r.label}
								onClick={() => setSelection(r)}
							>
								Editar
							</Button>
						</div>
					))}
				</div>
				<Button onClick={() => setSelection("new")}>Crear regla</Button>
			</Dialog>
		);
	return (
		<Dialog
			title={rule ? "Editar regla" : "Nueva regla"}
			open
			onClose={() => {
				if (!busy) close();
			}}
		>
			<form onSubmit={submit} key={generation}>
				<fieldset className="grid min-w-0 gap-4" disabled={busy}>
					{inactive && (
						<p className="text-pending-strong text-sm">
							Alguien salió de la casa. Revisa el responsable y la división antes de guardar.
						</p>
					)}
					{archived && (
						<p className="text-pending-strong text-sm">
							El dato de Casa se archivó. Puedes elegir otro proveedor.
						</p>
					)}
					<Field
						id="label"
						name="label"
						label="Nombre de la cuenta"
						required
						maxLength={120}
						placeholder="Ej. Agua"
						defaultValue={rule?.label}
					/>
					<div className="grid min-w-0 gap-1">
						<SelectField
							id="provider"
							name="providerId"
							label="Proveedor de Casa"
							defaultValue={rule?.providerId ?? ""}
						>
							<option value="">Sin proveedor asociado</option>
							{settings.providers.map((p) => (
								<option key={p.id} value={p.id}>
									{p.title}
									{p.providerName ? " · " + p.providerName : ""}
								</option>
							))}
						</SelectField>
						<Link
							href="/household"
							className="text-accent-strong inline-flex min-h-9 items-center text-sm underline underline-offset-4"
							target="_blank"
							rel="noopener"
						>
							Administrar proveedores en otra pestaña
						</Link>
					</div>
					<div className="grid min-w-0 gap-4 sm:grid-cols-2">
						<Field
							label="Estimado en CLP"
							id="amount"
							name="amount"
							type="number"
							min={0}
							max={Number.MAX_SAFE_INTEGER}
							inputMode="numeric"
							placeholder="Opcional"
							defaultValue={rule?.expectedAmountMinor}
						/>
						<Field
							label="Día de vencimiento"
							id="dueDay"
							name="dueDay"
							type="number"
							inputMode="numeric"
							min={1}
							max={31}
							defaultValue={rule?.dueDay}
							placeholder="1 a 31"
						/>
						<Field
							label="Desde"
							id="startMonth"
							name="startMonth"
							required
							type="month"
							defaultValue={rule?.startMonth ?? inbox.month}
							min="1000-01"
							max="9999-12"
						/>
						<Field
							label="Hasta (opcional)"
							id="endMonth"
							name="endMonth"
							type="month"
							defaultValue={rule?.endMonth}
							min="1000-01"
							max="9999-12"
						/>
						<Field
							label="Cada cuántos meses"
							id="intervalMonths"
							name="intervalMonths"
							type="number"
							required
							min={1}
							max={60}
							inputMode="numeric"
							defaultValue={rule?.intervalMonths ?? 1}
						/>
						<SelectField
							label="Responsable"
							id="responsible"
							name="responsibleId"
							defaultValue={rule?.responsibleId ?? ""}
						>
							<option value="">Sin asignar</option>
							{members.map((m) => (
								<option key={m.id} value={m.id}>
									{names.get(m.id)}
								</option>
							))}
						</SelectField>
					</div>
					<fieldset className="min-w-0">
						<legend className="text-sm font-medium">División sugerida en partes iguales</legend>
						{rule && inbox.divisions[rule.id] && (
							<p className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]">
								Esta cuenta usa la división guardada «{inbox.divisions[rule.id]}» de Ajustes. Las
								partes iguales se usan solo si esa división deja de aplicarse a la regla.
							</p>
						)}
						{members.map((m) => (
							<label
								key={m.id}
								className="flex min-h-11 items-center gap-3 text-sm [overflow-wrap:anywhere]"
							>
								<input
									type="checkbox"
									className="accent-accent size-5 shrink-0"
									name="participantIds"
									value={m.id}
									defaultChecked={!rule || rule.participantIds.includes(m.id)}
								/>
								{names.get(m.id)}
							</label>
						))}
					</fieldset>
					<details className="border-line min-w-0 border-y py-1">
						<summary className="cursor-pointer py-3 text-sm font-medium">
							Cómo sugerir gastos
						</summary>
						<div className="grid min-w-0 gap-4 pb-4">
							<p className="text-ink-muted text-sm">
								Si dejas estos campos en blanco, buscaremos por el nombre de la cuenta. Tú eliges
								qué gasto vincular.
							</p>
							<Field
								label="Nombre del gasto"
								id="expenseName"
								name="expenseName"
								maxLength={150}
								defaultValue={rule?.expenseName}
							/>
							<Field
								label="Comercio"
								id="merchantName"
								name="merchantName"
								maxLength={150}
								defaultValue={rule?.merchantName}
							/>
							<SelectField
								label="Categoría"
								id="kindId"
								name="kindId"
								defaultValue={rule?.kindId ?? ""}
							>
								<option value="">Todas</option>
								{settings.kinds.map((k) => (
									<option key={k.id} value={k.id}>
										{k.name}
									</option>
								))}
							</SelectField>
							<SelectField
								label="Quién pagó el gasto"
								id="paidBy"
								name="paidByParticipantId"
								defaultValue={rule?.paidByParticipantId ?? ""}
							>
								<option value="">Cualquier integrante</option>
								{members.map((m) => (
									<option key={m.id} value={m.id}>
										{names.get(m.id)}
									</option>
								))}
							</SelectField>
						</div>
					</details>
					<label className="flex min-h-11 items-center gap-3 text-sm font-medium">
						<input
							type="checkbox"
							name="enabled"
							className="accent-accent size-5"
							defaultChecked={rule?.enabled ?? true}
						/>{" "}
						Regla activa
					</label>
					<p className="text-ink-muted text-sm">
						Los cambios se aplican a los meses sin movimientos. Se conservan las cuentas que ya
						gestionaste.
					</p>
					<div className="grid min-h-10 text-sm">
						<p role="status" className="text-pending-strong">
							{changed
								? "Alguien cambió esta regla. Lo que no guardaste no se aplicará a la versión nueva."
								: ""}
						</p>
						<p role="alert" className="text-danger">
							{error}
						</p>
						{changed && (
							<Button
								variant="secondary"
								className="mt-2 justify-self-start"
								onClick={reload}
								data-rule-recover
							>
								{latest ? "Ver la versión actual" : "Volver a las reglas"}
							</Button>
						)}
					</div>
					<Button type="submit">{busy ? "Guardando…" : "Guardar regla"}</Button>
				</fieldset>
			</form>
		</Dialog>
	);
}
