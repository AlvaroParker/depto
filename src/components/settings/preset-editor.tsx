"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, SelectField } from "@/components/ui/field";
import { MoneyInput } from "@/components/ui/money-input";
import { foldText } from "@/lib/db/text-fold";
import { useUnsavedChanges } from "@/lib/hooks/use-unsaved-changes";
import {
	formatBasisPoints,
	MAX_PRESET_MEMBERS,
	type PresetCatalog,
	presetRuleLabel,
	type SplitPreset,
	type SplitPresetInput,
	SplitPresetInputSchema,
	splitMethods,
} from "@/lib/split-presets";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import { cn } from "@/lib/util/cn";
import { parseClpAmount } from "@/lib/util/clp-input";
import { formatCount, formatMoney } from "@/lib/util/format";
import { participantNames } from "@/lib/util/participant-names";

type Method = SplitPreset["method"];
type ValueMethod = Exclude<Method, "equal">;

/** Everything written here, including the values of the methods that are not chosen now. */
interface EditorForm {
	household: boolean;
	kindId: string;
	merchantName: string;
	method: Method;
	name: string;
	ruleKey: string;
	selected: string[];
	/** Verbatim text by method and person. An unfinished value is never rounded or dropped. */
	values: Record<ValueMethod, Record<string, string>>;
}

interface EditorProps {
	catalog: PresetCatalog;
	/** Someone tried to leave with changes, so the choice comes before anything else. */
	confirming: boolean;
	/** Read by the dialog when it is dismissed. */
	dirtyRef: RefObject<boolean>;
	error: { message: string } | null;
	kinds: ExpenseKind[];
	onCheck?: () => void;
	checking: boolean;
	onDiscard: () => void;
	onResume: () => void;
	onSave: (input: SplitPresetInput) => void;
	pending: boolean;
	preset?: SplitPreset;
}

const hints: Record<Method, string> = {
	equal: "Los pesos que sobran se reparten de a uno, en el orden de la casa.",
	fixed: "Deja en blanco a quienes se reparten el resto por igual.",
	percentage: "Usa hasta dos decimales. El total debe ser 100 %.",
	weight: "Usa números enteros. Con 2 y 1, una persona paga el doble que la otra.",
};
const units: Record<ValueMethod, string> = {
	fixed: "Monto fijo",
	percentage: "%",
	weight: "Peso",
};
const integers = new Intl.NumberFormat("es-CL");

function initialForm(preset?: SplitPreset): EditorForm {
	const values: EditorForm["values"] = { fixed: {}, percentage: {}, weight: {} };
	if (preset && preset.method !== "equal")
		for (const { participantId, value } of preset.members)
			if (value !== null)
				values[preset.method][participantId] =
					preset.method === "percentage" ? String(value / 100).replace(".", ",") : String(value);
	return {
		household: Boolean(preset?.defaults.household),
		kindId: preset?.defaults.kindId ?? "",
		merchantName: preset?.defaults.merchantName ?? "",
		method: preset?.method ?? "equal",
		name: preset?.name ?? "",
		ruleKey: preset?.defaults.ruleKey ?? "",
		selected: preset?.members.map((m) => m.participantId) ?? [],
		values,
	};
}

/** `value` is what would be stored. `null` is an equal share, or an equal part of the remainder. */
function readValue(method: Method, text = ""): { error?: string; value: number | null } {
	const written = text.trim();
	if (method === "equal" || (method === "fixed" && !written)) return { value: null };
	if (method === "fixed") {
		const value = parseClpAmount(written);
		return value === null ? { error: "Pesos enteros. Ej. 15.000", value } : { value };
	}
	if (method === "percentage") {
		if (!written) return { error: "Falta su porcentaje", value: null };
		if (!/^\d{1,3}([,.]\d{1,2})?$/.test(written))
			return { error: "Usa hasta 2 decimales", value: null };
		const [whole, fraction = ""] = written.split(/[,.]/);
		const value = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
		return value > 10_000 ? { error: "Máximo 100 %", value } : { value };
	}
	if (!written) return { error: "Falta su peso", value: null };
	const value = /^\d+$/.test(written) ? Number(written) : 0;
	return value > 0 && Number.isSafeInteger(value)
		? { value }
		: { error: "Entero mayor que 0", value: null };
}

