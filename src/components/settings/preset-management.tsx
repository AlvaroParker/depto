"use client";

import { Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, SelectField } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import {
	type PresetCatalog,
	type SplitPreset,
	type SplitPresetInput,
	SplitPresetInputSchema,
	splitMethods,
	unavailableMembers,
} from "@/lib/split-presets";
import type { ExpenseKind } from "@/lib/types/expense-kind";

interface ManagementProps {
	catalog: PresetCatalog;
	kinds: ExpenseKind[];
}

const hints = {
	equal: "El resto se distribuye de a un peso según el orden de la casa.",
	percentage: "Usa hasta dos decimales. El total debe ser 100 %.",
	weight: "Usa números enteros. Por ejemplo, 2 y 1 reparten dos tercios y un tercio.",
	fixed: "Escribe los montos en CLP. Deja en blanco a quienes se reparten el resto por igual.",
};

function parseValue(method: SplitPreset["method"], text: string) {
	if (method === "equal" || (method === "fixed" && !text)) return null;
	if (method === "percentage") {
		if (!/^\d{1,3}([,.]\d{1,2})?$/.test(text)) return NaN;
		const [whole, fraction = ""] = text.split(/[,.]/);
		return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
	}
	return /^\d+$/.test(text) ? Number(text) : NaN;
}

