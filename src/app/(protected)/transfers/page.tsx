import type { Metadata } from "next";
import { ArrowLeft, ArrowLeftRight, Plus } from "lucide-react";
import Link from "next/link";
import { TransferList } from "@/components/transfers/transfer-list";
import { EmptyState } from "@/components/ui/empty-state";
import { requireHouseholdPage } from "@/lib/auth/page";
import { listTransfers } from "@/lib/db/transfer-history";
import { type TransferListQuery, TransferListQuerySchema } from "@/lib/types/transfer";
import { cn } from "@/lib/util/cn";

export const metadata: Metadata = { title: "Pagos" };

const FILTERS: { empty: string; label: string; value: TransferListQuery["filter"] }[] = [
	{
		empty: "Aquí verás el dinero que transfieras o recibas por gastos de la casa.",
		label: "Todos",
		value: "all",
	},
	{
		empty: "Cuando registres dinero que transferiste, aparecerá aquí.",
		label: "Enviados",
		value: "sent",
	},
	{
		empty: "Cuando alguien registre una transferencia hacia ti, aparecerá aquí.",
		label: "Recibidos",
		value: "received",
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
	const result = await listTransfers(actor, query);
	if (result.err) throw new Error("Could not load payments.");
	const { page, pageSize, total, transfers } = result.val;
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	return (
		<main className="mx-auto max-w-4xl min-w-0 px-4 pt-3 pb-7 sm:px-7 sm:pt-6 sm:pb-10">
			<Link
				className="text-ink-muted hover:text-ink mb-2 inline-flex min-h-11 items-center gap-2 text-sm"
				href="/"
			>
				<ArrowLeft aria-hidden size={16} /> Resumen
			</Link>
			<header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
				<div className="min-w-0">
					<h1 className="font-display text-4xl font-semibold tracking-[-0.03em]">Pagos</h1>
					<p className="text-ink-muted mt-2 max-w-lg text-sm leading-6">
						El dinero que se movió entre tú y los demás por gastos de la casa.
					</p>
				</div>
				<Link
					className="bg-accent text-accent-foreground hover:bg-accent-strong inline-flex min-h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold transition"
					href="/transfers/new"
				>
					<Plus aria-hidden size={18} /> Registrar pago
				</Link>
			</header>
			<nav aria-label="Filtrar pagos" className="mb-5">
				<ul className="flex flex-wrap gap-2">
					{FILTERS.map(({ label, value }) => (
						<li key={value}>
							<Link
								aria-current={query.filter === value ? "page" : undefined}
								className={cn(
									"border-line-strong text-ink-muted hover:text-ink focus-visible:outline-ink inline-flex min-h-11 items-center rounded-full border px-3 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2 sm:px-4",
									query.filter === value && "border-ink bg-ink text-paper hover:text-paper",
								)}
								href={listHref(value)}
							>
								{label}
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
					description="Esta página ya no tiene pagos."
					icon={ArrowLeftRight}
					title="No hay más pagos"
				/>
			) : (
				<EmptyState
					description={FILTERS.find(({ value }) => value === query.filter)!.empty}
					icon={ArrowLeftRight}
					title="Sin pagos"
				/>
			)}
			{transfers.length && totalPages > 1 ? (
				<nav
					aria-label="Paginación de pagos"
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
