"use client";

import { ChevronDown, Package, X } from "lucide-react";
import { memo, useRef } from "react";
import { ProductDetails } from "@/components/expenses/product-details";
import { MoneyInput } from "@/components/ui/money-input";
import type { DraftItem } from "@/lib/types/expense-draft";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import { summarizeProduct } from "@/lib/util/product-measure";
import {
	amountFieldId,
	describeProblems,
	isBlankLine,
	isCharge,
	lineProblems,
	linePrice,
	withLineAmounts,
} from "@/lib/util/receipt-lines";

/**
 * Two lines on a phone, three when it is very narrow, zoomed, or the amounts are long, and one from
 * 39rem of available width. The column headings in the editor use the same tracks.
 */
export const LINE_GRID =
	"grid grid-cols-[2.75rem_minmax(0,0.5fr)_minmax(0,1fr)_minmax(0,0.3fr)_2.75rem_2.75rem] items-center gap-x-1 gap-y-1.5 @max-[20rem]:grid-cols-[2.75rem_minmax(0,1fr)_minmax(0,1fr)_2.75rem] @[39rem]:grid-cols-[2.25rem_minmax(0,1fr)_7rem_7rem_7.25rem_2.25rem_2.25rem]";

/** How much of the field an amount takes up, with its sign and separators. */
function written(amount: number | null | undefined, unreadable: string | undefined): number {
	return (unreadable ?? (amount ? formatMoney(amount) : "")).length;
}

/** Beyond `$999.999` two amounts no longer fit beside the people on a phone. */
const COMPACT_LENGTH = 8;

/** Above $999.999.999, use another row for this product without squeezing every name. */
const SINGLE_ROW_LENGTH = 12;

// The base styles make every control inherit its font, so a smaller size needs the `!`.
/** Keeps a focused control clear of the sticky bars above and below the lines. */
const CLEAR_OF_BARS = "scroll-mt-28 scroll-mb-40";

const cell = cn(
	CLEAR_OF_BARS,
	"border-line bg-paper text-ink placeholder:text-ink-muted hover:border-line-strong focus:border-accent focus:ring-accent/15 aria-invalid:border-danger! min-h-11 w-full min-w-0 rounded-lg border px-2 text-base transition-colors outline-none focus:bg-paper focus:ring-3 @[39rem]:min-h-10 @[39rem]:border-transparent @[39rem]:bg-transparent @[39rem]:px-2 @[39rem]:text-sm! @[39rem]:placeholder-shown:border-line",
);

const iconButton = cn(
	CLEAR_OF_BARS,
	"hover:bg-ink/6 hover:text-ink focus-visible:outline-ink grid min-h-11 place-items-center rounded-full transition-colors focus-visible:outline-2 @[39rem]:min-h-9",
);

interface ReceiptLineRowProps {
	detailsOpen: boolean;
	/** It was reported as unfinished. Its message stays in place until the next check. */
	flagged: boolean;
	item: DraftItem;
	number: number;
	/** The person left one of its amounts. */
	onAmountLeft: (id: string) => void;
	onDetails: (id: string, open: boolean) => void;
	onEdit: (id: string, change: (item: DraftItem) => DraftItem) => void;
	onPeople: (id: string, button: HTMLElement) => void;
	onRemove: (id: string) => void;
	onSelect: (id: string, selected: boolean, range: boolean) => void;
	onUnreadable: (field: string, text: string | undefined) => void;
	peopleNames: string;
	peopleSummary: string;
	pickerOpen: boolean;
	selected: boolean;
	/** Describes what Enter does on a chosen line. */
	selectionHintId: string;
	unreadableDiscount?: string;
	unreadablePrice?: string;
	unreadableUnitPrice?: string;
}

