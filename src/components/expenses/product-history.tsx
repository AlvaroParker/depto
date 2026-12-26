import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import type {
	ProductHistory,
	ProductHistoryQuery,
	ProductSummary,
} from "@/lib/types/product-history";
import { formatCount, formatExpenseDate, formatMoney } from "@/lib/util/format";
import {
	formatPackage,
	formatQuantity,
	referenceUnit,
	unitLabel,
} from "@/lib/util/product-measure";

export function priceText(price: ProductSummary["latest"]["price"]) {
	if (!price) return "Sin precio unitario";
	return `${price.approximate ? "≈ " : ""}${formatMoney(price.minor)} por ${price.unit === "un" ? "unidad" : unitLabel(price.unit)}`;
}

export function priceChange(change: NonNullable<ProductSummary["change"]>) {
	if (change.direction === "same") return "Sin cambio";
	const magnitude = change.percentMagnitude
		? change.percentMagnitude.toLocaleString("es-CL")
		: "menos de 0,1";
	return `${change.direction === "up" ? "Subió" : "Bajó"} ${magnitude} %`;
}

export function productDescription({ product, match }: ProductSummary) {
	if (!product) return "Solo etiqueta de la boleta";
	const identifier = {
		gtin: `Código de barras ${product.gtin}`,
		merchant_code: `Código de tienda ${product.merchantCode}`,
		suggested_name: "Sugerencia por nombre",
		suggested_code: `Código ${product.merchantCode} · Comercio sugerido`,
		individual: "Línea sin agrupar",
	}[match];
	return [product.brand, formatPackage(product), identifier].filter(Boolean).join(" · ");
}

function MerchantPrices({
	report,
	toggleNamesHref,
}: {
	report: ProductHistory;
	toggleNamesHref: string;
}) {
	const { lines, matchNames, total, unassignedPurchases } = report;
	// Names only help purchases without a RUT, which can also be on another page of lines.
	const namesHelp =
		unassignedPurchases > 0 &&
		(total > lines.length || lines.some((line) => !line.merchantRut && line.merchantName));
	return (
		<section aria-labelledby="shops">
			<h2 className="font-display text-2xl font-semibold" id="shops">
				Último precio por comercio
			</h2>
			{/* Above the prices, so the control stays in place when they change. */}
			{(matchNames || namesHelp) && (
				<div className="mt-1 text-sm">
					<p className="text-ink-muted" id="names-warning">
						Al comparar por nombre, productos sin código o comercios sin RUT podrían coincidir por
						error.
					</p>
					<Link
						aria-describedby="names-warning"
						className="text-accent-strong inline-flex min-h-11 items-center font-semibold underline-offset-4 hover:underline"
						href={toggleNamesHref}
						prefetch={false}
						scroll={false}
					>
						{matchNames ? "Dejar de comparar por nombre" : "Comparar también por nombre"}
					</Link>
				</div>
			)}
			{report.merchants.length > 0 && (
				<>
					<p className="text-ink-muted mt-1 text-sm">
						Las fechas pueden variar. Un RUT puede incluir varias sucursales.
					</p>
					<ul className="divide-line border-line-strong mt-3 divide-y border-y">
						{report.merchants.map(({ latest, purchaseCount, match }) => (
							<li
								className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3"
								key={latest.expenseId}
							>
								<div>
									<strong>{latest.merchantName ?? latest.merchantRut}</strong>
									<p className="text-ink-muted text-sm">
										{match === "suggested_name"
											? "Sugerencia por nombre"
											: latest.merchantName && latest.merchantRut}
									</p>
									<p className="text-ink-muted text-sm">
										{formatExpenseDate(latest.expenseDate)} ·{" "}
										{formatCount(purchaseCount, "compra", "compras")}
									</p>
								</div>
								<strong>{priceText(latest.price)}</strong>
							</li>
						))}
					</ul>
				</>
			)}
			{report.merchantCount > report.merchants.length && (
				<p className="text-ink-muted mt-2 text-sm">
					Se muestran los 10 comercios más recientes de {report.merchantCount}.
				</p>
			)}
			{report.unassignedPurchases > 0 && (
				<p className="text-ink-muted mt-2 text-sm">
					{formatCount(report.unassignedPurchases, "compra fuera", "compras fuera")} de la
					comparación por falta de precio o de datos del comercio.
				</p>
			)}
		</section>
	);
}