/** The same total a person would add up by hand, and what is still wrong with it. */
function summarize(
	method: Method,
	parts: Array<{ error?: string; value: number | null }>,
	total: bigint,
) {
	const unread = parts.some((part) => part.error);
	if (!parts.length) return { text: "Sin participantes", problem: "Marca al menos a una persona" };
	if (parts.length > MAX_PRESET_MEMBERS)
		return {
			text: `${parts.length} personas`,
			problem: `Elige hasta ${MAX_PRESET_MEMBERS} personas`,
		};
	if (method === "equal")
		return { text: "Partes iguales", result: formatCount(parts.length, "persona", "personas") };
	if (method === "percentage") {
		const sum = Number(total);
		const text = `Asignado ${formatBasisPoints(sum)} de ${formatBasisPoints(10_000)}`;
		if (sum > 10_000) return { text, problem: `Excede por ${formatBasisPoints(sum - 10_000)}` };
		if (sum < 10_000) return { text, problem: `Falta ${formatBasisPoints(10_000 - sum)}` };
		return unread ? { text, problem: "Revisa los valores" } : { text, result: "Total completo" };
	}
	if (method === "weight") {
		const text = `Los pesos suman ${integers.format(total)}`;
		return unread
			? { text, problem: "Revisa los valores" }
			: { text, result: formatCount(parts.length, "persona", "personas") };
	}
	const rest = parts.filter((part) => part.value === null && !part.error).length;
	const text = `Montos fijos por ${formatMoney(total)}`;
	if (unread) return { text, problem: "Revisa los valores" };
	if (rest === parts.length) return { text, problem: "Falta un monto fijo" };
	if (!rest) return { text, problem: "Nadie recibe el resto" };
	if (total > Number.MAX_SAFE_INTEGER) return { text, problem: "Supera el máximo permitido" };
	return { text, result: `Resto para ${formatCount(rest, "persona", "personas")}` };
}

/** A name or a suggestion belongs to one division. Say which one has it, beside the field. */
function findClashes(form: EditorForm, others: SplitPreset[]) {
	const owner = (matches: (other: SplitPreset) => boolean) => others.find(matches)?.name;
	const same = (a = "", b = "") => Boolean(a.trim()) && foldText(a.trim()) === foldText(b.trim());
	const taken = (matches: (defaults: SplitPreset["defaults"]) => boolean) => {
		const name = owner(({ defaults }) => matches(defaults));
		return name && `Aquí ya se sugiere «${name}». Quita primero esa sugerencia.`;
	};
	return {
		household: taken((defaults) => form.household && Boolean(defaults.household)),
		kindId: taken((defaults) => Boolean(form.kindId) && defaults.kindId === form.kindId),
		merchantName: taken((defaults) => same(form.merchantName, defaults.merchantName)),
		name: owner((other) => same(form.name, other.name)) && "Ya existe una división con ese nombre.",
		ruleKey: taken((defaults) => Boolean(form.ruleKey) && defaults.ruleKey === form.ruleKey),
	};
}

