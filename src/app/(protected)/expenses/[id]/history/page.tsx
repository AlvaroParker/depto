import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExpenseHistoryList } from "@/components/expenses/expense-history-list";
import { RestoreExpense } from "@/components/expenses/restore-expense";
import { requireHouseholdPage } from "@/lib/auth/page";
import { getExpenseHistoryView } from "@/lib/services/expense-history";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

export const metadata: Metadata = { title: "Historial del gasto" };

interface ExpenseHistoryPageProps {
	params: Promise<{ id: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const pageLinkClass =
	"border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold";

export default async function ExpenseHistoryPage({
	params,
	searchParams,
}: ExpenseHistoryPageProps) {
	const { actor } = await requireHouseholdPage();
	const { id } = await params;
	const cursor = Number((await searchParams).before);
	const before = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined;
	const result = await getExpenseHistoryView(actor, id, before);
	if (result.err) throw new Error("Could not load expense history.");
	if (!result.val) notFound();
	const { deletedBy, entries, expense, nextBeforeEventId, restoration } = result.val;
	const deleted = expense.deletedAt !== null;
	return (
		<main className="mx-auto max-w-5xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href={deleted ? "/expenses/deleted" : `/expenses/${expense.id}`}
			>
				← {deleted ? "Gastos eliminados" : "Volver al gasto"}
			</Link>
			<header className="mt-4 min-w-0">
				<h1 className="font-display text-3xl font-semibold tracking-[-0.03em] [overflow-wrap:anywhere] sm:text-4xl">
					{expense.name}
				</h1>
				<p className="text-ink-muted mt-3 text-sm leading-6 [overflow-wrap:anywhere]">
					<strong className="text-ink">{formatMoney(expense.amountMinor, expense.currency)}</strong>{" "}
					· {expense.kindName} · {formatExpenseDate(expense.expenseDate)} · Pagó&nbsp;
					{expense.payerName}
				</p>
			</header>

			<RestoreExpense
				currency={expense.currency}
				currentParticipantId={actor.participantId}
				deletedAt={expense.deletedAt}
				deletedBy={deletedBy}
				expenseId={expense.id}
				expenseName={expense.name}
				review={restoration}
			/>

			<section aria-labelledby="history-title" className="mt-10 min-w-0">
				<div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
					<h2 className="font-display text-2xl font-semibold" id="history-title">
						{before ? "Historial anterior" : "Historial"}
					</h2>
					{entries.length > 1 ? (
						<p className="text-ink-muted text-sm">Más recientes primero</p>
					) : null}
				</div>
				{entries.length ? (
					<ExpenseHistoryList entries={entries} />
				) : (
					<p className="text-ink-muted text-sm leading-6">
						{before
							? "No hay cambios más antiguos."
							: "Este gasto no tiene cambios registrados todavía."}
					</p>
				)}
				{before || nextBeforeEventId ? (
					<nav aria-label="Paginación del historial" className="mt-6 flex flex-wrap gap-2">
						{before ? (
							<Link className={pageLinkClass} href={`/expenses/${expense.id}/history`}>
								Cambios más recientes
							</Link>
						) : null}
						{nextBeforeEventId ? (
							<Link
								className={pageLinkClass}
								href={`/expenses/${expense.id}/history?before=${nextBeforeEventId}`}
							>
								Cambios más antiguos
							</Link>
						) : null}
					</nav>
				) : null}
			</section>
		</main>
	);
}