/** A long receipt has hundreds of controls, so only the line being changed renders again. */
export const ReceiptLineRow = memo(function ReceiptLineRow({
	detailsOpen,
	flagged,
	item,
	number,
	onAmountLeft,
	onDetails,
	onEdit,
	onPeople,
	onRemove,
	onSelect,
	onUnreadable,
	peopleNames,
	peopleSummary,
	pickerOpen,
	selected,
	selectionHintId,
	unreadableDiscount,
	unreadablePrice,
	unreadableUnitPrice,
}: ReceiptLineRowProps) {
	const id = item.id!;
	const charge = isCharge(item);
	const name = `${charge ? "cargo" : "producto"} ${number}`;
	const priceId = amountFieldId(id, "price");
	const discountId = amountFieldId(id, "discount");
	const unitPriceId = amountFieldId(id, "unitPrice");
	const unreadable = {
		[discountId]: unreadableDiscount,
		[priceId]: unreadablePrice,
		[unitPriceId]: unreadableUnitPrice,
	};
	const problems = lineProblems(item, unreadable);
	const problemId = `problema-${id}`;
	const detailsId = `detalles-${id}`;
	// Closing them would hide an amount that still has to be corrected.
	const mustStayOpen = unreadableUnitPrice !== undefined;
	const showDetails = (detailsOpen || mustStayOpen) && !charge;
	function closeDetails() {
		if (mustStayOpen) document.getElementById(unitPriceId)?.focus();
		else onDetails(id, false);
	}
	const details = charge ? "" : summarizeProduct(item.product);
	const describedBy = flagged ? problemId : undefined;
	const price = linePrice(item);
	const discount = item.lineDiscountMinor ?? null;
	// Calculate each preview from the amounts before typing. Erasing the preview
	// must keep missing answers missing, even when no net was supplied.
	const beforeEdit = useRef<{ field: "price" | "discount"; item: DraftItem } | null>(null);
	function leaveAmount() {
		beforeEdit.current = null;
		onAmountLeft(id);
	}
	function changeAmount(field: "price" | "discount", next: number | null, text?: string) {
		// Focus can move in a background tab without a second blur on the old field.
		if (beforeEdit.current?.field !== field) beforeEdit.current = { field, item };
		const { originalAmountMinor, lineDiscountMinor, netAmountMinor } = beforeEdit.current.item;
		onUnreadable(amountFieldId(id, field), text);
		onEdit(id, (line) => {
			const source = { ...line, originalAmountMinor, lineDiscountMinor, netAmountMinor };
			return field === "price"
				? withLineAmounts(source, next, source.lineDiscountMinor ?? null)
				: withLineAmounts(source, linePrice(source), next);
		});
	}
	const length = Math.max(written(price, unreadablePrice), written(discount, unreadableDiscount));
	const long = length > COMPACT_LENGTH;
	const wide = length > SINGLE_ROW_LENGTH;
	const amountSpace = wide && "@max-[29rem]:col-span-4 @[39rem]:col-span-2";
	return (
		<li
			className={cn(
				"border-line border-t py-1.5 transition-colors first:border-t-0 @[39rem]:py-0.5",
				selected && "bg-accent/8",
			)}
			data-line={id}
		>
			<div
				className={cn(
					LINE_GRID,
					long && "@max-[39rem]:grid-cols-[2.75rem_minmax(0,1fr)_minmax(0,1fr)_2.75rem]",
					wide &&
						"@[39rem]:grid-cols-[2.25rem_minmax(0,1fr)_minmax(0,1fr)_2.25rem_5rem_2.25rem_2.25rem]",
				)}
			>
				<label className="relative grid min-h-11 cursor-pointer place-items-center @[39rem]:min-h-10">
					<input
						aria-describedby={selected ? selectionHintId : undefined}
						aria-label={`Seleccionar ${name}${item.label ? `: ${item.label}` : ""}`}
						checked={selected}
						className={cn(CLEAR_OF_BARS, "peer accent-accent size-4.5 cursor-pointer")}
						data-cell="select"
						disabled={isBlankLine(item, unreadable)}
						onChange={(event) =>
							onSelect(id, event.target.checked, (event.nativeEvent as MouseEvent).shiftKey)
						}
						type="checkbox"
					/>
					{selected ? (
						<span
							aria-hidden
							className="bg-ink text-paper pointer-events-none absolute top-full left-1 z-10 hidden rounded-lg px-2.5 py-1 text-xs whitespace-nowrap peer-focus-visible:block"
						>
							Enter: asignar personas
						</span>
					) : null}
				</label>
				<div
					className={cn(
						"min-w-0 @max-[20rem]:col-span-2 @[39rem]:col-span-1",
						charge ? "col-span-4" : "col-span-3",
						long && "@max-[39rem]:col-span-2",
						wide && (charge ? "@[39rem]:col-span-5" : "@[39rem]:col-span-4"),
					)}
				>
					<input
						aria-describedby={describedBy}
						aria-invalid={flagged && problems.includes("label")}
						aria-label={`Nombre del ${name}`}
						autoComplete="off"
						className={cell}
						data-cell="label"
						enterKeyHint="next"
						maxLength={200}
						onChange={(event) => onEdit(id, (line) => ({ ...line, label: event.target.value }))}
						placeholder={charge ? "Ej. Despacho" : "Producto"}
						title={item.label}
						value={item.label}
					/>
				</div>
				<div
					className={cn(
						"col-span-2 min-w-0 @max-[12rem]:col-span-4 @[39rem]:col-span-1",
						amountSpace,
					)}
				>
					<MoneyInput
						aria-describedby={describedBy}
						aria-invalid={flagged && problems.includes("price")}
						aria-label={`Precio del ${name}`}
						className={cn(cell, "pl-5 @[39rem]:pl-5")}
						data-cell="price"
						enterKeyHint="next"
						id={priceId}
						onBlur={leaveAmount}
						onValueChange={(next, text) => changeAmount("price", next, text)}
						placeholder="Precio"
						unreadable={unreadablePrice}
						value={price}
					/>
				</div>
				<div
					className={cn(
						"min-w-0 @max-[12rem]:col-span-4",
						long ? "@max-[39rem]:col-span-2" : "@max-[20rem]:col-span-2",
						amountSpace,
					)}
				>
					<MoneyInput
						aria-describedby={describedBy}
						aria-invalid={
							problems.includes("discount") && (flagged || unreadableDiscount === undefined)
						}
						aria-label={`Descuento del ${name}`}
						className={cn(
							cell,
							// Most lines have none, and the column heading names it. On one line it shows up when used.
							"@[39rem]:hover:border-line-strong @[39rem]:focus:border-accent @[39rem]:hover:placeholder:text-ink-muted @[39rem]:focus:placeholder:text-ink-muted pl-5 @[39rem]:pl-5 @[39rem]:placeholder:text-transparent @[39rem]:placeholder-shown:border-transparent",
						)}
						data-cell="discount"
						discount
						enterKeyHint="next"
						id={discountId}
						onBlur={leaveAmount}
						onValueChange={(next, text) => changeAmount("discount", next, text)}
						placeholder="Dcto."
						unreadable={unreadableDiscount}
						value={discount}
					/>
				</div>
				<button
					aria-expanded={pickerOpen}
					aria-haspopup="dialog"
					aria-label={`Personas del ${name}: ${peopleNames}`}
					className={cn(
						CLEAR_OF_BARS,
						"hover:bg-ink/6 focus-visible:outline-accent col-span-3 flex min-h-11 min-w-0 items-center gap-1 rounded-lg px-2 text-left text-sm! transition-colors focus-visible:outline-2 @[39rem]:col-span-1 @[39rem]:min-h-10",
						charge && "@max-[20rem]:col-span-4",
						long && charge && "@max-[39rem]:col-span-4",
						wide && "@[39rem]:col-span-3",
						item.participantIds ? "text-accent-strong font-semibold" : "text-ink-muted",
						flagged && problems.includes("people") && "text-danger",
					)}
					data-cell="people"
					onClick={(event) => onPeople(id, event.currentTarget)}
					title={peopleNames}
					type="button"
				>
					<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{peopleSummary}</span>
					<ChevronDown aria-hidden className="shrink-0 opacity-70" size={14} />
				</button>
				{/* In the keyboard order, everything needed to divide the line comes first. */}
				{charge ? null : (
					<button
						aria-controls={showDetails ? detailsId : undefined}
						aria-expanded={showDetails}
						aria-label={`Detalles del ${name}${details ? `: ${details}` : ""}`}
						className={cn(
							iconButton,
							"col-start-5 row-start-1 @max-[20rem]:col-start-4 @max-[20rem]:row-start-auto @[39rem]:col-start-6",
							long && "@max-[39rem]:col-start-4 @max-[39rem]:row-start-auto",
							showDetails && "bg-ink/6",
							details ? "text-accent-strong" : "text-ink-faint",
							flagged && problems.includes("product") && "text-danger",
						)}
						data-details-button
						onClick={() => (showDetails ? closeDetails() : onDetails(id, true))}
						title="Detalles del producto"
						type="button"
					>
						<Package aria-hidden size={16} />
					</button>
				)}
				<button
					aria-label={`Quitar ${name}${item.label ? `: ${item.label}` : ""}`}
					className={cn(
						iconButton,
						"text-ink-faint col-start-6 row-start-1 @max-[20rem]:col-start-4 @[39rem]:col-start-7",
						long && "@max-[39rem]:col-start-4",
					)}
					data-cell="remove"
					onClick={() => onRemove(id)}
					title="Quitar"
					type="button"
				>
					<X aria-hidden size={16} />
				</button>
			</div>
			{details && !showDetails ? (
				<p
					aria-hidden
					className="text-ink-muted truncate px-2 pt-0.5 pb-1 text-xs leading-5 @[39rem]:pt-0 @[39rem]:pl-12"
					title={details}
				>
					{details}
				</p>
			) : null}
			{showDetails ? (
				<ProductDetails
					flagged={flagged}
					id={detailsId}
					item={item}
					name={name}
					onChange={(product) => onEdit(id, (line) => ({ ...line, product }))}
					onClose={closeDetails}
					onRemove={() => {
						onUnreadable(unitPriceId, undefined);
						onEdit(id, (line) => ({ ...line, product: null }));
						onDetails(id, false);
					}}
					onUnreadable={(text) => onUnreadable(unitPriceId, text)}
					unitPriceId={unitPriceId}
					unreadableUnitPrice={unreadableUnitPrice}
				/>
			) : null}
			{flagged ? (
				<p
					className={cn(
						"px-2 pb-1.5 text-xs leading-5 @[39rem]:pl-12",
						problems.length ? "text-danger" : "text-positive-strong",
					)}
					id={problemId}
				>
					{problems.length ? describeProblems(item, unreadable) : "Corregida."}
				</p>
			) : null}
		</li>
	);
});