export function PresetEditor({
	catalog,
	confirming,
	dirtyRef,
	error,
	kinds,
	onCheck,
	checking,
	onDiscard,
	onResume,
	onSave,
	pending,
	preset,
}: EditorProps) {
	const [initial] = useState(() => initialForm(preset));
	const [form, setForm] = useState(initial);
	/** Fields someone already left. Before that, a value being typed is not a mistake. */
	const [visited, setVisited] = useState<Record<string, boolean>>({});
	const [attempted, setAttempted] = useState(false);
	const [invalidInput, setInvalidInput] = useState(false);
	const root = useRef<HTMLFormElement>(null);
	const alert = useRef<HTMLParagraphElement>(null);
	const lastField = useRef<HTMLElement>(null);

	const { method } = form;
	const names = participantNames(catalog.people);
	const people = catalog.people.filter((person) => person.active);
	const members = people.filter((person) => form.selected.includes(person.id));
	const gone = form.selected.flatMap((id) => {
		const person = catalog.people.find((p) => p.id === id);
		return person?.active ? [] : [names.get(id) ?? "Persona no encontrada"];
	});
	const valueOf = (id: string) => (method === "equal" ? "" : (form.values[method][id] ?? ""));
	const parts = members.map((person) => readValue(method, valueOf(person.id)));
	const partsTotal = parts.reduce((sum, part) => sum + BigInt(part.value ?? 0), 0n);
	const summary = summarize(method, parts, partsTotal);
	const inactiveRule =
		!!form.ruleKey && !catalog.rules.some((rule) => rule.ruleKey === form.ruleKey);
	const missingKind = !!form.kindId && !kinds.some((kind) => kind.id === form.kindId);
	const clashes = findClashes(
		form,
		catalog.presets.filter((other) => other.id !== preset?.id),
	);
	// Someone else's version arrived after the first attempt was refused.
	const current = catalog.presets.find((other) => other.id === preset?.id);
	const replaced = preset && current?.version !== preset.version;
	const removed = replaced && !current;

	const dirty = JSON.stringify(form) !== JSON.stringify(initial);
	useUnsavedChanges(dirty, pending);
	useEffect(() => {
		dirtyRef.current = dirty;
	}, [dirty, dirtyRef]);

	useEffect(() => {
		if (invalidInput || error) alert.current?.focus();
	}, [error, invalidInput]);

	// A refresh can invalidate the rule after the server refused the save.
	useEffect(() => {
		if (error && inactiveRule && !pending) document.getElementById("rule")?.focus();
	}, [error, inactiveRule, pending]);

	useEffect(() => {
		if (!confirming) return;
		// A click outside moves focus after this runs, so wait for it to finish.
		const timer = setTimeout(() => document.getElementById("keep-editing")?.focus());
		return () => {
			clearTimeout(timer);
			(lastField.current?.isConnected ? lastField.current : null)?.focus();
		};
	}, [confirming]);

	function change(next: Partial<EditorForm>) {
		setForm((previous) => ({ ...previous, ...next }));
	}

	function write(id: string, text: string) {
		if (method === "equal") return;
		setForm((previous) => ({
			...previous,
			values: { ...previous.values, [method]: { ...previous.values[method], [id]: text } },
		}));
	}

	/** The first thing to fix, from top to bottom. */
	function firstInvalid(): string | undefined {
		if (!form.name.trim() || clashes.name) return "presetName";
		if (!members.length) return people[0] && `member-${people[0].id}`;
		if (members.length > MAX_PRESET_MEMBERS) return `member-${members[MAX_PRESET_MEMBERS].id}`;
		const broken = parts.findIndex((part) => part.error);
		if (broken >= 0) return `part-${members[broken].id}`;
		if (summary.problem) return `part-${members[0].id}`;
		if (inactiveRule || clashes.ruleKey) return "rule";
		if (clashes.merchantName) return "merchant";
		if (missingKind || clashes.kindId) return "kind";
		if (clashes.household) return "household";
	}

	function submit() {
		setAttempted(true);
		const invalid = firstInvalid();
		if (invalid) {
			document.getElementById(invalid)?.focus();
			return;
		}
		const input = SplitPresetInputSchema.safeParse({
			name: form.name,
			method,
			members: members.map(({ id }, index) => ({ participantId: id, value: parts[index].value })),
			defaults: {
				household: form.household,
				kindId: form.kindId || undefined,
				merchantName: form.merchantName.trim() || undefined,
				ruleKey: form.ruleKey || undefined,
			},
		});
		if (input.success) onSave(input.data);
		else setInvalidInput(true);
	}

	// Until every value is written, a missing part is only what is left to do.
	const exceeds = method === "percentage" && partsTotal > 10_000;
	const finished = members.every((person) => valueOf(person.id).trim());
	const showProblem = attempted || exceeds || (finished && members.length > 0);

	return (
		<form
			onChange={() => setInvalidInput(false)}
			className="flex h-[min(46rem,calc(100dvh-6rem))] min-h-80 min-w-0 flex-col [overflow-wrap:anywhere] sm:h-[min(46rem,calc(100dvh-9.5rem))]"
			noValidate
			onFocus={(event) => {
				if (event.target.matches("input, select")) lastField.current = event.target;
			}}
			onSubmit={(event) => {
				event.preventDefault();
				if (!pending) submit();
			}}
			ref={root}
		>
			{/* The fields scroll between the title and the total, so changing the method moves neither. */}
			<div
				className="-mx-2 min-h-0 flex-1 scroll-py-4 overflow-y-auto overscroll-contain px-2 pb-4 [overflow-anchor:none]"
				inert={confirming}
			>
				<fieldset disabled={pending} className="grid min-w-0 gap-5">
					{replaced && current ? (
						<p className="border-warning/25 bg-warning/8 rounded-xl border p-3 text-sm leading-5 text-pretty [overflow-wrap:anywhere]">
							{`Esta división cambió. Ahora dice «${current.name}», ${splitMethods[current.method].toLowerCase()} entre ${formatCount(current.members.length, "persona", "personas")}. Lo que escribiste sigue aquí y la reemplazará al guardar.`}
						</p>
					) : null}
					<Field
						autoComplete="off"
						error={
							attempted && !form.name.trim()
								? "Escribe un nombre."
								: attempted || visited.name
									? clashes.name
									: undefined
						}
						hint="Es lo que verá la casa al dividir un gasto."
						id="presetName"
						label="Nombre de la división"
						maxLength={80}
						onBlur={() => setVisited((previous) => ({ ...previous, name: true }))}
						onChange={(event) => change({ name: event.target.value })}
						placeholder="Ej. Compras de la semana"
						value={form.name}
					/>
					<SelectField
						id="method"
						label="Cómo se divide"
						value={method}
						onChange={(event) => change({ method: event.target.value as Method })}
						hint={hints[method]}
					>
						{Object.entries(splitMethods).map(([value, label]) => (
							<option value={value} key={value}>
								{label}
							</option>
						))}
					</SelectField>
					<fieldset aria-describedby="preset-total" className="min-w-0">
						<legend className="mb-2 text-sm font-semibold">Participantes</legend>
						{gone.length ? (
							<p className="text-danger mb-2 text-sm leading-5 [overflow-wrap:anywhere]">
								Al guardar se quitará a quienes ya no tienen acceso a la casa ({gone.join(", ")}).
								Revisa el reparto.
							</p>
						) : null}
						{people.map((person) => {
							const displayName = names.get(person.id);
							const checked = form.selected.includes(person.id);
							const text = valueOf(person.id);
							const part = readValue(method, text);
							const key = `${method}-${person.id}`;
							const invalid = Boolean(
								checked && part.error && (attempted || (visited[key] && text.trim())),
							);
							const messageId = `part-${person.id}-message`;
							const input = {
								"aria-describedby": messageId,
								"aria-invalid": invalid,
								className:
									"border-control bg-paper text-ink placeholder:text-ink-muted focus:border-accent focus:ring-accent/15 aria-invalid:border-danger min-h-11 w-full min-w-0 rounded-xl border px-3 text-right text-base tabular-nums outline-none focus:ring-3 disabled:opacity-50 max-[255px]:pr-1 max-[255px]:text-xs max-[255px]:tracking-tight",
								disabled: !checked,
								id: `part-${person.id}`,
								onBlur: () => setVisited((previous) => ({ ...previous, [key]: true })),
							};
							return (
								<div
									key={person.id}
									className={cn(
										"border-line grid min-w-0 items-start gap-x-4 border-t py-2",
										method === "percentage"
											? "min-[20rem]:grid-cols-[minmax(0,1fr)_8.5rem]"
											: method !== "equal" && "sm:grid-cols-[minmax(0,1fr)_15rem]",
									)}
								>
									<label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 text-sm font-medium [overflow-wrap:anywhere]">
										<input
											type="checkbox"
											aria-describedby={
												checked && members.length > MAX_PRESET_MEMBERS ? "preset-total" : undefined
											}
											className="accent-accent size-5 shrink-0"
											checked={checked}
											id={`member-${person.id}`}
											onChange={(event) =>
												// The order of the house, so undoing a change leaves nothing to save.
												change({
													selected: catalog.people
														.filter(({ id }) =>
															id === person.id ? event.target.checked : form.selected.includes(id),
														)
														.map(({ id }) => id),
												})
											}
										/>
										{displayName}
									</label>
									{method !== "equal" ? (
										<div className="min-w-0">
											{method === "fixed" ? (
												<MoneyInput
													{...input}
													aria-label={`${units.fixed} de ${displayName}`}
													className={cn(input.className, "pl-6")}
													key={method}
													onValueChange={(value, unreadable) =>
														write(person.id, unreadable ?? (value === null ? "" : String(value)))
													}
													placeholder={checked ? "Resto" : ""}
													unreadable={part.error ? text : undefined}
													value={part.value}
												/>
											) : (
												<span className="flex items-center gap-2">
													<input
														{...input}
														aria-label={`${units[method]} de ${displayName}`}
														autoComplete="off"
														inputMode={method === "percentage" ? "decimal" : "numeric"}
														key={method}
														onChange={(event) => write(person.id, event.target.value)}
														value={text}
													/>
													{method === "percentage" ? (
														<span aria-hidden className="text-ink-muted text-sm">
															%
														</span>
													) : null}
												</span>
											)}
											{/* One line is always there: the value read back in full, or what is wrong. */}
											<p
												className={cn(
													"mt-1 min-h-4 text-right text-xs leading-4 [overflow-wrap:anywhere] tabular-nums",
													invalid ? "text-danger" : "text-ink-muted",
												)}
												id={messageId}
											>
												{!checked
													? ""
													: invalid
														? part.error
														: part.error
															? ""
															: method === "percentage"
																? `${formatBasisPoints(part.value ?? 0)} del gasto`
																: method === "weight"
																	? `Peso ${integers.format(part.value ?? 0)} de ${integers.format(partsTotal)}`
																	: part.value === null
																		? "Parte igual del resto"
																		: `${formatMoney(part.value)} en cada gasto`}
											</p>
										</div>
									) : null}
								</div>
							);
						})}
					</fieldset>
					<fieldset className="border-line grid min-w-0 gap-4 border-t pt-3">
						<legend className="pr-2 text-sm font-semibold">Sugerirla al agregar un gasto</legend>
						<p className="text-ink-muted text-sm leading-5 text-pretty">
							Es opcional. Si varias coinciden, gana la regla recurrente, luego el comercio, la
							categoría y al final la casa.
						</p>
						{catalog.rules.length || form.ruleKey || visited.rule ? (
							<SelectField
								error={
									inactiveRule
										? "La regla está inactiva. Elige otra o selecciona Ninguna."
										: clashes.ruleKey || undefined
								}
								id="rule"
								label="Regla recurrente"
								onChange={(event) => {
									setVisited((previous) => ({ ...previous, rule: true }));
									change({ ruleKey: event.target.value });
								}}
								value={form.ruleKey}
							>
								<option value="">Ninguna</option>
								{inactiveRule ? (
									<option disabled value={form.ruleKey}>
										Regla inactiva
									</option>
								) : null}
								{catalog.rules.map((r) => (
									<option key={r.ruleKey} value={r.ruleKey}>
										{presetRuleLabel(catalog.rules, r.ruleKey)}
									</option>
								))}
							</SelectField>
						) : null}
						<Field
							error={attempted || visited.merchant ? clashes.merchantName || undefined : undefined}
							id="merchant"
							label="Comercio"
							maxLength={150}
							onBlur={() => setVisited((previous) => ({ ...previous, merchant: true }))}
							onChange={(event) => change({ merchantName: event.target.value })}
							placeholder="Nombre exacto"
							value={form.merchantName}
						/>
						<SelectField
							error={
								missingKind
									? "La categoría ya no existe. Elige otra o selecciona Ninguna."
									: clashes.kindId || undefined
							}
							id="kind"
							label="Categoría"
							onChange={(event) => change({ kindId: event.target.value })}
							value={form.kindId}
						>
							<option value="">Ninguna</option>
							{missingKind ? (
								<option disabled value={form.kindId}>
									Categoría no disponible
								</option>
							) : null}
							{kinds.map((k) => (
								<option key={k.id} value={k.id}>
									{k.name}
								</option>
							))}
						</SelectField>
						<div>
							<label className="flex min-h-11 items-center gap-3 text-sm font-medium">
								<input
									aria-describedby={clashes.household ? "household-message" : undefined}
									aria-invalid={Boolean(clashes.household)}
									checked={form.household}
									className="accent-accent size-5 shrink-0"
									id="household"
									onChange={(event) => change({ household: event.target.checked })}
									type="checkbox"
								/>
								Sugerir para toda la casa
							</label>
							{clashes.household ? (
								<p className="text-danger text-xs" id="household-message">
									{clashes.household}
								</p>
							) : null}
						</div>
					</fieldset>
				</fieldset>
			</div>

			<div className="border-line-strong grid shrink-0 gap-3 border-t pt-3 text-sm">
				{confirming ? (
					<div
						aria-describedby="leave-detail"
						aria-labelledby="leave-title"
						className="grid gap-3"
						role="alertdialog"
					>
						<div>
							<p className="font-semibold" id="leave-title">
								¿Salir sin guardar?
							</p>
							<p className="text-ink-muted leading-5" id="leave-detail">
								Perderás los cambios de esta división.
							</p>
						</div>
						<div className="flex flex-wrap justify-end gap-2">
							<Button className="text-danger" onClick={onDiscard} variant="ghost">
								Descartar cambios
							</Button>
							<Button id="keep-editing" onClick={onResume}>
								Seguir editando
							</Button>
						</div>
					</div>
				) : (
					<>
						<div
							aria-live="polite"
							className="flex flex-wrap items-center justify-between gap-x-3 leading-5 [overflow-wrap:anywhere] tabular-nums"
							id="preset-total"
						>
							<span className="text-ink-muted">{summary.text}</span>
							<strong
								className={
									!summary.problem
										? "text-positive-strong"
										: showProblem
											? "text-danger"
											: "text-ink"
								}
							>
								{summary.problem ?? summary.result}
							</strong>
						</div>
						{invalidInput || error || removed ? (
							<p
								className="text-danger leading-5 text-pretty outline-none"
								ref={alert}
								role="alert"
								tabIndex={-1}
							>
								{removed
									? "La división original ya no existe. Para crear otra, usa un nombre disponible. "
									: null}
								{invalidInput
									? "No pudimos validar la división. Revisa el nombre, las personas y las sugerencias."
									: error?.message}
							</p>
						) : null}
						<div className="flex flex-wrap gap-2">
							{onCheck ? (
								<Button variant="secondary" disabled={pending} onClick={onCheck} type="button">
									{pending ? "Revisando…" : "Revisar lista"}
								</Button>
							) : null}
							<Button className="flex-1" disabled={pending} type="submit">
								{pending && !onCheck
									? checking
										? "Revisando…"
										: "Guardando…"
									: removed
										? "Guardar como nueva división"
										: replaced && current
											? "Reemplazar y guardar"
											: "Guardar división"}
							</Button>
						</div>
					</>
				)}
			</div>
		</form>
	);
}
