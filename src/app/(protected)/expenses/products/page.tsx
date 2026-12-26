import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ChevronRight, Search } from "lucide-react";
import {
	ProductDetail,
	productDescription,
	priceText,
	priceChange,
} from "@/components/expenses/product-history";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { HouseholdMain } from "@/components/layout/household-tab-sync";
import { requireHouseholdPage } from "@/lib/auth/page";
import { getProductHistory } from "@/lib/db/product-history";
import { ProductHistoryQuery, type ProductHistory } from "@/lib/types/product-history";
import { formatCount, formatExpenseDate } from "@/lib/util/format";

export const metadata: Metadata = { title: "Historial de productos" };
const path = "/expenses/products";
const textLink =
	"text-accent-strong inline-flex min-h-11 items-center gap-2 text-sm font-semibold underline-offset-4 hover:underline";

function href(query: ProductHistoryQuery, listPage: number) {
	const params = new URLSearchParams();
	if (query.q) params.set("q", query.q);
	if (query.dateFrom) params.set("dateFrom", query.dateFrom);
	if (query.dateTo) params.set("dateTo", query.dateTo);
	if (query.matchNames) params.set("matchNames", "true");
	if (query.page > 1) params.set("page", String(query.page));
	if (query.source) {
		params.set("expenseId", query.source.expenseId);
		params.set("itemId", query.source.itemId);
		if (listPage > 1) params.set("listPage", String(listPage));
	}
	return params.size ? `${path}?${params}` : path;
}

function SearchForm({ query }: { query: ProductHistoryQuery }) {
	return (
		<form
			action={path}
			className="border-line bg-paper grid gap-3 rounded-2xl border p-3 sm:p-5"
			role="search"
		>
			<div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 md:grid-cols-[minmax(0,1fr)_auto_auto] md:gap-3">
				<Field
					defaultValue={query.q}
					id="q"
					label="Producto, marca o código"
					maxLength={200}
					name="q"
					placeholder="Ej. Leche entera"
					type="search"
				/>
				<div className="grid gap-2 max-md:col-span-2 max-md:row-start-2 min-[350px]:grid-cols-2">
					<Field
						className="px-2"
						defaultValue={query.dateFrom}
						id="dateFrom"
						label="Desde"
						name="dateFrom"
						type="date"
					/>
					<Field
						className="px-2"
						defaultValue={query.dateTo}
						id="dateTo"
						label="Hasta"
						name="dateTo"
						type="date"
					/>
				</div>
				<Button
					className="min-h-12 max-md:col-start-2 max-md:row-start-1 max-md:size-12 max-md:px-0"
					type="submit"
				>
					<Search aria-hidden size={18} /> <span className="max-md:sr-only">Buscar</span>
				</Button>
			</div>
			<label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
				<input
					className="accent-accent mt-1 size-5 shrink-0"
					defaultChecked={query.matchNames}
					name="matchNames"
					type="checkbox"
					value="true"
				/>
				<span>
					<strong>Agrupar también por nombre</strong>
					<span className="text-ink-muted block">
						Productos sin código o comercios sin RUT podrían coincidir por error.
					</span>
				</span>
			</label>
		</form>
	);
}

function Results({ query, report }: { query: ProductHistoryQuery; report: ProductHistory }) {
	const filtered = query.q || query.dateFrom || query.dateTo || query.matchNames;
	return (
		<>
			<div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 sm:mt-5">
				<h2 className="font-display text-2xl font-semibold">
					{formatCount(report.total, "resultado", "resultados")}
				</h2>
				{filtered && (
					<Link className={textLink} href={path}>
						Limpiar filtros
					</Link>
				)}
			</div>
			{!report.results.length ? (
				<div className="text-ink-muted mt-3">
					{filtered || report.page > 1 ? (
						"No encontramos productos aquí. Prueba con menos palabras, revisa las tildes o cambia las fechas."
					) : (
						<>
							<p>Cuando registres un gasto por productos, verás aquí las líneas de la boleta.</p>
							<Link className={textLink} href="/expenses/new">
								Agregar gasto
							</Link>
						</>
					)}
				</div>
			) : (
				<>
					<p className="text-ink-muted mt-1 text-sm">
						Precio unitario en CLP con la oferta del producto y sin el descuento global.
					</p>
					<ul className="border-line-strong divide-line mt-3 divide-y border-y">
						{report.results.map((item) => (
							<li key={JSON.stringify(item.source)}>
								<Link
									className="group hover:bg-paper-strong focus-visible:outline-accent grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 transition sm:grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)_minmax(0,0.55fr)_auto] sm:px-3 sm:py-4"
									href={href({ ...query, source: item.source, page: 1 }, query.page)}
									prefetch={false}
								>
									<div className="min-w-0">
										<strong className="group-hover:text-accent-strong">
											{item.product?.name ?? item.label}
										</strong>
										<p className="text-ink-muted text-sm">{productDescription(item)}</p>
									</div>
									<div className="text-ink-muted text-sm max-sm:col-start-1 max-sm:row-start-3">
										<p>{item.latest.merchantName ?? item.latest.merchantRut ?? "Sin comercio"}</p>
										<p>
											{formatExpenseDate(item.latest.expenseDate)} ·{" "}
											{formatCount(item.purchaseCount, "compra", "compras")}
										</p>
									</div>
									<div className="max-sm:col-start-1 max-sm:row-start-2 max-sm:flex max-sm:flex-wrap max-sm:items-baseline max-sm:gap-x-3 sm:text-right">
										<strong>{priceText(item.latest.price)}</strong>
										{item.change && (
											<p className="text-ink-muted text-sm">{priceChange(item.change)}</p>
										)}
									</div>
									<ChevronRight
										aria-hidden
										className="text-accent-strong max-sm:col-start-2 max-sm:row-span-3 max-sm:row-start-1"
										size={19}
									/>
								</Link>
							</li>
						))}
					</ul>
				</>
			)}
		</>
	);
}