function PresetEditor({
	catalog,
	kinds,
	preset,
	onSave,
	pending,
	error,
}: ManagementProps & {
	preset?: SplitPreset;
	onSave: (input: SplitPresetInput) => void;
	pending: boolean;
	error: string;
}) {
	const [method, setMethod] = useState<SplitPreset["method"]>(preset?.method ?? "equal");
	const [selected, setSelected] = useState(() => preset?.members.map((m) => m.participantId) ?? []);
	const [validation, setValidation] = useState("");
	const defaults = preset?.defaults;
	const unavailable = preset && unavailableMembers(preset, catalog.people);
	const people = catalog.people.filter((p) => p.active);
	const unit = method === "percentage" ? "%" : method === "fixed" ? "CLP" : "Peso";
	function submit(data: FormData) {
		const members = people
			.filter((p) => selected.includes(p.id))
			.map((p) => ({
				participantId: p.id,
				value: parseValue(method, String(data.get("part-" + p.id) ?? "").trim()),
			}));
		if (members.some((m) => m.value !== null && !Number.isSafeInteger(m.value))) {
			setValidation(
				method === "percentage"
					? "Indica cada porcentaje con hasta dos decimales."
					: "Usa solo números enteros sin separadores.",
			);
			return;
		}
		const result = SplitPresetInputSchema.safeParse({
			name: data.get("presetName"),
			method,
			members,
			defaults: {
				household: data.has("household"),
				kindId: data.get("kind") || undefined,
				merchantName: String(data.get("merchant") ?? "").trim() || undefined,
				ruleKey: data.get("rule") || undefined,
			},
		});
		if (!result.success) {
			setValidation(result.error.issues[0].message);
			return;
		}
		setValidation("");
		onSave(result.data);
	}
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				submit(new FormData(e.currentTarget));
			}}
		>
			<fieldset disabled={pending} className="grid min-w-0 gap-5">
				<Field
					id="presetName"
					name="presetName"
					label="Nombre de la división"
					defaultValue={preset?.name}
					required
					maxLength={80}
					placeholder="Ej. Compras de la semana"
				/>
				<SelectField
					id="method"
					label="Cómo se divide"
					value={method}
					onChange={(e) => setMethod(e.target.value as SplitPreset["method"])}
					hint={hints[method]}
				>
					{Object.entries(splitMethods).map(([value, label]) => (
						<option value={value} key={value}>
							{label}
						</option>
					))}
				</SelectField>
				<fieldset className="min-w-0">
					<legend className="mb-2 text-sm font-semibold">Participantes</legend>
					{unavailable?.length ? (
						<p className="text-danger mb-2 text-sm [overflow-wrap:anywhere]" role="alert">
							Al guardar se quitarán las personas sin acceso a la casa ({unavailable.join(", ")}).
							Revisa los montos.
						</p>
					) : null}
					{people.map((person) => {
						const checked = selected.includes(person.id);
						const previous = preset?.members.find((m) => m.participantId === person.id)?.value;
						return (
							<div
								key={person.id}
								className="border-line flex min-w-0 items-center gap-2 border-t py-1.5"
							>
								<label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 text-sm font-medium [overflow-wrap:anywhere]">
									<input
										type="checkbox"
										className="accent-accent size-5 shrink-0"
										checked={checked}
										onChange={(e) =>
											setSelected(
												e.target.checked
													? [...selected, person.id]
													: selected.filter((id) => id !== person.id),
											)
										}
									/>
									{person.name}
								</label>
								{method !== "equal" ? (
									<label className="text-ink-muted flex max-w-[53%] items-center gap-2 text-xs">
										<input
											aria-label={unit + " de " + person.name}
											name={"part-" + person.id}
											key={method}
											className="border-line-strong bg-paper text-ink placeholder:text-ink-faint focus:ring-accent/25 min-h-11 w-28 min-w-0 rounded-xl border px-3 text-right text-base tabular-nums focus:ring-3 disabled:opacity-40"
											inputMode={method === "percentage" ? "decimal" : "numeric"}
											disabled={!checked}
											placeholder={method === "fixed" && checked ? "Resto" : ""}
											defaultValue={
												method === preset?.method && previous != null
													? method === "percentage"
														? previous / 100
														: previous
													: ""
											}
										/>
										{unit}
									</label>
								) : null}
							</div>
						);
					})}
				</fieldset>
				<fieldset className="border-line grid min-w-0 gap-4 border-t pt-3">
					<legend className="pr-2 text-sm font-semibold">Sugerir esta división (opcional)</legend>
					<p className="text-ink-muted text-sm leading-5">
						Cada criterio funciona por separado. Tiene prioridad la regla recurrente, luego el
						comercio, la categoría y por último la casa.
					</p>
					{catalog.rules.length || defaults?.ruleKey ? (
						<SelectField
							id="rule"
							name="rule"
							label="Regla recurrente"
							defaultValue={defaults?.ruleKey ?? ""}
						>
							<option value="">Ninguna</option>
							{defaults?.ruleKey && !catalog.rules.some((r) => r.ruleKey === defaults.ruleKey) ? (
								<option value={defaults.ruleKey}>Regla inactiva · elige otra o ninguna</option>
							) : null}
							{catalog.rules.map((r) => (
								<option key={r.ruleKey} value={r.ruleKey}>
									{r.label}
								</option>
							))}
						</SelectField>
					) : null}
					<Field
						id="merchant"
						name="merchant"
						label="Comercio"
						maxLength={150}
						defaultValue={defaults?.merchantName}
						placeholder="Nombre exacto"
					/>
					<SelectField
						id="kind"
						name="kind"
						label="Categoría"
						defaultValue={defaults?.kindId ?? ""}
					>
						<option value="">Ninguna</option>
						{kinds.map((k) => (
							<option key={k.id} value={k.id}>
								{k.name}
							</option>
						))}
					</SelectField>
					<label className="flex min-h-11 items-center gap-3 text-sm font-medium">
						<input
							type="checkbox"
							name="household"
							className="accent-accent size-5 shrink-0"
							defaultChecked={defaults?.household}
						/>
						Sugerir para toda la casa
					</label>
				</fieldset>
				<div className="grid gap-2">
					<p role="alert" className="text-danger min-h-10 text-sm">
						{validation || error}
					</p>
					<Button type="submit" disabled={pending}>
						{pending ? "Guardando…" : "Guardar división"}
					</Button>
				</div>
			</fieldset>
		</form>
	);
}

