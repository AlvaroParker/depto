"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import {
	allocateSplitPreset,
	type PresetAllocation,
	type PresetCatalog,
	type PresetContext,
	type SplitPreset,
	splitMethods,
	suggestSplitPreset,
} from "@/lib/split-presets";
import { formatMoney } from "@/lib/util/format";

interface PickerProps {
	catalog: PresetCatalog;
	context: PresetContext;
	amountMinor: number;
	onApply: (snapshot: PresetAllocation) => void;
	clearPayments: boolean;
	disabled: boolean;
}

function preview(preset: SplitPreset, amountMinor: number, catalog: PresetCatalog) {
	try {
		return { snapshot: allocateSplitPreset(preset, amountMinor, catalog.people) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : "Revisa la división." };
	}
}

export function SplitPresetPicker({
	catalog,
	context,
	amountMinor,
	onApply,
	clearPayments,
	disabled,
}: PickerProps) {
	const [selected, setSelected] = useState<SplitPreset | null>(null);
	const [error, setError] = useState("");
	const [pending, startTransition] = useTransition();
	const suggestion = suggestSplitPreset(catalog, context);
	const proposal = selected && preview(selected, amountMinor, catalog);
	function choose(preset: SplitPreset | null) {
		if (pending) return;
		setError("");
		setSelected(preset);
	}
	function apply(preset: SplitPreset, snapshot: PresetAllocation) {
		startTransition(async () => {
			const result = await apiRequest<PresetAllocation>("/api/split-presets/preview", {
				method: "POST",
				body: JSON.stringify({ id: preset.id, version: preset.version, amountMinor }),
			});
			if (result.err) {
				setError(result.val.message);
				return;
			}
			if (
				result.val.shareAllocations.some(
					(share, i) =>
						share.participantId !== snapshot.shareAllocations[i]?.participantId ||
						share.shareAmountMinor !== snapshot.shareAllocations[i]?.shareAmountMinor,
				) ||
				snapshot.shareAllocations.length !== result.val.shareAllocations.length
			) {
				setError("La división cambió. Recarga la página para revisarla.");
				return;
			}
			onApply(snapshot);
			setSelected(null);
		});
	}
	return (
		<div className="border-line flex min-w-0 flex-wrap items-center justify-between gap-3 border-y py-4 sm:col-span-2">
			<div className="min-w-0 flex-1 basis-52 text-sm [overflow-wrap:anywhere]">
				<strong>{suggestion ? suggestion.preset.name : "Divisiones guardadas"}</strong>
				<p className="text-ink-muted mt-1">
					{suggestion
						? suggestion.reason === "Casa"
							? "Sugerida para la casa"
							: "Sugerida por " + suggestion.reason.toLowerCase()
						: "Revisa un reparto antes de aplicarlo."}
				</p>
			</div>
			<Button
				disabled={disabled}
				variant="secondary"
				onClick={() => choose(suggestion?.preset ?? catalog.presets[0])}
			>
				Ver divisiones
			</Button>
			<Dialog open={Boolean(selected)} title="Vista previa" onClose={() => choose(null)}>
				{selected && proposal ? (
					<div className="grid min-w-0 gap-4 text-sm">
						<SelectField
							id="preset"
							label="División guardada"
							value={selected.id}
							disabled={pending}
							onChange={(e) => choose(catalog.presets.find((p) => p.id === e.target.value) ?? null)}
						>
							{catalog.presets.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name}
								</option>
							))}
						</SelectField>
						<p className="text-ink-muted [overflow-wrap:anywhere]">
							{splitMethods[selected.method]} · {selected.name}
						</p>
						{proposal.snapshot ? (
							<>
								<dl className="divide-line divide-y">
									{proposal.snapshot.shareAllocations.map((share) => (
										<div
											key={share.participantId}
											className="flex flex-wrap justify-between gap-2 py-3"
										>
											<dt className="min-w-0 [overflow-wrap:anywhere]">
												{catalog.people.find((p) => p.id === share.participantId)?.name}
											</dt>
											<dd className="font-semibold tabular-nums">
												{formatMoney(share.shareAmountMinor)}
											</dd>
										</div>
									))}
									<div className="flex flex-wrap justify-between gap-2 pt-3 font-bold">
										<dt>Total en CLP</dt>
										<dd className="tabular-nums">{formatMoney(amountMinor)}</dd>
									</div>
								</dl>
								<p className="text-ink-muted leading-5">
									Al aplicar se reemplazan las personas y los montos del formulario.{" "}
									{clearPayments ? "Se desmarcarán los reembolsos iniciales. " : ""}Puedes ajustar
									las partes antes de guardar.
								</p>
							</>
						) : null}
						{error || proposal.error ? (
							<p role="alert" className="text-danger [overflow-wrap:anywhere]">
								{error || proposal.error}
							</p>
						) : null}
						<div className="flex flex-wrap justify-end gap-2">
							<Button disabled={pending} variant="secondary" onClick={() => choose(null)}>
								Cancelar
							</Button>
							<Button
								disabled={pending || !proposal.snapshot}
								onClick={() => proposal.snapshot && apply(selected, proposal.snapshot)}
							>
								{pending ? "Verificando…" : "Aplicar división"}
							</Button>
						</div>
					</div>
				) : null}
			</Dialog>
		</div>
	);
}
