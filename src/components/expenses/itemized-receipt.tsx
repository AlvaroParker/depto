"use client";

import { ArrowDown, ArrowUp, ChevronRight, CircleAlert, CircleCheck } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import {
	derivePrices,
	formatDerivedPrices,
	formatPackage,
	formatQuantity,
	referenceUnit,
	summarizeProduct,
	unitLabel,
} from "@/lib/util/product-measure";
import type { ReceiptBreakdown, ReceiptLine, ReceiptPerson } from "@/lib/util/receipt-breakdown";

/** Longer receipts start shortened, so totals and the attachment stay within reach. */
const SHORT_LIST_LENGTH = 12;
const SHORTEN_FROM_LENGTH = 16;

const listFormatter = new Intl.ListFormat("es-CL", { type: "conjunction" });

// Below 300px, such as a phone at 200% zoom, the amount moves under the product.
const rowGrid =
	"grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-3 max-[299px]:grid-cols-[1rem_minmax(0,1fr)]";
const rowAmount =
	"text-right font-semibold whitespace-nowrap max-[299px]:col-start-2 max-[299px]:mt-1 max-[299px]:text-left";
const priceColumns = "md:grid-cols-[1rem_minmax(0,1fr)_7rem_7rem_7rem]";

/** Jumps land on these blocks, which take focus so reading continues from there. */
const jumpTarget =
	"focus-visible:outline-accent scroll-mt-4 focus-visible:outline-2 focus-visible:outline-offset-4";

function isLongList(lines: ReceiptLine[]): boolean {
	return lines.length >= SHORTEN_FROM_LENGTH;
}

interface ItemizedReceiptProps {
	breakdown: ReceiptBreakdown;
	currency: string;
	/** Merchant and document number, when they were recorded. */
	source: string | null;
}

/** "40 productos y 1 cargo", from how many lines there are and how many of them are charges. */
function countItems(count: number, chargeCount: number): string {
	const products = count - chargeCount;
	// The non-breaking space keeps each number with its noun when the line wraps.
	return [
		...(products ? [`${products}\u00a0${products === 1 ? "producto" : "productos"}`] : []),
		...(chargeCount ? [`${chargeCount}\u00a0${chargeCount === 1 ? "cargo" : "cargos"}`] : []),
	].join(" y ");
}

function countCharges(breakdown: ReceiptBreakdown): number {
	return breakdown.lines.filter((line) => line.isCharge).length;
}

function personLabel(person: ReceiptPerson): string {
	return person.isViewer ? `${person.name} (tú)` : person.name;
}

function describeSharing(line: ReceiptLine): string {
	if (line.hasMissingShares) return "División incompleta";
	const people = line.shares.map((share) => share.person);
	if (people.length === 1) return people[0].isViewer ? "Solo tú" : `Solo ${people[0].shortName}`;
	if (people.length <= 3) return listFormatter.format(people.map((person) => person.shortName));
	return `Entre ${people.length} personas`;
}

/** Pesos have no cents, so some shares of an uneven product carry one more than the others. */
function describeRounding(line: ReceiptLine, currency: string): string | null {
	if (line.hasMissingShares || line.finalMinor % line.shares.length === 0) return null;
	const amounts = line.shares.map((share) => share.amountMinor);
	const most = Math.max(...amounts);
	if (
		most - Math.min(...amounts) !== 1 ||
		amounts.reduce((sum, amount) => sum + amount, 0) !== line.finalMinor
	)
		return null;
	const count = amounts.filter((amount) => amount === most).length;
	const extra = formatMoney(1, currency);
	return `${formatMoney(line.finalMinor, currency)} no se divide exacto: ${
		count === 1 ? "una persona lleva" : `${count} personas llevan`
	} ${extra}\u00a0más.`;
}