function LineHistory({ lines }: { lines: ProductHistory["lines"] }) {
	return (
		<section aria-labelledby="purchases">
			<h2 className="font-display text-2xl font-semibold" id="purchases">
				Líneas de las boletas
			</h2>
			<ol className="border-line-strong divide-line mt-3 divide-y border-y">
				{lines.map((line) => {
					const p = line.product;
					return (
						<li className="py-4" key={JSON.stringify([line.expenseId, line.id])}>
							<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
								<strong>{formatExpenseDate(line.expenseDate)}</strong>
								<strong>{priceText(line.price)}</strong>
							</div>
							<p className="mt-1">{line.merchantName ?? line.merchantRut ?? "Sin comercio"}</p>
							<p className="text-ink-muted mt-2 text-sm">
								{line.label} · {(p && formatQuantity(p)) || "Cantidad desconocida"}
								{p && formatPackage(p) ? ` de ${formatPackage(p)}` : ""}
							</p>
							{p?.unitPriceMinor != null && p.quantityUnit && (
								<p className="text-ink-muted text-sm">
									Precio impreso por{" "}
									{p.quantityUnit === "un" ? "unidad" : unitLabel(referenceUnit(p.quantityUnit))} ·{" "}
									{formatMoney(p.unitPriceMinor)}
								</p>
							)}
							<p className="mt-2 text-sm">
								{line.originalAmountMinor != null && (
									<>
										Original {formatMoney(line.originalAmountMinor)} − oferta{" "}
										{formatMoney(line.lineDiscountMinor ?? 0)} ·{" "}
									</>
								)}
								<strong>Neto {formatMoney(line.netAmountMinor)}</strong>
								{line.discountMinor > 0 && (
									<>
										{" "}
										− descuento global {formatMoney(line.discountMinor)} · Total final{" "}
										{formatMoney(line.finalAmountMinor)}
									</>
								)}
							</p>
							<Link
								className="text-accent-strong mt-1 inline-flex min-h-11 max-w-full items-center gap-2 text-sm font-semibold hover:underline"
								href={`/expenses/${line.expenseId}`}
								prefetch={false}
							>
								Ver gasto «{line.expenseName}»{" "}
								<ArrowUpRight aria-hidden className="shrink-0" size={16} />
							</Link>
						</li>
					);
				})}
			</ol>
		</section>
	);
}

export function ProductDetail({
	report,
	query,
	toggleNamesHref,
}: {
	report: ProductHistory;
	query: ProductHistoryQuery;
	/** The same product and filters, with the opposite choice about names. */
	toggleNamesHref: string;
}) {
	const [item] = report.results;
	const { latest, previousDayPurchase: previous, change } = item;
	const filters = [
		query.q && `«${query.q}»`,
		query.dateFrom && `desde el ${formatExpenseDate(query.dateFrom)}`,
		query.dateTo && `hasta el ${formatExpenseDate(query.dateTo)}`,
	]
		.filter(Boolean)
		.join(" ");
	return (
		<>
			<header>
				<h1 className="font-display text-4xl font-semibold tracking-tight">
					{item.product?.name ?? item.label}
				</h1>
				<p className="text-ink-muted mt-1">{productDescription(item)}</p>
				{filters && (
					<p className="text-ink-muted mt-1 text-sm">Solo coincidencias de la búsqueda {filters}</p>
				)}
			</header>
			<div className="border-line-strong my-5 grid items-center gap-3 border-y py-5 sm:grid-cols-2 sm:gap-5">
				<div>
					<p className="text-ink-muted text-sm">
						Última compra · {formatExpenseDate(latest.expenseDate)}
					</p>
					<p className="mt-1 text-2xl font-semibold">{priceText(latest.price)}</p>
					<p>{latest.merchantName ?? latest.merchantRut ?? "Sin comercio"}</p>
				</div>
				<div>
					{change && previous ? (
						<>
							<strong className={change.direction === "down" ? "text-positive-strong" : "text-ink"}>
								{priceChange(change)}
							</strong>
							<p className="text-ink-muted text-sm">
								El {formatExpenseDate(previous.expenseDate)} costó {priceText(previous.price)}
								{previous.merchantName && ` en ${previous.merchantName}`}.
							</p>
						</>
					) : (
						<p>
							{!latest.price
								? !item.product?.quantityMilli
									? "Falta la cantidad para calcular el precio."
									: "No hay un precio calculable para esta compra."
								: !previous
									? "Se necesitan compras en días distintos para comparar."
									: "Falta un precio comparable en la compra anterior."}
						</p>
					)}
					<p className="mt-2 text-sm">
						{formatCount(item.purchaseCount, "compra", "compras")} en{" "}
						{formatCount(item.purchaseDays, "día", "días")}
						{item.purchaseDays > 1 && ` desde el ${formatExpenseDate(item.firstDate)}`}
					</p>
				</div>
			</div>
			<p className="text-ink-muted max-w-prose text-sm">
				Comparamos el neto en CLP, con la oferta del producto y antes del descuento global.
			</p>
			<details className="mb-5 max-w-prose text-sm">
				<summary className="text-accent-strong cursor-pointer py-3 font-semibold hover:underline">
					Cómo se calculan los precios
				</summary>
				<div className="grid gap-2 pb-3">
					<p>
						Cada gasto cuenta una vez. Sumamos el neto de las líneas que coinciden y lo dividimos
						por su contenido total. Convertimos gramos a kg y mililitros a litros. Sin tamaño de
						envase usamos la unidad comprada.
					</p>
					<p>
						Comparamos la última compra con la de la fecha anterior. Si hay varias en el día, usamos
						la última registrada. El signo ≈ indica pesos redondeados. El cambio usa los valores sin
						redondear.
					</p>
					<p>
						El código de barras identifica el producto entre tiendas. El código interno solo vale en
						el mismo comercio. Separamos marcas, formatos y unidades incompatibles. Una línea
						antigua con solo la etiqueta queda aparte. Sin cantidad o con neto cero no calculamos
						precio. El precio impreso se muestra por separado.
					</p>
				</div>
			</details>
			<div className="grid items-start gap-8 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] xl:gap-12">
				<MerchantPrices report={report} toggleNamesHref={toggleNamesHref} />
				<LineHistory lines={report.lines} />
			</div>
		</>
	);
}