export default async function ProductsPage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { actor } = await requireHouseholdPage();
	const raw = await searchParams;
	const value = (key: string) => (typeof raw[key] === "string" ? raw[key] || undefined : undefined);
	const filters = {
		q: value("q") ?? "",
		dateFrom: value("dateFrom"),
		dateTo: value("dateTo"),
		matchNames: value("matchNames") === "true",
		page: Number(value("page") ?? 1),
	};
	const parsed = ProductHistoryQuery.safeParse({
		...filters,
		source:
			raw.expenseId || raw.itemId
				? { expenseId: value("expenseId"), itemId: value("itemId") }
				: undefined,
	});
	const query: ProductHistoryQuery = parsed.success ? parsed.data : filters;
	const result = parsed.success ? await getProductHistory(actor.householdId, parsed.data) : null;
	const report = result?.ok ? result.val : null;
	const listPage = Number(value("listPage")) || 1;
	const pages = report ? Math.ceil(report.total / report.pageSize) : 0;
	return (
		<HouseholdMain
			accountId={actor.userId}
			householdId={actor.householdId}
			className="mx-auto max-w-6xl min-w-0 px-4 py-2 [overflow-wrap:anywhere] sm:px-7 sm:py-8 [&_:is(a,summary,input,button)]:scroll-mb-28 lg:[&_:is(a,summary,input,button)]:scroll-mb-4"
		>
			<Link
				className="text-ink-muted hover:text-ink mb-1 inline-flex min-h-11 items-center gap-2 text-sm sm:mb-3"
				href={
					query.source
						? href({ ...query, source: undefined, page: listPage }, listPage)
						: "/expenses"
				}
				prefetch={false}
			>
				<ArrowLeft aria-hidden size={16} />{" "}
				{query.source ? "Volver a los resultados" : "Volver a gastos"}
			</Link>
			{!query.source && (
				<>
					<h1 className="font-display mb-3 text-3xl font-semibold tracking-tight sm:mb-5 sm:text-4xl">
						Historial de productos
					</h1>
					<SearchForm key={JSON.stringify(filters)} query={query} />
				</>
			)}
			{!parsed.success ? (
				<p className="text-danger-strong mt-4" role="alert">
					Revisa la búsqueda y las fechas. La fecha final debe ser igual o posterior a la inicial.{" "}
					<Link className={textLink} href={path}>
						Limpiar filtros
					</Link>
				</p>
			) : !report ? (
				<p role="alert">No pudimos cargar las compras. Vuelve a intentarlo en un momento.</p>
			) : (
				<>
					{report.truncated && (
						<p className="text-pending-strong my-3 text-sm" role="status">
							Historial parcial. Solo incluimos las {report.lineCount} líneas más recientes de
							compras completas. Acota las fechas para ver las anteriores.
						</p>
					)}
					{query.source ? (
						report.results.length ? (
							<ProductDetail
								report={report}
								query={query}
								// Other groups mean other pages, both here and in the results.
								toggleNamesHref={href({ ...query, matchNames: !query.matchNames, page: 1 }, 1)}
							/>
						) : (
							<h1 className="font-display text-2xl">Esta línea ya no figura en los resultados.</h1>
						)
					) : (
						<Results query={query} report={report} />
					)}
					{(pages > 1 || query.page > 1) && (
						<nav
							aria-label="Páginas del historial"
							className="mt-4 flex flex-wrap items-center justify-between gap-3"
						>
							{query.page > 1 && (
								<Link
									className={textLink}
									prefetch={false}
									href={href({ ...query, page: query.page > pages ? 1 : query.page - 1 }, listPage)}
								>
									Anterior
								</Link>
							)}
							<span className="text-ink-muted text-sm">
								{query.page > pages ? "Página sin resultados" : `Página ${query.page} de ${pages}`}
							</span>
							{query.page < pages && (
								<Link
									className={textLink}
									prefetch={false}
									href={href({ ...query, page: query.page + 1 }, listPage)}
								>
									Siguiente
								</Link>
							)}
						</nav>
					)}
				</>
			)}
		</HouseholdMain>
	);
}