export function ItemizedReceipt({ breakdown, currency, source }: ItemizedReceiptProps) {
	const id = useId();
	const [view, setView] = useState<"whole" | "mine">("whole");
	const tabsRef = useRef<HTMLDivElement>(null);
	const viewer = breakdown.people.find((person) => person.isViewer);
	const hasOwnView = Boolean(viewer?.itemCount) && breakdown.people.length > 1;
	const tabs = [
		{ label: "Toda la compra", totalMinor: breakdown.totalMinor, value: "whole" },
		{ label: "Tu parte", totalMinor: viewer?.totalMinor ?? 0, value: "mine" },
	] as const;

	function moveBetweenTabs(event: KeyboardEvent) {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const next = {
			ArrowLeft: view === "whole" ? "mine" : "whole",
			ArrowRight: view === "whole" ? "mine" : "whole",
			End: "mine",
			Home: "whole",
		}[event.key] as typeof view | undefined;
		if (!next) return;
		event.preventDefault();
		setView(next);
		tabsRef.current?.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus();
	}

	return (
		<section
			aria-labelledby={`${id}-title`}
			className={cn(
				"border-line bg-paper mt-4 min-w-0 rounded-[1.75rem] border p-5 sm:p-7",
				jumpTarget,
			)}
			id="detalle"
			tabIndex={-1}
		>
			<h2 className="font-display text-2xl font-semibold" id={`${id}-title`}>
				Detalle de la compra
			</h2>
			<p className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]">
				{source ? `${source} · ` : ""}
				{countItems(breakdown.lines.length, countCharges(breakdown))}
			</p>

			{hasOwnView ? (
				<div
					aria-label="Qué parte del detalle ver"
					className="border-line bg-paper-strong/60 mt-5 grid grid-cols-2 gap-1 rounded-2xl border p-1 max-[299px]:grid-cols-1 md:max-w-md"
					onKeyDown={moveBetweenTabs}
					ref={tabsRef}
					role="tablist"
				>
					{tabs.map((tab) => {
						const selected = view === tab.value;
						return (
							<button
								aria-controls={`${id}-${tab.value}`}
								aria-selected={selected}
								className={cn(
									"focus-visible:outline-accent min-h-14 min-w-0 rounded-xl border px-2 py-2 text-center text-sm transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2",
									selected
										? "border-line-strong bg-paper text-ink"
										: "text-ink-muted hover:text-ink hover:bg-paper/60 border-transparent",
								)}
								data-view={tab.value}
								id={`${id}-${tab.value}-tab`}
								key={tab.value}
								onClick={() => setView(tab.value)}
								role="tab"
								tabIndex={selected ? 0 : -1}
								type="button"
							>
								<span className="block font-semibold">{tab.label}</span>
								<span className="block [overflow-wrap:anywhere]">
									{formatMoney(tab.totalMinor, currency)}
								</span>
							</button>
						);
					})}
				</div>
			) : viewer?.itemCount || !breakdown.reconciles ? null : (
				<p className="text-ink-muted mt-3 text-sm">
					Ningún producto de esta compra se dividió contigo.
				</p>
			)}

			<div
				aria-labelledby={hasOwnView ? `${id}-whole-tab` : undefined}
				hidden={hasOwnView && view !== "whole"}
				id={`${id}-whole`}
				role={hasOwnView ? "tabpanel" : undefined}
			>
				<WholePurchase breakdown={breakdown} currency={currency} />
			</div>
			{hasOwnView && viewer ? (
				<div
					aria-labelledby={`${id}-mine-tab`}
					className="focus-visible:outline-accent rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4"
					hidden={view !== "mine"}
					id={`${id}-mine`}
					role="tabpanel"
					tabIndex={0}
				>
					<OwnShare breakdown={breakdown} currency={currency} viewer={viewer} />
				</div>
			) : null}

			<Reconciliation reconciles={breakdown.reconciles}>
				{hasOwnView && view === "mine"
					? "Cuadra exacto: el detalle suma lo mismo que tu parte en la división."
					: `Cuadra exacto: las partes de todos suman ${formatMoney(breakdown.totalMinor, currency)}.`}
			</Reconciliation>
		</section>
	);
}

