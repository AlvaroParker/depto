"use client";

import { ChevronRight, CircleAlert, CircleCheck } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import type { ReceiptBreakdown, ReceiptLine, ReceiptPerson } from "@/lib/util/receipt-breakdown";

/** Longer receipts start shortened, so totals and the attachment stay within reach. */
const SHORT_LIST_LENGTH = 12;
const SHORTEN_FROM_LENGTH = 16;

const listFormatter = new Intl.ListFormat("es-CL", { type: "conjunction" });

// Below 300px, such as a phone at 200% zoom, the amount moves under the product.
const lineGrid =
	"grid grid-cols-[1rem_minmax(0,1fr)_minmax(0,auto)] gap-x-3 max-[299px]:grid-cols-[1rem_minmax(0,1fr)] md:grid-cols-[1rem_minmax(0,1fr)_7rem_7rem_7rem]";

interface ItemizedReceiptProps {
	breakdown: ReceiptBreakdown;
	currency: string;
	/** Merchant and document number, when they were recorded. */
	source: string | null;
}

function countProducts(count: number): string {
	// The non-breaking space keeps the number with its noun when the line wraps.
	return `${count}\u00a0${count === 1 ? "producto" : "productos"}`;
}

function personLabel(person: ReceiptPerson): string {
	return person.isViewer ? `${person.name} (tú)` : person.name;
}

function describeSharing(line: ReceiptLine): string {
	const people = line.shares.map((share) => share.person);
	if (people.length === 1) return people[0].isViewer ? "Solo tú" : `Solo ${people[0].name}`;
	if (people.length <= 3) return listFormatter.format(people.map((person) => person.name));
	return `Entre ${people.length} personas`;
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
			className="border-line bg-paper mt-4 min-w-0 rounded-[1.75rem] border p-5 sm:p-7"
		>
			<h2 className="font-display text-2xl font-semibold" id={`${id}-title`}>
				Detalle de la compra
			</h2>
			<p className="text-ink-muted mt-1 text-sm [overflow-wrap:anywhere]">
				{source ? `${source} · ` : ""}
				{countProducts(breakdown.lines.length)}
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
			) : viewer?.itemCount ? null : (
				<p className="text-ink-muted mt-3 text-sm">
					Ningún producto de esta compra se dividió contigo.
				</p>
			)}

			<div
				aria-labelledby={hasOwnView ? `${id}-whole-tab` : undefined}
				hidden={view !== "whole"}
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
					? "Cuadra exacto: tus productos suman lo mismo que tu parte en la división."
					: `Cuadra exacto: las partes de todos suman ${formatMoney(breakdown.totalMinor, currency)}.`}
			</Reconciliation>
		</section>
	);
}