export function PresetManagement({ catalog, kinds }: ManagementProps) {
	const router = useRouter();
	const [editor, setEditor] = useState<{ preset?: SplitPreset; deleting?: boolean } | null>(null);
	const [pending, startTransition] = useTransition();
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	function show(next: typeof editor) {
		if (pending) return;
		setEditor(next);
		setError("");
		setStatus("");
	}
	function save(input?: SplitPresetInput) {
		const preset = editor?.preset;
		const action = editor?.deleting ? "delete" : preset ? "update" : "create";
		startTransition(async () => {
			const result = await apiRequest("/api/admin/split-presets", {
				method: "POST",
				body: JSON.stringify({ action, id: preset?.id, version: preset?.version, input }),
			});
			if (result.err) {
				setError(result.val.message);
				return;
			}
			setStatus(editor?.deleting ? "División eliminada." : "División guardada.");
			setEditor(null);
			router.refresh();
		});
	}
	return (
		<section className="mt-7 min-w-0">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Button onClick={() => show({})} disabled={pending}>
					<Plus size={18} aria-hidden />
					Nueva división
				</Button>
				<p role="status" className="text-positive-strong text-sm">
					{status}
				</p>
			</div>
			{!catalog.presets.length ? (
				<p className="border-line text-ink-muted mt-6 border-t pt-6 text-sm leading-6">
					Aún no hay divisiones. Guarda un grupo para repartir gastos en partes iguales, por
					porcentaje, por peso relativo o con montos fijos.
				</p>
			) : null}
			<ul className="divide-line border-line mt-6 divide-y border-y empty:hidden">
				{catalog.presets.map((preset) => {
					const { defaults } = preset;
					const missing = unavailableMembers(preset, catalog.people);
					const suggestions = [
						defaults.ruleKey &&
							(catalog.rules.find((r) => r.ruleKey === defaults.ruleKey)?.label ??
								"Regla inactiva"),
						defaults.merchantName,
						kinds.find((k) => k.id === defaults.kindId)?.name,
						defaults.household && "toda la casa",
					].filter(Boolean);
					return (
						<li key={preset.id} className="flex flex-wrap items-center justify-between gap-3 py-5">
							<div className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
								<h2 className="font-semibold">{preset.name}</h2>
								<p className="text-ink-muted mt-1 text-sm">
									{splitMethods[preset.method]} ·{" "}
									{preset.members
										.map(
											(m) =>
												catalog.people.find((p) => p.id === m.participantId)?.name ??
												"Persona no encontrada",
										)
										.join(", ")}
								</p>
								{suggestions.length ? (
									<p className="text-positive-strong mt-1 text-sm">
										Sugerida para {suggestions.join(" · ")}
									</p>
								) : null}
								{missing.length ? (
									<p className="text-danger mt-1 text-sm">
										Revisa las personas sin acceso ({missing.join(", ")}).
									</p>
								) : null}
							</div>
							<div className="flex flex-wrap gap-1">
								<Button
									aria-label={`Editar ${preset.name}`}
									variant="secondary"
									onClick={() => show({ preset })}
								>
									Editar
								</Button>
								<Button
									aria-label={`Eliminar ${preset.name}`}
									variant="ghost"
									className="text-danger"
									onClick={() => show({ preset, deleting: true })}
								>
									Eliminar
								</Button>
							</div>
						</li>
					);
				})}
			</ul>
			<Dialog
				open={Boolean(editor)}
				onClose={() => show(null)}
				title={
					editor?.deleting
						? "Eliminar división"
						: editor?.preset
							? "Editar división"
							: "Nueva división"
				}
			>
				{editor?.deleting ? (
					<div className="grid gap-5 text-sm">
						<p className="[overflow-wrap:anywhere]">
							Se eliminará «{editor.preset?.name}» y sus sugerencias. Los gastos anteriores
							conservarán sus montos.
						</p>
						{error ? (
							<p role="alert" className="text-danger">
								{error}
							</p>
						) : null}
						<div className="flex flex-wrap justify-end gap-2">
							<Button variant="secondary" disabled={pending} onClick={() => show(null)}>
								Cancelar
							</Button>
							<Button variant="danger" disabled={pending} onClick={() => save()}>
								Eliminar división
							</Button>
						</div>
					</div>
				) : (
					<PresetEditor
						catalog={catalog}
						kinds={kinds}
						preset={editor?.preset}
						pending={pending}
						error={error}
						onSave={save}
					/>
				)}
			</Dialog>
		</section>
	);
}