function WholePurchase({ breakdown, currency }: { breakdown: ReceiptBreakdown; currency: string }) {
	const { lines } = breakdown;
	const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
	const [expanded, setExpanded] = useState(false);
	const allOpen = lines.every((line) => openIds.has(line.id));
	const appliedDiscount = lines.reduce((total, line) => total + line.discountMinor, 0);
	const hasDiscount = breakdown.discountMinor > 0 || appliedDiscount > 0;
	// Use the compact layout for the whole receipt if a price cannot fit its column.
	const columns =
		hasDiscount &&
		lines.every((line) =>
			[line.beforeMinor, line.discountMinor, line.finalMinor].every(
				(amount) => amount < 1_000_000_000,
			),
		);
	const hasCharges = countCharges(breakdown) > 0;
	const isLong = isLongList(lines);
	const canOpenAll = lines.length > 1 && breakdown.people.length > 1;

	function setOpen(lineId: string, open: boolean) {
		setOpenIds((current) => {
			if (current.has(lineId) === open) return current;
			const next = new Set(current);
			if (open) next.add(lineId);
			else next.delete(lineId);
			return next;
		});
	}

	return (
		<>
			<p className="text-ink-muted mt-4 max-w-[70ch] text-xs leading-5">
				{hasDiscount
					? `«Antes» ya incluye las ofertas de cada producto. El descuento global se reparte según ese precio. Al redondear, el descuento de dos productos del mismo precio puede variar en ${formatMoney(1, currency)}.`
					: "Sin descuento global. Los precios guardados ya incluyen las ofertas propias de cada producto."}
				{hasCharges ? " Los cargos se suman por separado y no reciben el descuento global." : ""}
				{appliedDiscount !== breakdown.discountMinor ? (
					<span className="text-danger mt-1 block">
						Los descuentos de los productos suman {formatMoney(appliedDiscount, currency)}. El
						descuento global registrado es {formatMoney(breakdown.discountMinor, currency)}.
					</span>
				) : null}
			</p>

			{canOpenAll || isLong ? (
				<div className="mt-2 flex min-h-11 flex-wrap items-center justify-between gap-x-4">
					{canOpenAll ? (
						<p
							className={cn(
								"text-ink-muted min-w-0 flex-1 basis-32 text-sm",
								isLong && "max-sm:basis-full",
							)}
						>
							{isLong
								? `Abre una línea para ver cada parte, o las ${lines.length} a la vez.`
								: "Abre una línea para ver cada parte."}
						</p>
					) : null}
					{isLong ? (
						<JumpLink href="#total-compra" icon={ArrowDown}>
							Ir al total
						</JumpLink>
					) : null}
					{canOpenAll ? (
						<Button
							className="-mr-3 shrink-0 px-3 max-[299px]:-ml-3"
							onClick={() => {
								if (!allOpen) setExpanded(true);
								setOpenIds(allOpen ? new Set() : new Set(lines.map((line) => line.id)));
							}}
							variant="ghost"
						>
							{/* Both labels share one cell, so switching them never reflows the row. */}
							<span className="grid text-sm font-semibold">
								<span aria-hidden className="invisible col-start-1 row-start-1">
									{allOpen ? "Abrir todos" : "Cerrar todos"}
								</span>
								<span className="col-start-1 row-start-1">
									{allOpen ? "Cerrar todos" : "Abrir todos"}
								</span>
							</span>
						</Button>
					) : null}
				</div>
			) : null}

			{columns ? (
				<div
					aria-hidden
					className={cn(
						rowGrid,
						priceColumns,
						"border-line text-ink-muted mt-2 hidden border-b pb-2 text-right text-xs md:grid",
					)}
				>
					<span className="col-span-2 text-left">Producto</span>
					<span>Antes</span>
					<span>Descuento global</span>
					<span>Final</span>
				</div>
			) : null}

			<ShortenedList expanded={expanded} lines={lines} setExpanded={setExpanded}>
				{(line) => (
					<LineDetails
						columns={columns}
						currency={currency}
						hasDiscount={hasDiscount}
						line={line}
						onToggle={(open) => setOpen(line.id, open)}
						open={openIds.has(line.id)}
					/>
				)}
			</ShortenedList>

			<div
				className={cn(
					"border-line-strong mt-4 grid gap-8 border-t pt-5 md:grid-cols-2 md:gap-12",
					jumpTarget,
				)}
				id="total-compra"
				tabIndex={-1}
			>
				<div className="min-w-0 md:order-2">
					<dl className="grid gap-2 text-sm">
						{hasDiscount || hasCharges ? (
							<AmountRow label="Suma de productos">
								{formatMoney(breakdown.beforeMinor, currency)}
							</AmountRow>
						) : null}
						{hasDiscount ? (
							<AmountRow label="Descuento global">
								−{formatMoney(breakdown.discountMinor, currency)}
							</AmountRow>
						) : null}
						{hasCharges ? (
							<AmountRow label="Cargos">{formatMoney(breakdown.chargesMinor, currency)}</AmountRow>
						) : null}
						<AmountRow label="Total" strong>
							{formatMoney(breakdown.totalMinor, currency)}
						</AmountRow>
					</dl>
				</div>
				<div className="min-w-0">
					<h3 className="text-sm font-semibold">Por persona</h3>
					<dl className="mt-2 grid gap-2 text-sm">
						{breakdown.people.map((person) => (
							<AmountRow
								key={person.id}
								label={personLabel(person)}
								note={
									person.itemCount
										? countItems(person.itemCount, person.chargeCount)
										: "Sin productos"
								}
							>
								{formatMoney(person.totalMinor, currency)}
							</AmountRow>
						))}
					</dl>
				</div>
			</div>
		</>
	);
}

