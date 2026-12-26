"use client";

import {
	ArrowLeft,
	ArrowRight,
	ChevronLeft,
	ChevronRight,
	Pencil,
	Plus,
	TriangleAlert,
	Wallet,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import type { BudgetCategory, BudgetReport } from "@/lib/types/monthly-budgets";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { calendarMonthBounds, calendarMonthIndex } from "@/lib/util/spending-insights";
import { BudgetEditor } from "./budget-editor";

function money(value: number | null) {
	return value === null ? "Por confirmar" : formatMoney(value);
}

function closingLabel(historical: boolean, incomplete: boolean) {
	return historical ? "Cierre registrado" : incomplete ? "Cierre parcial" : "Cierre estimado";
}

function Figures({ values }: { values: [string, number | null | string][] }) {
	const wide = values.some(([, value]) => typeof value === "number" && value >= 1_000_000_000);
	return (
		<dl
			className={
				wide ? "flex flex-wrap gap-x-6 gap-y-3" : "grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4"
			}
		>
			{values.map(([label, value]) => (
				<div key={label} className="min-w-0 grow">
					<dt className="text-ink-muted text-sm">{label}</dt>
					<dd className="mt-0.5 font-semibold [overflow-wrap:anywhere]">
						{typeof value === "string" ? value : money(value)}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** The sum behind the projected close. The signs stay with their amounts when the figures wrap. */
function closingFigures(
	{ actualMinor, additionalMinor, incomplete, projectedMinor }: BudgetReport["totals"],
	historical: boolean,
): [string, number][] {
	return [
		["Gastado", actualMinor],
		["+ Cuentas por sumar", additionalMinor],
		["= " + closingLabel(historical, incomplete), projectedMinor],
	];
}

/** The estimate before any boleta arrived. It informs, but takes no part in the sum above it. */
function OriginalEstimate({ value }: { value: number | null }) {
	return (
		<p className="text-ink-muted mt-3 text-sm [overflow-wrap:anywhere]">
			Previsto originalmente en cuentas: {money(value)}
		</p>
	);
}

/** What is left today, and whether the bills still to come would go over the limit. */
function LimitStatus({ category }: { category: BudgetCategory }) {
	const { additionalMinor, incomplete, limitMinor, projectedMinor, remainingMinor } = category;
	if (limitMinor === null || remainingMinor === null) return null;
	const overage = projectedMinor - limitMinor;
	// Bills left out of a partial projection can only add to it.
	const amount = (incomplete ? "al menos " : "") + money(overage);
	if (remainingMinor < 0)
		return (
			<>
				<p className="text-danger text-sm font-semibold">Exceso de {money(-remainingMinor)}</p>
				{additionalMinor > 0 && (
					<p className="text-pending-strong text-sm">
						Con las cuentas por sumar, el exceso llegaría a {amount}
					</p>
				)}
			</>
		);
	if (overage > 0)
		return (
			<>
				<p className="text-pending-strong flex items-start gap-1.5 font-semibold">
					<TriangleAlert aria-hidden className="mt-1 shrink-0" size={16} />
					<span className="min-w-0">Exceso proyectado de {amount}</span>
				</p>
				<p className="text-ink-muted text-sm">
					Disponible {money(remainingMinor)} antes de sumar las cuentas
				</p>
			</>
		);
	return incomplete || additionalMinor > 0 ? (
		<p className="text-sm font-semibold">
			Disponible {money(remainingMinor)} antes de sumar las cuentas
		</p>
	) : (
		<p className="text-positive-strong text-sm font-semibold">Disponible {money(remainingMinor)}</p>
	);
}

function Commitments({ report }: { report: BudgetReport }) {
	const { commitments, month, scope, today } = report;
	return (
		<section className="mt-8">
			<div className="flex flex-wrap items-center justify-between gap-x-3">
				<h2 className="font-display text-2xl font-semibold">Cuentas previstas</h2>
				<Link
					href={"/household/bills?month=" + month}
					className="text-accent-strong inline-flex min-h-11 items-center gap-2 text-sm font-semibold hover:underline"
				>
					Revisar cuentas <ArrowRight size={16} aria-hidden />
				</Link>
			</div>
			{!commitments.length ? (
				<p className="text-ink-muted mt-2 text-sm">No hay cuentas previstas para este mes.</p>
			) : (
				<ul className="divide-line border-line bg-paper mt-3 divide-y rounded-2xl border">
					{commitments.map((c, i) => {
						const due = c.dueDate && formatExpenseDate(c.dueDate);
						const overdue = !c.paidOn && c.dueDate && c.dueDate < today;
						const status = c.expenseDate
							? (c.expenseChanged ? "Gasto modificado" : "Gasto vinculado") +
								" · " +
								formatExpenseDate(c.expenseDate)
							: c.possibleMatches
								? "Posible coincidencia. Revisa el vínculo antes de sumarla."
								: c.projection === "unknown"
									? "Faltan datos. Sin sumar al cierre."
									: c.projection === "included"
										? "Incluida en la proyección"
										: "Sin gasto vinculado";
						return (
							<li
								key={i}
								className="flex flex-wrap items-start justify-between gap-x-5 gap-y-2 px-4 py-4 text-sm [overflow-wrap:anywhere] sm:px-6"
							>
								<div className="grid min-w-0 grow basis-56 gap-1">
									<h3 className="text-base font-semibold">{c.label}</h3>
									<p className={overdue ? "text-danger" : "text-ink-muted"}>
										{c.paidOn
											? "Proveedor pagado el " + formatExpenseDate(c.paidOn)
											: due
												? (overdue ? "Venció el " : "Vence el ") + due
												: "Sin vencimiento"}
									</p>
									<p className="text-ink-muted">
										{c.deleted && "Gasto eliminado. "}
										{status}
									</p>
									{!c.kindId && <p className="text-ink-muted">Sin categoría</p>}
								</div>
								<div className="grid gap-1 sm:text-right">
									<p>
										{c.invoiceMinor === null ? "Estimación" : "Boleta"} ·{" "}
										<strong>{money(c.invoiceMinor ?? c.expectedMinor)}</strong>
									</p>
									{scope === "personal" && !c.expenseDate && (
										<p>
											Tu parte estimada · <strong>{money(c.estimatedShareMinor)}</strong>
										</p>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}

export function MonthlyBudgets({ report, canEdit }: { report: BudgetReport; canEdit: boolean }) {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	const [view, setView] = useState<BudgetCategory | "new" | "month" | null>(null);
	const [notice, setNotice] = useState("");
	const { month, scope, totals, historical, categories, commitments, otherCurrencyCount } = report;
	const monthName = new Intl.DateTimeFormat("es-CL", {
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	}).format(new Date(month + "-01T00:00:00Z"));
	const personal = scope === "personal";
	const active = categories.filter(
		(c) => c.limitMinor !== null || c.actualMinor || commitments.some((b) => b.kindId === c.kindId),
	);
	function navigate(period: string, nextScope = scope) {
		setView(null);
		startTransition(() =>
			router.push(`/household/budgets?month=${period}&scope=${nextScope}`, { scroll: false }),
		);
	}
	function step(offset: number) {
		navigate(calendarMonthBounds(calendarMonthIndex(month) + offset).dateFrom.slice(0, 7));
	}
	const add = canEdit && categories.some((c) => c.limitMinor === null) && (
		<Button disabled={pending} onClick={() => setView("new")}>
			<Plus size={17} aria-hidden />
			Nuevo límite
		</Button>
	);
	return (
		<>
			<Link
				href="/household"
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2 text-sm hover:underline"
			>
				<ArrowLeft size={16} aria-hidden />
				Casa y proveedores
			</Link>
			<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
				Presupuestos
			</h1>
			<div className="mt-5 flex flex-wrap items-center justify-between gap-3">
				<div className="border-line-strong bg-paper inline-flex max-w-full items-center rounded-full border">
					<Button
						className="size-11 shrink-0 p-0"
						variant="ghost"
						disabled={pending || month === "1000-01"}
						aria-label="Mes anterior"
						onClick={() => step(-1)}
					>
						<ChevronLeft aria-hidden size={20} />
					</Button>
					<Button
						variant="ghost"
						className="text-ink min-w-0 px-2 sm:px-5"
						aria-label={"Cambiar mes, " + monthName}
						disabled={pending}
						onClick={() => setView("month")}
					>
						<span className="first-letter:uppercase">{monthName}</span>
					</Button>
					<Button
						className="size-11 shrink-0 p-0"
						variant="ghost"
						disabled={pending || month === "9999-12"}
						aria-label="Mes siguiente"
						onClick={() => step(1)}
					>
						<ChevronRight aria-hidden size={20} />
					</Button>
				</div>
				<div
					role="group"
					aria-label="Vista del presupuesto"
					className="bg-paper-strong inline-flex rounded-full"
				>
					{(["personal", "household"] as const).map((s) => (
						<Button
							key={s}
							variant="ghost"
							aria-pressed={scope === s}
							disabled={pending}
							className="aria-pressed:bg-ink aria-pressed:text-paper"
							onClick={() => navigate(month, s)}
						>
							{s === "personal" ? "Personal" : "Casa"}
						</Button>
					))}
				</div>
			</div>
			<p className="text-ink-muted mt-3 text-sm">
				{personal
					? "Solo tú ves estos límites. El consumo suma tus partes de los gastos."
					: canEdit
						? "Toda la casa ve estos límites y el consumo total."
						: "Solo quienes administran la casa pueden cambiar estos límites."}
			</p>
			{(active.length > 0 || commitments.length > 0 || otherCurrencyCount > 0) && (
				<section aria-label="Resumen del mes" className="border-line-strong mt-5 border-y py-4">
					<Figures values={closingFigures(totals, historical)} />
					<OriginalEstimate value={totals.expectedMinor} />
					{totals.incomplete && (
						<p className="text-pending-strong mt-3 text-sm">
							Quedan cuentas por revisar. Las posibles coincidencias y los montos sin confirmar no
							se suman.
						</p>
					)}
					{otherCurrencyCount > 0 && (
						<p className="text-pending-strong mt-3 text-sm">
							{otherCurrencyCount === 1
								? "Hay 1 gasto en otra moneda que no está incluido en estos montos."
								: `Hay ${otherCurrencyCount} gastos en otra moneda que no están incluidos en estos montos.`}
						</p>
					)}
					<details className="mt-1 text-sm">
						<summary className="text-accent-strong w-fit cursor-pointer py-3 font-semibold">
							Cómo se calcula el cierre
						</summary>
						<p className="text-ink-muted max-w-prose leading-6">
							{historical
								? "En meses pasados solo contamos los gastos registrados por fecha del gasto."
								: "Sumamos al consumo las cuentas sin gasto vinculado, incluso si ya se pagaron al proveedor. Usamos la boleta o, si falta, el monto previsto. Las cuentas sin categoría solo se suman al total."}{" "}
							El monto previsto originalmente viene de las reglas del mes y no se suma aparte.{" "}
							{personal && "Estimamos tu parte con la división de cada cuenta. "}Los gastos
							vinculados cuentan una sola vez, según la fecha y división del gasto. Los reembolsos
							no cambian el consumo. El cierre no indica cuánto debes.
						</p>
					</details>
				</section>
			)}
			<p role="status" className="text-positive-strong min-h-6 pt-1 text-sm">
				{pending ? "Actualizando…" : notice}
			</p>
			<section aria-label="Presupuestos por categoría" aria-busy={pending}>
				{active.length ? (
					<>
						<div className="mb-4 flex flex-wrap items-center justify-between gap-3">
							<h2 className="font-display text-2xl font-semibold">Por categoría</h2>
							{add}
						</div>
						<ul className="border-line bg-paper divide-line divide-y rounded-2xl border">
							{active.map((c) => (
								<li key={c.kindId} className="px-4 py-4 sm:px-6">
									<div className="mb-2 flex items-center justify-between gap-3">
										<div className="min-w-0 [overflow-wrap:anywhere]">
											<h3 className="text-lg font-semibold">{c.name}</h3>
											<LimitStatus category={c} />
										</div>
										{canEdit && (
											<Button
												disabled={pending}
												variant="ghost"
												className="shrink-0 px-3"
												aria-label={
													(c.revision ? "Editar límite de " : "Fijar límite de ") + c.name
												}
												onClick={() => setView(c)}
											>
												<Pencil size={16} aria-hidden />
												{c.revision ? "Editar" : "Fijar límite"}
											</Button>
										)}
									</div>
									<Figures
										values={[
											...closingFigures(c, historical),
											["Límite", c.limitMinor ?? "Sin límite"],
										]}
									/>
									<OriginalEstimate value={c.expectedMinor} />
								</li>
							))}
						</ul>
					</>
				) : (
					<EmptyState
						icon={Wallet}
						title="Sin presupuestos por categoría"
						description={
							canEdit
								? "Elige una categoría y define cuánto quieres gastar este mes."
								: "Cuando se registren gastos o límites, podrás consultarlos aquí."
						}
						action={add}
					/>
				)}
			</section>
			<Commitments report={report} />
			{view === "month" ? (
				<Dialog open title="Elegir mes" onClose={() => setView(null)}>
					<form
						className="grid gap-5"
						onSubmit={(event) => {
							event.preventDefault();
							navigate(String(new FormData(event.currentTarget).get("month")));
						}}
					>
						<Field
							label="Mes del presupuesto"
							id="month"
							type="month"
							name="month"
							defaultValue={month}
							min="1000-01"
							max="9999-12"
							required
						/>
						<Button type="submit">Ver presupuesto</Button>
					</form>
				</Dialog>
			) : (
				view &&
				canEdit && (
					<BudgetEditor
						report={report}
						initial={view}
						monthName={monthName}
						close={() => setView(null)}
						saved={(message) => {
							setView(null);
							setNotice(message);
							startTransition(() => router.refresh());
						}}
					/>
				)
			)}
		</>
	);
}
