import type { Metadata } from "next";
import { ArrowLeftRight, Plus } from "lucide-react";
import Link from "next/link";
import { TransferList } from "@/components/transfers/transfer-list";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { listTransfers } from "@/lib/db/transfer-history";
import { type TransferListQuery, TransferListQuerySchema } from "@/lib/types/transfer";
import { cn } from "@/lib/util/cn";

export const metadata: Metadata = { title: "Transferencias" };

const FILTERS: { empty: string; label: string; value: TransferListQuery["filter"] }[] = [
	{
		empty: "Aquí verás el dinero que transfieras o recibas por gastos del hogar.",
		label: "Todas",
		value: "all",
	},
	{
		empty: "Cuando registres dinero que transferiste, aparecerá aquí.",
		label: "Hechas por mí",
		value: "sent",
	},
	{
		empty: "Cuando alguien registre una transferencia hacia ti, aparecerá aquí.",
		label: "Recibidas",
		value: "received",
	},
	{
		empty: "Todo lo que transferiste está pagando algún gasto.",
		label: "Por resolver",
		value: "open",
	},
];

function listHref(filter: TransferListQuery["filter"], page = 1): string {
	const params = new URLSearchParams();
	if (filter !== "all") params.set("filter", filter);
	if (page > 1) params.set("page", String(page));
	return params.size ? `/transfers?${params}` : "/transfers";
}

const PAGE_LINK =
	"border-line-strong bg-paper inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold";

export default async function TransfersPage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { actor } = await requireHouseholdPage();
	const query = TransferListQuerySchema.parse(await searchParams);
	const [result, open] = await Promise.all([
		listTransfers(actor, query),
		listTransfers(actor, { filter: "open", page: 1 }),
	]);
	if (result.err || open.err) throw new Error("Could not load transfers.");
	const { page, pageSize, total, transfers } = result.val;
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	return (
		<main className="mx-auto max-w-4xl min-w-0 px-4 py-7 sm:px-7 sm:py-10">
			<header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
				<div className="min-w-0">
					<h1 className="font-display text-4xl font-semibold tracking-[-0.03em]">Transferencias</h1>
					<p className="text-ink-muted mt-2 max-w-lg text-sm leading-6">
						El dinero que se movió entre tú y los demás por gastos del hogar.
					</p>
				</div>
				<Link
					className="bg-accent text-accent-foreground hover:bg-accent-strong inline-flex min-h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold transition"
					href="/transfers/new"
				>
					<Plus aria-hidden size={18} /> Registrar transferencia
				</Link>
			</header>
			<nav aria-label="Filtrar transferencias" className="mb-5">
				<ul className="flex flex-wrap gap-2">
					{FILTERS.map(({ label, value }) => (
						<li key={value}>
							<Link
								aria-current={query.filter === value ? "page" : undefined}
								className={cn(
									"border-line-strong text-ink-muted hover:text-ink focus-visible:outline-ink inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2",
									query.filter === value && "border-ink bg-ink text-paper hover:text-paper",
								)}
								href={listHref(value)}
							>
								{label}
								{value === "open" && open.val.total ? ` (${open.val.total})` : ""}
							</Link>
						</li>
					))}
				</ul>
			</nav>
			{transfers.length ? (
				<TransferList transfers={transfers} />
			) : total ? (
				<EmptyState
					action={
						<Link className={PAGE_LINK} href={listHref(query.filter)}>
							Ir a la primera página
						</Link>
					}
					description="Esta página ya no tiene transferencias."
					icon={ArrowLeftRight}
					title="No hay más transferencias"
				/>
			) : (
				<EmptyState
					description={FILTERS.find(({ value }) => value === query.filter)!.empty}
					icon={ArrowLeftRight}
					title={query.filter === "open" ? "No hay nada por resolver" : "Sin transferencias"}
				/>
			)}
			{transfers.length && totalPages > 1 ? (
				<nav
					aria-label="Paginación de transferencias"
					className="mt-6 flex flex-wrap items-center justify-between gap-3"
				>
					<span className="text-ink-muted text-sm">
						Página {page} de {totalPages}
					</span>
					<div className="flex gap-2">
						{page > 1 ? (
							<Link className={PAGE_LINK} href={listHref(query.filter, page - 1)}>
								Anterior
							</Link>
						) : null}
						{page < totalPages ? (
							<Link className={PAGE_LINK} href={listHref(query.filter, page + 1)}>
								Siguiente
							</Link>
						) : null}
					</div>
				</nav>
			) : null}
		</main>
	);
}