function LineDetails({
	columns,
	currency,
	hasDiscount,
	line,
	onToggle,
	open,
}: {
	columns: boolean;
	currency: string;
	hasDiscount: boolean;
	line: ReceiptLine;
	onToggle: (open: boolean) => void;
	open: boolean;
}) {
	const before = formatMoney(line.beforeMinor, currency);
	const discount = `${line.discountMinor ? "−" : ""}${formatMoney(line.discountMinor, currency)}`;
	return (
		<ProductDisclosure
			className={columns ? priceColumns : undefined}
			currency={currency}
			line={line}
			note={describeSharing(line)}
			onToggle={onToggle}
			open={open}
			prices={
				<>
					{columns ? (
						<>
							<span className="text-ink-muted hidden text-right whitespace-nowrap md:block">
								<span className="sr-only">Antes </span>
								{before}
							</span>
							<span className="text-ink-muted hidden text-right whitespace-nowrap md:block">
								<span className="sr-only">Descuento global </span>
								{discount}
							</span>
						</>
					) : null}
					<span className={cn(rowAmount, columns && "md:col-start-5")}>
						{hasDiscount ? <span className="sr-only">Final </span> : null}
						{formatMoney(line.finalMinor, currency)}
						{hasDiscount ? (
							<span
								className={cn(
									"text-ink-muted mt-0.5 block text-xs font-normal",
									columns && "md:hidden",
								)}
							>
								antes {before}
							</span>
						) : null}
					</span>
				</>
			}
		>
			{hasDiscount ? (
				<dl className={cn("border-line mb-3 grid gap-2 border-b pb-3", columns && "md:hidden")}>
					<AmountRow label="Antes">{before}</AmountRow>
					<AmountRow label="Descuento global">{discount}</AmountRow>
					<AmountRow label="Final">{formatMoney(line.finalMinor, currency)}</AmountRow>
				</dl>
			) : null}
			<PersonAmounts currency={currency} line={line} />
		</ProductDisclosure>
	);
}

