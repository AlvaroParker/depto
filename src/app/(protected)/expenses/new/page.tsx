import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExpenseForm } from "@/components/expenses/expense-form";
import { requireHouseholdPage } from "@/lib/auth/page";
import { FORM_COLUMN } from "@/lib/const/layout";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { findActiveParticipants } from "@/lib/db/participants";
import { readPresetCatalog } from "@/lib/db/split-presets";

export const metadata: Metadata = { title: "Agregar gasto" };

export default async function NewExpensePage() {
	const { actor } = await requireHouseholdPage();
	const [participants, expenseKinds, presets] = await Promise.all([
		findActiveParticipants(actor.householdId),
		listExpenseKinds(actor.householdId),
		readPresetCatalog(actor),
	]);
	if (participants.err || expenseKinds.err || expenseKinds.val.length === 0) notFound();
	const defaultDate = new Intl.DateTimeFormat("en-CA", {
		timeZone: "America/Santiago",
	}).format(new Date());
	return (
		<main className="mx-auto max-w-6xl px-4 py-7 sm:px-7 sm:py-10">
			<div className={FORM_COLUMN}>
				<Link
					className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
					href="/expenses"
				>
					← Volver a gastos
				</Link>
				<header className="mt-6 mb-8">
					<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
						Nuevo registro
					</p>
					<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em]">
						Agregar gasto
					</h1>
					<p className="text-ink-muted mt-3">
						Anota quién pagó y nosotros hacemos la división exacta.
					</p>
				</header>
			</div>
			<ExpenseForm
				defaultDate={defaultDate}
				expenseKinds={expenseKinds.val}
				participants={participants.val}
				presets={presets.ok ? presets.val : null}
			/>
		</main>
	);
}
