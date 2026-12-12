import type { Metadata } from "next";
import Link from "next/link";
import { DraftList } from "@/components/expenses/draft-list";
import { requireHouseholdPage } from "@/lib/auth/page";
import { listExpenseDrafts } from "@/lib/db/expense-drafts";

export const metadata: Metadata = { title: "Borradores" };

export default async function ExpenseDraftsPage() {
	const { actor } = await requireHouseholdPage();
	const drafts = await listExpenseDrafts(actor);
	if (drafts.err) throw new Error("Could not load expense drafts.");
	return (
		<main className="mx-auto max-w-6xl px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href="/expenses"
			>
				← Volver a gastos
			</Link>
			<header className="mt-6 mb-8">
				<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
					Gastos por terminar
				</p>
				<h1 className="font-display mt-2 text-4xl font-semibold tracking-[-0.03em]">Borradores</h1>
				<p className="text-ink-muted mt-3">No afectan saldos ni pagos hasta que los publiques.</p>
			</header>
			<DraftList drafts={drafts.val} />
		</main>
	);
}