/** A product that opens in place. Without `open`, the browser keeps its state. */
function ProductDisclosure({
	children,
	className,
	currency,
	line,
	note,
	onToggle,
	open,
	prices,
}: {
	children: ReactNode;
	className?: string;
	currency: string;
	line: ReceiptLine;
	note: string;
	onToggle?: (open: boolean) => void;
	open?: boolean;
	prices: ReactNode;
}) {
	const pressedRef = useRef(false);
	return (
		<details
			className="group scroll-my-3"
			onToggle={(event) => {
				const details = event.currentTarget;
				onToggle?.(details.open);
				// Reveal only what the person opened here. "Abrir todos" must leave the page still.
				if (details.open && pressedRef.current) details.scrollIntoView({ block: "nearest" });
				pressedRef.current = false;
			}}
			open={open}
		>
			<summary
				className={cn(
					rowGrid,
					"hover:bg-ink/4 focus-visible:outline-accent -mx-2 min-h-14 cursor-pointer scroll-my-3 list-none items-start rounded-xl px-2 py-3 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden",
					className,
				)}
				onClick={() => {
					pressedRef.current = true;
				}}
			>
				<ChevronRight
					aria-hidden
					className="text-ink-faint mt-0.5 transition-transform duration-200 group-open:rotate-90"
					size={16}
				/>
				<ProductName currency={currency} line={line} note={note} />
				{prices}
			</summary>
			<div className="pt-1 pb-4 pl-7 text-sm md:ml-auto md:w-[calc(50%-1.5rem)] md:pl-0">
				{children}
				{line.product ? <ProductFacts currency={currency} line={line} /> : null}
			</div>
		</details>
	);
}

function ProductName({
	currency,
	line,
	note,
}: {
	currency: string;
	line: ReceiptLine;
	note: string;
}) {
	return (
		<span className="min-w-0">
			<span className="block font-semibold [overflow-wrap:anywhere]">
				{line.isCharge ? "Cargo · " : ""}
				{line.label}
			</span>
			{line.offer ? (
				<span className="text-ink-muted mt-0.5 block text-xs [overflow-wrap:anywhere]">
					Precio {formatMoney(line.offer.originalMinor, currency)}, oferta −
					{formatMoney(line.offer.discountMinor, currency)}
				</span>
			) : null}
			{summarizeProduct(line.product) ? (
				<span className="text-ink-muted mt-0.5 block text-xs [overflow-wrap:anywhere]">
					{summarizeProduct(line.product)}
				</span>
			) : null}
			<span className="text-ink-muted mt-0.5 block text-xs [overflow-wrap:anywhere]">{note}</span>
		</span>
	);
}

/** What each person pays of a product, with full names. */
function PersonAmounts({ currency, line }: { currency: string; line: ReceiptLine }) {
	const rounding = describeRounding(line, currency);
	return (
		<>
			<dl className="grid gap-2">
				{line.shares.map(({ amountMinor, person }) => (
					<AmountRow key={person.id} label={personLabel(person)}>
						{formatMoney(amountMinor, currency)}
					</AmountRow>
				))}
			</dl>
			{line.hasMissingShares ? (
				<p className="text-ink-muted mt-2 text-xs leading-5">
					Faltan asignaciones. Consulta División y reembolsos para confirmar los montos.
				</p>
			) : null}
			{rounding ? <p className="text-ink-muted mt-2 text-xs leading-5">{rounding}</p> : null}
		</>
	);
}

/** What the receipt printed goes apart from what is worked out here, so neither passes for the other. */
function ProductFacts({ currency, line }: { currency: string; line: ReceiptLine }) {
	const product = line.product!;
	const derived = formatDerivedPrices(derivePrices(product, line.beforeMinor));
	const facts: Array<[label: string, value: string | null | undefined]> = [
		["Cantidad", formatQuantity(product)],
		["Contenido", formatPackage(product)],
		[
			`Precio impreso por ${unitLabel(referenceUnit(product.quantityUnit ?? "un"))}`,
			product.unitPriceMinor === undefined ? null : formatMoney(product.unitPriceMinor, currency),
		],
		["Sale a", derived],
		["Nombre común", product.name],
		["Marca", product.brand],
		["Código de barras", product.gtin],
		["Código de la tienda", product.merchantCode],
	];
	return (
		<div className="border-line mt-3 border-t pt-3">
			<h3 className="text-sm font-semibold">Detalles del producto</h3>
			<dl className="mt-2 grid gap-2">
				{facts.map(([label, value]) =>
					value ? (
						<div className="flex items-baseline justify-between gap-4" key={label}>
							<dt className="text-ink-muted shrink-0">{label}</dt>
							<dd className="min-w-0 text-right [overflow-wrap:anywhere]">{value}</dd>
						</div>
					) : null,
				)}
			</dl>
			{derived ? (
				<p className="text-ink-muted mt-2 text-xs leading-5">
					«Sale a» lo calculamos con el precio de la línea, con su oferta y sin el descuento global.
				</p>
			) : null}
		</div>
	);
}

