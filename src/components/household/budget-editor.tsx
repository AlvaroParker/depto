"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, SelectField } from "@/components/ui/field";
import { apiRequest } from "@/lib/api/client";
import type { BudgetCategory, BudgetReport } from "@/lib/types/monthly-budgets";
import { formatMoney } from "@/lib/util/format";

export function BudgetEditor({
	report,
	monthName,
	initial,
	close,
	saved,
}: {
	report: BudgetReport;
	monthName: string;
	initial: BudgetCategory | "new";
	close: () => void;
	saved: (message: string) => void;
}) {
	const options = report.categories.filter((c) => c.limitMinor === null);
	const [kindId, setKindId] = useState(initial === "new" ? options[0].kindId : initial.kindId);
	const category = initial === "new" ? null : initial;
	const [value, setValue] = useState(String(category?.limitMinor ?? ""));
	const [error, setError] = useState("");
	const [removing, setRemoving] = useState(false);
	const [busy, setBusy] = useState(false);
	const valid = /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
	async function submit() {
		if (!removing && !valid)
			return setError(
				/^\d+$/.test(value)
					? "El máximo es " + formatMoney(Number.MAX_SAFE_INTEGER) + "."
					: "Ingresa un número entero desde $0.",
			);
		setBusy(true);
		const result = await apiRequest("/api/monthly-budgets", {
			method: "PUT",
			body: JSON.stringify({
				scope: report.scope,
				month: report.month,
				kindId,
				revision: category?.revision ?? null,
				amountMinor: removing ? null : Number(value),
			}),
		});
		if (result.err) {
			setError(result.val.message);
			setBusy(false);
			return;
		}
		saved(removing ? "Límite eliminado." : "Límite guardado.");
	}
	return (
		<Dialog
			open
			title={
				removing ? "¿Quitar este límite?" : !category?.revision ? "Nuevo límite" : "Editar límite"
			}
			description={(report.scope === "personal" ? "Personal" : "Casa") + " · " + monthName}
			onClose={() => {
				if (!busy) close();
			}}
		>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<fieldset disabled={busy} className="grid min-w-0 gap-4">
					{!category ? (
						<SelectField
							id="budget-category"
							label="Categoría"
							value={kindId}
							onChange={(event) => setKindId(event.target.value)}
						>
							{options.map((c) => (
								<option key={c.kindId} value={c.kindId}>
									{c.name}
								</option>
							))}
						</SelectField>
					) : (
						<p className="font-semibold [overflow-wrap:anywhere]">{category.name}</p>
					)}
					{removing ? (
						<p>Se conservarán los gastos y las cuentas de esta categoría.</p>
					) : (
						<Field
							id="budget-amount"
							label="Límite mensual en CLP"
							inputMode="numeric"
							aria-invalid={Boolean(error && !valid)}
							aria-errormessage="budget-error"
							value={value}
							onChange={(event) => {
								setValue(event.target.value);
								setError("");
							}}
							hint={valid ? formatMoney(Number(value)) : "Escribe el monto sin puntos ni comas."}
						/>
					)}
					<p id="budget-error" className="text-danger min-h-5 text-sm" role="alert">
						{error}
					</p>
					<div className="flex flex-wrap items-center justify-end gap-2">
						{removing ? (
							<Button variant="ghost" onClick={() => setRemoving(false)}>
								Volver
							</Button>
						) : (
							category?.revision && (
								<Button
									variant="ghost"
									className="text-danger"
									onClick={() => {
										setRemoving(true);
										setError("");
									}}
								>
									Quitar límite
								</Button>
							)
						)}
						<Button type="submit" variant={removing ? "danger" : "primary"}>
							{busy ? "Guardando…" : removing ? "Confirmar eliminación" : "Guardar límite"}
						</Button>
					</div>
				</fieldset>
			</form>
		</Dialog>
	);
}