function WholePurchase({ breakdown, currency }: { breakdown: ReceiptBreakdown; currency: string }) {
	const { lines } = breakdown;
	const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
	const allOpen = openIds.size === lines.length;
	const hasDiscount = breakdown.discountMinor > 0;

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
			{lines.length > 1 && breakdown.people.length > 1 ? (
				<div className="mt-4 flex min-h-11 flex-wrap items-center justify-between gap-x-3">
					<p className="text-ink-muted min-w-0 flex-1 basis-32 text-sm">
						Abre un producto para ver cada parte.
					</p>
					<Button
						className="-mr-3 shrink-0 px-3"
						onClick={() => setOpenIds(allOpen ? new Set() : new Set(lines.map((line) => line.id)))}
						variant="ghost"
					>
						{allOpen ? "Cerrar todos" : "Abrir todos"}
					</Button>
				</div>
			) : null}

			{hasDiscount ? (
				<div
					aria-hidden
					className={cn(
						lineGrid,
						"border-line text-ink-muted mt-2 hidden border-b pb-2 text-right text-xs md:grid",
					)}
				>
					<span className="col-span-2 text-left">Producto</span>
					<span>Antes</span>
					<span>Descuento global</span>
					<span>Final</span>
				</div>
			) : null}

			<ShortenedList lines={lines}>
				{(line) => (
					<LineDetails
						currency={currency}
						hasDiscount={hasDiscount}
						line={line}
						onToggle={(open) => setOpen(line.id, open)}
						open={openIds.has(line.id)}
					/>
				)}
			</ShortenedList>

			<div className="border-line-strong mt-4 grid gap-8 border-t pt-5 md:grid-cols-2 md:gap-12">
				<div className="min-w-0 md:order-2">
					<dl className="grid gap-2 text-sm">
						{hasDiscount ? (
							<>
								<AmountRow label="Suma de productos">
									{formatMoney(breakdown.beforeMinor, currency)}
								</AmountRow>
								<AmountRow label="Descuento global">
									−{formatMoney(breakdown.discountMinor, currency)}
								</AmountRow>
							</>
						) : null}
						<div className="flex items-baseline justify-between gap-4">
							<dt className="font-semibold">Total</dt>
							<dd className="font-display min-w-0 text-right text-xl font-bold [overflow-wrap:anywhere]">
								{formatMoney(breakdown.totalMinor, currency)}
							</dd>
						</div>
					</dl>
					<p className="text-ink-muted mt-3 text-xs leading-5">
						{hasDiscount
							? "«Antes» es el precio guardado de cada producto, con sus ofertas propias ya descontadas. El descuento global se reparte según ese precio."
							: "Sin descuento global. Los precios guardados ya incluyen las ofertas propias de cada producto."}
					</p>
				</div>
				<div className="min-w-0">
					<h3 className="text-sm font-semibold">Por persona</h3>
					<dl className="mt-2 grid gap-2 text-sm">
						{breakdown.people.map((person) => (
							<AmountRow
								key={person.id}
								label={personLabel(person)}
								note={[
									person.itemCount ? countProducts(person.itemCount) : "Sin productos",
									...(person.leftHousehold ? ["ya no está en la casa"] : []),
								].join(" · ")}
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
	currency,
	hasDiscount,
	line,
	onToggle,
	open,
}: {
	currency: string;
	hasDiscount: boolean;
	line: ReceiptLine;
	onToggle: (open: boolean) => void;
	open: boolean;
}) {
	const before = formatMoney(line.beforeMinor, currency);
	const discount = `${line.discountMinor ? "−" : ""}${formatMoney(line.discountMinor, currency)}`;
	return (
		<details className="group" onToggle={(event) => onToggle(event.currentTarget.open)} open={open}>
			<summary
				className={cn(
					lineGrid,
					"hover:bg-ink/4 focus-visible:outline-accent -mx-2 min-h-14 cursor-pointer list-none items-start rounded-xl px-2 py-3 text-sm transition-colors focus-visible:outline-2 [&::-webkit-details-marker]:hidden",
				)}
			>
				<ChevronRight
					aria-hidden
					className="text-ink-faint mt-0.5 transition-transform duration-200 group-open:rotate-90"
					size={16}
				/>
				<span className="min-w-0">
					<span className="block font-semibold [overflow-wrap:anywhere]">{line.label}</span>
					<span className="text-ink-muted mt-0.5 block text-xs [overflow-wrap:anywhere]">
						{describeSharing(line)}
					</span>
				</span>
				{hasDiscount ? (
					<>
						<span className="text-ink-muted hidden text-right [overflow-wrap:anywhere] md:block">
							<span className="sr-only">Antes </span>
							{before}
						</span>
						<span className="text-ink-muted hidden text-right [overflow-wrap:anywhere] md:block">
							<span className="sr-only">Descuento global </span>
							{discount}
						</span>
					</>
				) : null}
				<span className="text-right font-semibold [overflow-wrap:anywhere] max-[299px]:col-start-2 max-[299px]:mt-1 max-[299px]:text-left md:col-start-5">
					{hasDiscount ? <span className="sr-only">Final </span> : null}
					{formatMoney(line.finalMinor, currency)}
					{hasDiscount ? (
						<span className="text-ink-muted mt-0.5 block text-xs font-normal md:hidden">
							antes {before}
						</span>
					) : null}
				</span>
			</summary>
			<div className="pt-1 pb-4 pl-7 text-sm md:ml-auto md:w-[calc(50%-1.5rem)] md:pl-0">
				{hasDiscount ? (
					<dl className="border-line mb-3 grid gap-2 border-b pb-3 md:hidden">
						<AmountRow label="Antes">{before}</AmountRow>
						<AmountRow label="Descuento global">{discount}</AmountRow>
						<AmountRow label="Final">{formatMoney(line.finalMinor, currency)}</AmountRow>
					</dl>
				) : null}
				<dl className="grid gap-2">
					{line.shares.map(({ amountMinor, person }) => (
						<AmountRow key={person.id} label={personLabel(person)}>
							{formatMoney(amountMinor, currency)}
						</AmountRow>
					))}
				</dl>
			</div>
		</details>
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
	const otherCount = breakdown.lines.length - lines.length;
	return (
		<>
			<p className="text-ink-muted mt-4 flex min-h-11 items-center text-sm">
				{otherCount === 0
					? "Participas en todos los productos."
					: `Participas en ${lines.length} de ${breakdown.lines.length} productos.`}
			</p>
			<ShortenedList lines={lines}>
				{(line) => (
					<div className="grid min-h-14 grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-start gap-x-4 py-3 text-sm max-[299px]:grid-cols-1">
						<div className="min-w-0">
							<p className="font-semibold [overflow-wrap:anywhere]">{line.label}</p>
							<p className="text-ink-muted mt-0.5 text-xs [overflow-wrap:anywhere]">
								{line.shares.length === 1
									? "Solo tú"
									: `${formatMoney(line.finalMinor, currency)} entre ${line.shares.length} personas`}
							</p>
						</div>
						<p className="text-right font-semibold [overflow-wrap:anywhere] max-[299px]:mt-1 max-[299px]:text-left">
							{formatMoney(
								line.shares.find((share) => share.person.isViewer)?.amountMinor ?? 0,
								currency,
							)}
						</p>
					</div>
				)}
			</ShortenedList>
			<div className="border-line-strong mt-4 flex items-baseline justify-between gap-4 border-t pt-5">
				<p className="text-sm font-semibold">Tu parte</p>
				<p className="font-display min-w-0 text-right text-xl font-bold [overflow-wrap:anywhere]">
					{formatMoney(viewer.totalMinor, currency)}
				</p>
			</div>
			{breakdown.discountMinor > 0 ? (
				<p className="text-ink-muted mt-2 text-xs leading-5">
					Tus montos ya consideran el descuento global de la compra.
				</p>
			) : null}
		</>
	);
}

function ShortenedList({
	children,
	lines,
}: {
	children: (line: ReceiptLine) => ReactNode;
	lines: ReceiptLine[];
}) {
	const [expanded, setExpanded] = useState(false);
	const listRef = useRef<HTMLUListElement>(null);
	const toggledRef = useRef(false);
	const canShorten = lines.length >= SHORTEN_FROM_LENGTH;
	const visible = canShorten && !expanded ? lines.slice(0, SHORT_LIST_LENGTH) : lines;

	useEffect(() => {
		if (!toggledRef.current) return;
		// Continue reading at the first revealed product; on collapse, stay at the end of the list.
		const items = listRef.current?.querySelectorAll<HTMLElement>(":scope > li");
		if (expanded) items?.[SHORT_LIST_LENGTH]?.focus({ preventScroll: true });
		else items?.[SHORT_LIST_LENGTH - 1]?.scrollIntoView({ block: "center" });
	}, [expanded]);

	return (
		<>
			<ul className="divide-line divide-y" ref={listRef}>
				{visible.map((line, index) => (
					<li
						className="focus-visible:outline-accent focus-visible:outline-2"
						key={line.id}
						tabIndex={expanded && index === SHORT_LIST_LENGTH ? -1 : undefined}
					>
						{children(line)}
					</li>
				))}
			</ul>
			{canShorten ? (
				<Button
					aria-expanded={expanded}
					className="mt-3 w-full"
					onClick={() => {
						toggledRef.current = true;
						setExpanded(!expanded);
					}}
					variant="secondary"
				>
					{expanded
						? "Mostrar menos productos"
						: `Ver ${lines.length - SHORT_LIST_LENGTH} productos más`}
				</Button>
			) : null}
		</>
	);
}

function AmountRow({
	children,
	label,
	note,
}: {
	children: ReactNode;
	label: string;
	note?: string;
}) {
	return (
		<div className="flex items-baseline justify-between gap-4">
			<dt className="min-w-0 [overflow-wrap:anywhere]">
				{label}
				{note ? <span className="text-ink-muted block text-xs">{note}</span> : null}
			</dt>
			<dd className="min-w-0 shrink-0 text-right">{children}</dd>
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
				{reconciles
					? children
					: "Este detalle no coincide con los montos registrados del gasto. Para los pagos vale la división de arriba."}
			</span>
		</p>
	);
}