function OwnShare({
	breakdown,
	currency,
	viewer,
}: {
	breakdown: ReceiptBreakdown;
	currency: string;
	viewer: ReceiptPerson;
}) {
	const lines = breakdown.lines.filter((line) =>
		line.shares.some((share) => share.person.isViewer),
	);
	const [expanded, setExpanded] = useState(false);
	const otherCount = breakdown.lines.length - lines.length;
	const hasShared = lines.some((line) => line.shares.length > 1);
	return (
		<>
			{breakdown.discountMinor > 0 ? (
				<p className="text-ink-muted mt-4 max-w-[70ch] text-xs leading-5">
					Tus montos ya consideran las ofertas de cada producto y el descuento global de la compra.
				</p>
			) : null}
			<div className="mt-2 flex min-h-11 flex-wrap items-center justify-between gap-x-4">
				<p className="text-ink-muted min-w-0 flex-1 basis-32 text-sm">
					{countCharges(breakdown) > 0
						? `Tu parte incluye ${countItems(lines.length, viewer.chargeCount)}.`
						: otherCount === 0
							? "Participas en todos los productos."
							: `Participas en ${lines.length} de ${breakdown.lines.length} productos.`}
					{hasShared ? " Abre uno compartido para ver cada parte." : ""}
				</p>
				{isLongList(lines) ? (
					<JumpLink href="#total-tu-parte" icon={ArrowDown}>
						Ir al total
					</JumpLink>
				) : null}
			</div>
			<ShortenedList expanded={expanded} lines={lines} setExpanded={setExpanded}>
				{(line) => {
					const own = (
						<span className={rowAmount}>
							{formatMoney(
								line.shares.find((share) => share.person.isViewer)?.amountMinor ?? 0,
								currency,
							)}
						</span>
					);
					// Nothing to open when the product is only yours and has no details. Its name still lines up.
					const onlyYours = line.shares.length === 1 && !line.hasMissingShares;
					return onlyYours && !line.product ? (
						<div className={cn(rowGrid, "min-h-14 items-start py-3 text-sm")}>
							<span aria-hidden />
							<ProductName currency={currency} line={line} note="Solo tú" />
							{own}
						</div>
					) : (
						<ProductDisclosure
							currency={currency}
							line={line}
							note={
								line.hasMissingShares
									? "División incompleta"
									: onlyYours
										? "Solo tú"
										: `${formatMoney(line.finalMinor, currency)} entre ${line.shares.length} personas`
							}
							prices={own}
						>
							<PersonAmounts currency={currency} line={line} />
						</ProductDisclosure>
					);
				}}
			</ShortenedList>
			<dl
				className={cn("border-line-strong mt-4 border-t pt-5 text-sm", jumpTarget)}
				id="total-tu-parte"
				tabIndex={-1}
			>
				<AmountRow label="Tu parte" strong>
					{formatMoney(viewer.totalMinor, currency)}
				</AmountRow>
			</dl>
		</>
	);
}

