"use client";

import {
	ArrowLeft,
	CalendarDays,
	ChevronLeft,
	ChevronRight,
	CircleCheck,
	Clock3,
	Paperclip,
	Settings2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import type { BillInbox, MonthlyBill } from "@/lib/types/household-bills";
import { formatExpenseDate, formatMoney, formatMonth } from "@/lib/util/format";
import { participantNames, withoutDepartureNote } from "@/lib/util/participant-names";
import { BillDetail } from "./bill-detail";
import { BillNotices } from "./bill-notices";
import type { BillNoticesInbox } from "@/lib/types/bill-observations";
import { BillRules, type RuleSettings } from "./bill-rules";

function offsetMonth(month: string, step: number) {
	const date = new Date(month + "-01T00:00:00Z");
	date.setUTCMonth(date.getUTCMonth() + step);
	return date.toISOString().slice(0, 7);
}

/** Number namesakes as elsewhere in Depto, keeping the inbox wording for people who left. */
function billNames(inbox: BillInbox): ReadonlyMap<string, string> {
	const labels = participantNames(
		inbox.participants.map((p, sortOrder) => ({ ...p, slug: p.id, sortOrder })),
	);
	return new Map(
		inbox.participants.map(({ id, active }) => {
			const label = labels.get(id)!;
			return [id, active ? label : withoutDepartureNote(label) + " (ya salió)"];
		}),
	);
}

function BillRow({
	bill,
	names,
	today,
	open,
}: {
	bill: MonthlyBill;
	names: ReadonlyMap<string, string>;
	today: string;
	open: () => void;
}) {
	const amount = bill.actualAmountMinor ?? bill.expectedAmountMinor;
	const overdue = !bill.paidOn && bill.dueDate && bill.dueDate < today;
	const due = bill.dueDate ? formatExpenseDate(bill.dueDate) : null;
	return (
		<li>
			<button
				type="button"
				className="hover:bg-paper-strong/60 focus-visible:outline-accent relative flex w-full min-w-0 flex-wrap items-start gap-x-2 gap-y-3 py-5 pr-10 pl-4 text-left [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 sm:pr-12 sm:pl-6 md:grid md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(max-content,0.85fr)] md:items-center"
				onClick={open}
			>
				<span className="grid min-w-0 grow basis-36 gap-1">
					<span className="font-semibold">{bill.label}</span>
					<span
						className={overdue ? "text-danger text-sm font-semibold" : "text-ink-muted text-sm"}
					>
						{due
							? (bill.dueDate && bill.dueDate < today ? "Venció el " : "Vence el ") + due
							: "Sin vencimiento"}
					</span>
					{bill.responsibleId && (
						<span className="text-ink-muted text-sm">
							{names.get(bill.responsibleId) ?? "Integrante (ya salió)"}
						</span>
					)}
				</span>
				<span className="order-last flex basis-full flex-wrap gap-x-4 gap-y-1 text-sm md:order-none md:grid">
					{bill.paidOn ? (
						<span className="text-positive-strong flex items-center gap-2 font-medium">
							<CircleCheck className="shrink-0" size={16} aria-hidden />
							Proveedor pagado
						</span>
					) : (
						<span className="text-pending-strong flex items-center gap-2 font-medium">
							<Clock3 size={16} aria-hidden className="shrink-0" />
							Por pagar al proveedor
						</span>
					)}
					<span className="text-ink-muted">
						{bill.deletedExpenseId
							? "Gasto eliminado"
							: bill.expense?.changed
								? "Gasto modificado"
								: bill.expense
									? "Gasto vinculado"
									: bill.draft
										? "Gasto en preparación"
										: bill.charge
											? "Por acordar en una salida"
											: "Sin gasto vinculado"}
					</span>
					{bill.expense && (
						<span className="text-ink-muted">
							{bill.expense.remainingMinor
								? formatMoney(bill.expense.remainingMinor, bill.expense.currency) +
									" por reembolsar"
								: bill.expense.settledMinor
									? bill.expense.settledMinor === bill.expense.reimbursedMinor
										? "Saldado por acuerdos"
										: "Saldado con transferencias y acuerdos"
									: bill.expense.reimbursedMinor
										? "Reembolsos completos"
										: "Sin reembolsos"}
						</span>
					)}
				</span>
				<span className="grid max-w-full gap-1 text-right">
					<span className="font-semibold sm:text-lg">
						{amount === null ? "Sin monto" : formatMoney(amount)}
					</span>
					<span className="text-ink-muted flex items-center justify-end gap-1 text-sm">
						{bill.invoice && <Paperclip size={15} aria-label="Archivo adjunto" />}
						{bill.actualAmountMinor === null
							? amount === null
								? "Por recibir"
								: "Estimado"
							: "Boleta recibida"}
					</span>
				</span>
				<ChevronRight
					aria-hidden
					className="text-ink-muted absolute top-1/2 right-3 -translate-y-1/2 sm:right-5"
					size={19}
				/>
			</button>
		</li>
	);
}

export function BillsInbox({
	inbox,
	observations,
	today,
	viewerId,
	settings,
}: {
	inbox: BillInbox;
	observations: BillNoticesInbox | null;
	today: string;
	viewerId: string;
	settings: RuleSettings | null;
}) {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	// An open bill keeps the revision it was opened with, so a refresh cannot apply its
	// edits, file or chosen expense to a version the person has not seen.
	const [view, setView] = useState<
		{ type: "month" | "rules" } | { type: "bill"; bill: MonthlyBill } | null
	>(null);
	const [notice, setNotice] = useState("");
	const { bills, month } = inbox;
	const names = billNames(inbox);
	const monthName = formatMonth(month);
	const outstanding = bills.filter((b) => !b.paidOn).length;
	function navigate(value: string) {
		setView(null);
		startTransition(() => router.push("/household/bills?month=" + value, { scroll: false }));
	}
	function saved(message: string) {
		setNotice(message);
		setView(null);
		startTransition(() => router.refresh());
	}
	const rules = (
		<Button variant="secondary" onClick={() => setView({ type: "rules" })}>
			<Settings2 aria-hidden size={18} /> Reglas
		</Button>
	);
	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Link
					href="/household"
					className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2 text-sm hover:underline"
				>
					<ArrowLeft size={16} aria-hidden /> Casa y proveedores
				</Link>
				{settings && inbox.rules.length > 0 && rules}
			</div>
			<header className="mt-2">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
					Cuentas del mes
				</h1>
			</header>
			<div className="mt-6 flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
				<div className="border-line-strong bg-paper inline-flex max-w-full items-center rounded-full border">
					<Button
						className="size-11 shrink-0 p-0"
						variant="ghost"
						disabled={pending || month === "1000-01"}
						aria-label="Mes anterior"
						onClick={() => navigate(offsetMonth(month, -1))}
					>
						<ChevronLeft aria-hidden size={20} />
					</Button>
					<Button
						className="min-w-0 px-2 sm:px-5"
						variant="ghost"
						onClick={() => setView({ type: "month" })}
						aria-label={"Cambiar mes, " + monthName}
					>
						<span className="text-ink font-semibold first-letter:uppercase">{monthName}</span>
					</Button>
					<Button
						className="size-11 shrink-0 p-0"
						variant="ghost"
						disabled={pending || month === "9999-12"}
						aria-label="Mes siguiente"
						onClick={() => navigate(offsetMonth(month, 1))}
					>
						<ChevronRight aria-hidden size={20} />
					</Button>
				</div>
				<div className="flex grow flex-wrap items-center justify-between gap-x-3 sm:justify-end sm:gap-x-6">
					<p className="text-ink-muted text-sm" role="status" tabIndex={-1} id="bill-status">
						{pending
							? "Actualizando…"
							: notice ||
								(bills.length
									? outstanding
										? outstanding + " de " + bills.length + " por pagar"
										: "Todo pagado a proveedores"
									: "")}
					</p>
					{!!observations?.items.length && (
						<a
							className="text-accent-strong inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4"
							href="#avisos"
						>
							{observations.more
								? "Más de 20 avisos por revisar"
								: observations.items.length === 1
									? "1 aviso por revisar"
									: observations.items.length + " avisos por revisar"}
						</a>
					)}
				</div>
			</div>
			<section className="mt-5" aria-label={"Cuentas de " + monthName} aria-busy={pending}>
				{bills.length ? (
					<ul className="divide-line border-line bg-paper divide-y overflow-hidden rounded-2xl border">
						{bills.map((b) => (
							<BillRow
								bill={b}
								names={names}
								key={b.ruleId}
								today={today}
								open={() => setView({ type: "bill", bill: b })}
							/>
						))}
					</ul>
				) : (
					<EmptyState
						icon={CalendarDays}
						title="No hay cuentas para este mes"
						description={
							settings
								? "Define cuándo llegan las cuentas y quién se encarga de pagarlas. Puedes usar los proveedores de Casa."
								: "Cuando alguien que administra la casa configure las cuentas, podrás registrar boletas y pagos aquí."
						}
						action={
							settings && !inbox.rules.length ? (
								<Button onClick={() => setView({ type: "rules" })}>Crear primera regla</Button>
							) : undefined
						}
					/>
				)}
			</section>
			<BillNotices
				inbox={inbox}
				names={names}
				observations={observations}
				pending={pending}
				saved={saved}
			/>
			{view?.type === "month" && (
				<Dialog title="Elegir mes" open onClose={() => setView(null)}>
					<form
						className="grid gap-5"
						onSubmit={(event) => {
							event.preventDefault();
							navigate(String(new FormData(event.currentTarget).get("month")));
						}}
					>
						<Field
							label="Mes de la cuenta"
							id="month"
							type="month"
							name="month"
							defaultValue={month}
							min="1000-01"
							max="9999-12"
							required
						/>
						<Button type="submit">Ver cuentas</Button>
					</form>
				</Dialog>
			)}
			{view?.type === "rules" && settings && (
				<BillRules
					inbox={inbox}
					names={names}
					settings={settings}
					close={() => setView(null)}
					saved={saved}
				/>
			)}
			{view?.type === "bill" && (
				<BillDetail
					applied={observations?.applied.find((item) => item.ruleId === view.bill.ruleId)}
					opened={view.bill}
					latest={bills.find((b) => b.ruleId === view.bill.ruleId) ?? null}
					names={names}
					today={today}
					viewerId={viewerId}
					close={() => setView(null)}
					saved={saved}
				/>
			)}
		</>
	);
}
