"use client";

import { type CSSProperties, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import {
	allocateSplitPreset,
	describeMemberRule,
	type PresetAllocation,
	type PresetCatalog,
	type PresetContext,
	type SplitPreset,
	splitMethods,
	suggestSplitPreset,
	unavailableMembers,
} from "@/lib/split-presets";
import type { ApiError } from "@/lib/types/api";
import { formatCount, formatMoney } from "@/lib/util/format";

/** The copy this form took. It never follows later changes to the saved division. */
export interface AppliedPreset {
	amountMinor: number;
	id: string;
	name: string;
	shares: Record<string, number>;
	version: number;
	/** `stale` when the total changed and the copied amounts no longer add up to it. */
	state: "adjusted" | "exact" | "stale";
}

interface PickerProps {
	applied: AppliedPreset | null;
	catalog: PresetCatalog;
	context: PresetContext;
	amountMinor: number;
	onApply: (snapshot: PresetAllocation, preset: SplitPreset) => void;
	clearPayments: boolean;
	disabled: boolean;
	openAccount: boolean;
	/** Everyone this form can show. A refreshed catalog may name someone who joined later. */
	participantIds: string[];
}

interface Proposal {
	/** The saved division is fine, but not for this total. */
	amountProblem?: boolean;
	error?: string;
	snapshot?: PresetAllocation;
}

function suggestionLabel(reason: string) {
	return reason === "Casa"
		? "Sugerida para la casa"
		: `Sugerida por ${reason.slice(0, 1).toLowerCase()}${reason.slice(1)}`;
}

const appliedLabels: Record<AppliedPreset["state"], (total: string) => string> = {
	adjusted: () => "Aplicada y ajustada a mano.",
	exact: () => "Aplicada. Puedes ajustar los montos antes de guardar.",
	stale: (total) => `Se aplicó sobre ${total}. Vuelve a aplicarla o ajusta los montos.`,
};

function copyLabel(applied: AppliedPreset, preset: SplitPreset, snapshot?: PresetAllocation) {
	if (applied.version !== preset.version) return "La división guardada cambió";
	if (applied.state === "adjusted") return "Ajustaste los montos del gasto";
	if (applied.state === "stale") return "Cambió el total del gasto";
	if (
		!snapshot ||
		snapshot.shareAllocations.length !== Object.keys(applied.shares).length ||
		snapshot.shareAllocations.some(
			({ participantId, shareAmountMinor }) => applied.shares[participantId] !== shareAmountMinor,
		)
	)
		return "El reparto cambió";
	return "Aplicada en este gasto";
}

export function SplitPresetPicker({
	applied,
	catalog: loadedCatalog,
	context,
	amountMinor,
	onApply,
	clearPayments,
	disabled,
	openAccount,
	participantIds,
}: PickerProps) {
	const [open, setOpen] = useState(false);
	const [selectedId, setSelectedId] = useState("");
	const [notice, setNotice] = useState<{ message: string; retry: boolean } | null>(null);
	const [pending, setPending] = useState(false);
	// What the server answered after someone changed a division. Newer page data replaces it.
	const [refreshed, setRefreshed] = useState<{ from: PresetCatalog; catalog: PresetCatalog }>();
	// The same version can round differently when the order of the house changed.
	const [corrected, setCorrected] = useState<PresetAllocation | null>(null);
	const request = useRef<AbortController>(null);
	const alert = useRef<HTMLParagraphElement>(null);
	const focusAfterClose = useRef("");

	const catalog = refreshed?.from === loadedCatalog ? refreshed.catalog : loadedCatalog;
	const suggestion = suggestSplitPreset(catalog, context);
	const selected = catalog.presets.find((p) => p.id === selectedId);
	const proposal = selected ? propose(selected) : null;
	const nameOf = (id: string) => catalog.people.find((p) => p.id === id)?.name ?? "";

	useEffect(() => () => request.current?.abort(), []);

	useEffect(() => {
		if (notice) alert.current?.focus();
	}, [notice]);

	// Closing returns focus to the button. These two exits continue somewhere else in the form.
	useEffect(() => {
		const target = open ? null : document.getElementById(focusAfterClose.current);
		if (!target) return;
		focusAfterClose.current = "";
		target.focus({ preventScroll: true });
		target.scrollIntoView?.({ block: target.matches("input") ? "center" : "start" });
	}, [open]);

	function propose(preset: SplitPreset): Proposal {
		const joined = preset.members.filter((m) => !participantIds.includes(m.participantId));
		const left = unavailableMembers(preset, catalog.people).length > 0;
		if (joined.length && !left)
			return {
				error: `Incluye a ${joined.map((m) => nameOf(m.participantId)).join(", ")}, que no estaba en la casa al abrir este formulario. Guarda tu avance y recarga la página para usarla.`,
			};
		try {
			return { snapshot: corrected ?? allocateSplitPreset(preset, amountMinor, catalog.people) };
		} catch (error) {
			return {
				amountProblem: !left,
				error: error instanceof Error ? error.message : "Revisa la división.",
			};
		}
	}

	/** Leaving or choosing another division also drops a check that has not answered yet. */
	function reset() {
		request.current?.abort();
		setPending(false);
		setNotice(null);
		setCorrected(null);
	}

	function show() {
		const current = catalog.presets.find((p) => p.id === applied?.id);
		setSelectedId((current ?? suggestion?.preset ?? catalog.presets[0])?.id ?? "");
		setOpen(true);
	}

	function close(focusId = "") {
		reset();
		focusAfterClose.current = focusId;
		setOpen(false);
	}

	async function apply(preset: SplitPreset, snapshot: PresetAllocation) {
		if (pending) return;
		const controller = new AbortController();
		request.current = controller;
		setPending(true);
		const result = await apiRequest<PresetAllocation>("/api/split-presets/preview", {
			method: "POST",
			body: JSON.stringify({ id: preset.id, version: preset.version, amountMinor }),
			signal: controller.signal,
		});
		if (controller.signal.aborted) return;
		setPending(false);
		if (result.err) {
			const { catalog: current, message } = result.val as ApiError & { catalog?: PresetCatalog };
			if (current) {
				setCorrected(null);
				setRefreshed({ from: loadedCatalog, catalog: current });
			}
			setNotice({ message, retry: !current });
			return;
		}
		const { shareAllocations } = result.val;
		if (
			shareAllocations.length !== snapshot.shareAllocations.length ||
			shareAllocations.some(
				(share, i) =>
					share.participantId !== snapshot.shareAllocations[i].participantId ||
					share.shareAmountMinor !== snapshot.shareAllocations[i].shareAmountMinor,
			)
		) {
			setCorrected(result.val);
			setNotice({ message: "Los montos cambiaron. Revísalos antes de aplicar.", retry: false });
			return;
		}
		onApply(snapshot, preset);
		close("shareAllocations");
	}

	const error = proposal?.error ?? notice?.message;
	const { snapshot } = proposal ?? {};
	// Every division gets the room of the largest, so comparing them never moves the selector.
	const size = {
		"--people": Math.max(1, ...catalog.presets.map((p) => p.members.length)),
	} as CSSProperties;

	return (
		<div className="border-line flex min-w-0 flex-wrap items-center justify-between gap-3 border-y py-4 sm:col-span-2">
			<div
				aria-live="polite"
				className="min-w-0 flex-1 basis-52 text-sm leading-5 text-pretty [overflow-wrap:anywhere]"
			>
				<strong>{applied?.name ?? suggestion?.preset.name ?? "Divisiones guardadas"}</strong>
				{applied ? (
					<p className={`mt-1 ${applied.state === "stale" ? "text-danger" : "text-ink-muted"}`}>
						{appliedLabels[applied.state](formatMoney(applied.amountMinor))}
					</p>
				) : (
					<p className="text-ink-muted mt-1">
						{suggestion
							? suggestionLabel(suggestion.reason)
							: "Revisa un reparto antes de aplicarlo."}
					</p>
				)}
				{applied && suggestion && suggestion.preset.id !== applied.id ? (
					<p className="text-ink-muted mt-1">
						{suggestionLabel(suggestion.reason)}: {suggestion.preset.name}
					</p>
				) : null}
			</div>
			<div className="flex max-w-full flex-wrap gap-2">
				{applied ? (
					<Button
						disabled={disabled}
						variant="ghost"
						onClick={() =>
							document
								.querySelector<HTMLInputElement>("#shareAllocations input:not(:disabled)")
								?.focus()
						}
					>
						Ajustar montos
					</Button>
				) : null}
				<Button disabled={disabled} variant="secondary" onClick={show}>
					Ver divisiones
				</Button>
			</div>
			<Dialog open={open} title="Vista previa" onClose={() => close()}>
				<div
					className="flex h-[min(calc(17rem+var(--people)*4.25rem),calc(100dvh-6rem))] min-h-80 min-w-0 flex-col gap-3 text-sm sm:h-[min(calc(17rem+var(--people)*4.25rem),calc(100dvh-9.5rem))]"
					style={size}
				>
					<SelectField
						id="preset"
						label="División guardada"
						value={selected?.id ?? ""}
						onChange={(event) => {
							reset();
							setSelectedId(event.target.value);
						}}
						hint={
							selected
								? [
										splitMethods[selected.method],
										selected.id === applied?.id
											? copyLabel(applied, selected, snapshot)
											: selected.id === suggestion?.preset.id
												? suggestionLabel(suggestion.reason)
												: "",
									]
										.filter(Boolean)
										.join(" · ")
								: catalog.presets.length
									? "Elige otra para revisar sus montos."
									: "No quedan divisiones. Puedes dividir el gasto a mano."
						}
					>
						{selected ? null : (
							<option disabled value="">
								Selecciona una división
							</option>
						)}
						{catalog.presets.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</SelectField>
					<div
						aria-label="Reparto por persona"
						className="border-line focus-visible:outline-accent min-h-16 flex-1 overflow-y-auto overscroll-contain border-y focus-visible:outline-2"
						role="region"
						tabIndex={0}
					>
						{selected ? (
							<dl className="divide-line divide-y">
								{[...selected.members]
									.sort(
										(a, b) =>
											catalog.people.findIndex((p) => p.id === a.participantId) -
											catalog.people.findIndex((p) => p.id === b.participantId),
									)
									.map(({ participantId, value }) => {
										const share = snapshot?.shareAllocations.find(
											(s) => s.participantId === participantId,
										);
										return (
											<div
												className="flex flex-wrap items-baseline gap-x-4 py-2.5"
												key={participantId}
											>
												<dt className="min-w-0 flex-1 basis-24 leading-5 [overflow-wrap:anywhere]">
													{nameOf(participantId) || "Persona no encontrada"}
													<span className="text-ink-muted block text-xs">
														{describeMemberRule(selected, value)}
													</span>
												</dt>
												<dd className="ml-auto text-right font-semibold whitespace-nowrap tabular-nums max-[225px]:text-xs max-[225px]:tracking-tight">
													{share ? formatMoney(share.shareAmountMinor) : "—"}
												</dd>
											</div>
										);
									})}
							</dl>
						) : null}
					</div>
					{snapshot ? (
						<>
							<p className="flex flex-wrap justify-between gap-x-4 font-bold">
								{/* On a short screen part of the list is below the fold. */}
								<span>
									Total entre {formatCount(snapshot.participantIds.length, "persona", "personas")}
								</span>
								<span className="ml-auto whitespace-nowrap tabular-nums max-[225px]:text-xs max-[225px]:tracking-tight">
									{formatMoney(amountMinor)}
								</span>
							</p>
							<p className="text-ink-muted leading-5 text-pretty">
								{openAccount
									? "La cuenta abierta pasará a montos específicos. Las demás personas ya no podrán ajustar su parte."
									: "Reemplaza las personas y los montos del formulario."}
								{clearPayments ? (
									<strong className="text-ink"> Se desmarcarán los reembolsos iniciales.</strong>
								) : null}
							</p>
						</>
					) : null}
					{error ? (
						<p
							className="text-danger leading-5 text-pretty [overflow-wrap:anywhere] outline-none"
							ref={alert}
							role="alert"
							tabIndex={-1}
						>
							{error}
						</p>
					) : null}
					<p className="sr-only" role="status">
						{pending ? "Verificando la división…" : ""}
					</p>
					<div className="flex flex-wrap justify-end gap-2">
						<Button variant="secondary" onClick={() => close()}>
							Cancelar
						</Button>
						{proposal?.amountProblem ? (
							<Button onClick={() => close("amountMinor")}>
								{amountMinor > 0 ? "Corregir el monto" : "Ingresar el monto"}
							</Button>
						) : (
							// It stays focusable while it works, so a failure never leaves focus nowhere.
							<Button
								aria-disabled={pending}
								className="min-w-40 aria-disabled:cursor-progress aria-disabled:opacity-55"
								disabled={!snapshot}
								onClick={() => selected && snapshot && apply(selected, snapshot)}
							>
								{pending ? "Verificando…" : notice?.retry ? "Reintentar" : "Aplicar división"}
							</Button>
						)}
					</div>
				</div>
			</Dialog>
		</div>
	);
}