function ShortenedList({
	children,
	expanded,
	lines,
	setExpanded,
}: {
	children: (line: ReceiptLine) => ReactNode;
	expanded: boolean;
	lines: ReceiptLine[];
	setExpanded: (expanded: boolean) => void;
}) {
	const listRef = useRef<HTMLUListElement>(null);
	const canShorten = isLongList(lines);
	const visible = canShorten && !expanded ? lines.slice(0, SHORT_LIST_LENGTH) : lines;

	function toggle(button: HTMLElement) {
		const previousTop = button.getBoundingClientRect().top;
		flushSync(() => setExpanded(!expanded));

		let target = button;
		if (expanded) {
			// The button moved up with the end of the list, so follow it.
			window.scrollBy({
				behavior: "instant",
				top: button.getBoundingClientRect().top - previousTop,
			});
		} else {
			// The first revealed product takes the place of the button. Continue reading there.
			const item = listRef.current?.children[SHORT_LIST_LENGTH] as HTMLElement;
			target = item.querySelector("summary") ?? item;
		}
		target.focus({ preventScroll: true });
		// Scrolling here also cancels the browser's scroll anchoring. It would otherwise hold
		// whatever follows the list in place and push the new products thousands of pixels away.
		target.scrollIntoView({ behavior: "instant", block: "nearest" });
	}

	return (
		<>
			<ul className="divide-line divide-y" ref={listRef}>
				{visible.map((line, index) => (
					<li
						className="focus-visible:outline-accent scroll-my-3 focus-visible:outline-2 focus-visible:outline-offset-2"
						key={line.id}
						tabIndex={expanded && index === SHORT_LIST_LENGTH ? -1 : undefined}
					>
						{children(line)}
					</li>
				))}
			</ul>
			{canShorten ? (
				<div className="mt-3 flex flex-col items-center gap-1">
					<Button
						aria-expanded={expanded}
						className="w-full scroll-my-3"
						onClick={(event) => toggle(event.currentTarget)}
						variant="secondary"
					>
						{expanded
							? lines.some((line) => line.isCharge)
								? "Mostrar menos líneas"
								: "Mostrar menos productos"
							: `Ver ${lines.length - SHORT_LIST_LENGTH} ${lines.some((line) => line.isCharge) ? "líneas" : "productos"} más`}
					</Button>
					<JumpLink href="#detalle" icon={ArrowUp}>
						Volver al inicio del detalle
					</JumpLink>
				</div>
			) : null}
		</>
	);
}

/** Native fragment navigation also moves keyboard focus on repeated visits. */
function JumpLink({
	children,
	href,
	icon: Icon,
}: {
	children: string;
	href: string;
	icon: typeof ArrowDown;
}) {
	return (
		<a
			className="text-ink-muted hover:text-ink focus-visible:outline-accent inline-flex min-h-11 items-center gap-1.5 rounded-lg text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
			href={href}
		>
			<Icon aria-hidden className="shrink-0" size={16} />
			{children}
		</a>
	);
}

/** Below 300px the amount moves under its label, because a broken number misreads. */
function AmountRow({
	children,
	label,
	note,
	strong = false,
}: {
	children: ReactNode;
	label: string;
	note?: string;
	strong?: boolean;
}) {
	return (
		<div className="flex items-baseline justify-between gap-4 max-[299px]:flex-col max-[299px]:gap-0">
			<dt className={cn("min-w-0 [overflow-wrap:anywhere]", strong && "font-semibold")}>
				{label}
				{note ? <span className="text-ink-muted block text-xs">{note}</span> : null}
			</dt>
			<dd
				className={cn(
					"shrink-0 text-right whitespace-nowrap",
					strong && "font-display text-xl font-bold",
				)}
			>
				{children}
			</dd>
		</div>
	);
}

function Reconciliation({ children, reconciles }: { children: string; reconciles: boolean }) {
	const Icon = reconciles ? CircleCheck : CircleAlert;
	return (
		<p
			className={cn(
				"mt-5 flex items-start gap-2 text-sm",
				reconciles ? "text-positive-strong" : "text-danger-strong font-semibold",
			)}
		>
			<Icon aria-hidden className="mt-0.5 shrink-0" size={16} />
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{reconciles ? (
					children
				) : (
					<>
						Este detalle no coincide con los montos registrados del gasto. Para los pagos vale lo
						que dice{" "}
						<a
							className="rounded-sm underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2"
							href="#division"
						>
							División y reembolsos
						</a>
						.
					</>
				)}
			</span>
		</p>
	);
}
