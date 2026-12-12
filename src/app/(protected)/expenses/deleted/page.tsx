import type { Metadata } from "next";
import { Trash2 } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DeletedExpenseList } from "@/components/expenses/deleted-expense-list";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { listDeletedExpenses } from "@/lib/services/expense-history";

export const metadata: Metadata = { title: "Gastos eliminados" };

interface DeletedExpensesPageProps {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const pageLinkClass =
	"border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold";

export default async function DeletedExpensesPage({ searchParams }: DeletedExpensesPageProps) {
	const { actor } = await requireHouseholdPage();
	const requested = Number((await searchParams).page);
	const page = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
	const result = await listDeletedExpenses(actor, page);
	if (result.err) throw new Error("Could not load deleted expenses.");
	const { deletedBy, expenses, total, totalPages } = result.val;
	// Restoring the last expense of the last page leaves that page empty.
	if (page > totalPages) redirect(`/expenses/deleted?page=${totalPages}`);
	return (
		<main className="mx-auto max-w-6xl px-4 py-7 sm:px-7 sm:py-10">
			<Link
				className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm"
				href="/expenses"
			>
				← Todos los gastos
			</Link>
			<header className="mt-4 mb-8">
				<h1 className="font-display text-4xl font-semibold tracking-[-0.03em]">
					Gastos eliminados
				</h1>
				<p className="text-ink-muted mt-2 max-w-prose text-sm leading-6">
					No cuentan en los saldos.
					{expenses.length ? " Abre uno para revisar sus cambios o restaurarlo." : null}
				</p>
			</header>
			{expenses.length ? (
				<DeletedExpenseList deletedBy={deletedBy} expenses={expenses} />
			) : (
				<EmptyState
					action={
						<Link
							className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-5 text-sm font-semibold"
							href="/expenses?pending=all"
						>
							Ver los gastos activos
						</Link>
					}
					description="Si alguien de la casa elimina un gasto, podrás revisarlo y restaurarlo desde aquí."
					icon={Trash2}
					title="No hay gastos eliminados"
				/>
			)}
			{totalPages > 1 ? (
				<nav
					aria-label="Paginación de gastos eliminados"
					className="mt-6 flex items-center justify-between gap-4"
				>
					<span className="text-ink-muted text-sm">
						Página {page} de {totalPages} · {total} gastos
					</span>
					<div className="flex gap-2">
						{page > 1 ? (
							<Link className={pageLinkClass} href={`/expenses/deleted?page=${page - 1}`}>
								Anterior
							</Link>
						) : null}
						{page < totalPages ? (
							<Link className={pageLinkClass} href={`/expenses/deleted?page=${page + 1}`}>
								Siguiente
							</Link>
						) : null}
					</div>
				</nav>
			) : null}
		</main>
	);
}
