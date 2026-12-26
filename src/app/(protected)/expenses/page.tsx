import type { Metadata } from "next";
import { FilePenLine, Plus, ShoppingBasket, Trash2 } from "lucide-react";
import Link from "next/link";
import { requireHouseholdPage } from "@/lib/auth/page";
import { ExpenseFilters } from "@/components/expenses/expense-filters";
import { ExpenseList } from "@/components/expenses/expense-list";
import { countExpenseDrafts } from "@/lib/db/expense-drafts";
import { listExpenseKinds } from "@/lib/db/expense-kinds";
import { listExpenses } from "@/lib/db/expenses";
import { findActiveParticipants } from "@/lib/db/participants";
import { ExpenseQuerySchema } from "@/lib/types/expense";

export const metadata: Metadata = { title: "Gastos" };

interface ExpensesPageProps {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function pageHref(
	query: {
		kind?: string;
		q?: string;
		payer?: string;
		pending?: boolean | "mine";
		pageSize: number;
	},
	page: number,
) {
	const values = new URLSearchParams();
	if (query.q) values.set("q", query.q);
	if (query.kind) values.set("kind", query.kind);
	if (query.payer) values.set("payer", query.payer);
	values.set("pending", query.pending === undefined ? "all" : String(query.pending));
	values.set("page", String(page));
	values.set("pageSize", String(query.pageSize));
	return `/expenses?${values}`;
}

export default async function ExpensesPage({ searchParams }: ExpensesPageProps) {
	const { actor } = await requireHouseholdPage();
	const raw = await searchParams;
	const flat = Object.fromEntries(
		Object.entries(raw).flatMap(([key, value]) =>
			typeof value === "string" ? [[key, value]] : [],
		),
	);
	const parsed = ExpenseQuerySchema.safeParse(flat);
	const parsedQuery = parsed.success ? parsed.data : ExpenseQuerySchema.parse({});
	const query =
		flat.pending === undefined ? { ...parsedQuery, pending: "mine" as const } : parsedQuery;
	const [result, participants, expenseKinds, draftCount] = await Promise.all([
		listExpenses(query, {
			currentParticipantId: actor.participantId,
			householdId: actor.householdId,
		}),
		findActiveParticipants(actor.householdId),
		listExpenseKinds(actor.householdId),
		countExpenseDrafts(actor),
	]);
	if (result.err || participants.err || expenseKinds.err || draftCount.err)
		throw new Error("Could not load expenses.");
	const totalPages = Math.max(1, Math.ceil(result.val.total / result.val.pageSize));
	return (
		<main className="mx-auto max-w-6xl px-4 py-7 sm:px-7 sm:py-10">
			<header className="mb-4 flex flex-wrap items-end justify-between gap-3 sm:mb-8 sm:gap-4">
				<div>
					<p className="text-accent-strong text-xs font-bold tracking-[0.18em] uppercase">
						Historial compartido
					</p>
					<h1 className="font-display mt-2 inline-block text-4xl font-semibold tracking-[-0.03em] sm:block">
						Gastos
					</h1>
					<p className="text-ink-muted mt-2 ml-3 inline-block text-sm sm:ml-0 sm:block">
						{result.val.total} registro{result.val.total === 1 ? "" : "s"}
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Link
						className="border-line-strong bg-paper hover:border-ink/40 hover:bg-paper-strong inline-flex min-h-11 items-center gap-2 rounded-full border px-3 text-sm font-semibold transition sm:px-4"
						href="/expenses/products"
						prefetch={false}
					>
						<ShoppingBasket aria-hidden className="hidden sm:block" size={17} /> Productos
					</Link>
					<Link
						className="border-line-strong bg-paper hover:border-ink/40 hover:bg-paper-strong inline-flex min-h-11 items-center gap-2 rounded-full border px-3 text-sm font-semibold transition sm:px-4"
						href="/expenses/drafts"
					>
						<FilePenLine aria-hidden className="hidden sm:block" size={17} /> Borradores
						{draftCount.val > 0 ? (
							<span className="bg-accent/10 text-accent-strong -mr-1 grid min-w-6 place-items-center rounded-full px-1.5 py-0.5 text-xs tabular-nums">
								{draftCount.val}
							</span>
						) : null}
					</Link>
					<Link
						aria-label="Gastos eliminados"
						className="text-ink-muted hover:text-ink inline-flex min-h-11 items-center gap-2 rounded-full px-2 text-sm font-semibold sm:px-3"
						href="/expenses/deleted"
					>
						<Trash2 aria-hidden className="hidden sm:block" size={16} /> Eliminados
					</Link>
					<Link
						className="bg-accent text-accent-foreground hidden min-h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold sm:flex"
						href="/expenses/new"
					>
						<Plus aria-hidden size={18} /> Agregar gasto
					</Link>
				</div>
			</header>
			<ExpenseFilters
				canFilterMyPending
				expenseKinds={expenseKinds.val}
				key={[query.q, query.kind, query.payer, query.pending, query.pageSize].join("|")}
				participants={participants.val}
				query={query}
			/>
			<ExpenseList
				expenses={result.val.expenses}
				personalParticipantId={query.pending === "mine" ? actor.participantId : null}
			/>
			{totalPages > 1 ? (
				<nav aria-label="Paginación de gastos" className="mt-6 flex items-center justify-between">
					<span className="text-ink-muted text-sm">
						Página {result.val.page} de {totalPages}
					</span>
					<div className="flex gap-2">
						{result.val.page > 1 ? (
							<Link
								className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold"
								href={pageHref(query, result.val.page - 1)}
							>
								Anterior
							</Link>
						) : null}
						{result.val.page < totalPages ? (
							<Link
								className="border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold"
								href={pageHref(query, result.val.page + 1)}
							>
								Siguiente
							</Link>
						) : null}
					</div>
				</nav>
			) : null}
		</main>
	);
}
