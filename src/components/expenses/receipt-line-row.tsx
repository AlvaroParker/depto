"use client";

import { ChevronDown, X } from "lucide-react";
import { memo } from "react";
import { MoneyInput } from "@/components/ui/money-input";
import type { DraftItem } from "@/lib/types/expense-draft";
import { cn } from "@/lib/util/cn";
import {
	describeProblems,
	lineProblems,
	linePrice,
	withLineAmounts,
} from "@/lib/util/receipt-lines";

/**
 * Two lines on a phone, three when it is very narrow or zoomed, one from 39rem of available width. The column headings in the editor use
 * the same tracks.
 */
export const LINE_GRID =
	"grid grid-cols-[2.75rem_minmax(0,0.55fr)_minmax(0,1fr)_minmax(0,0.87fr)_2.75rem] items-center gap-x-1 gap-y-1.5 @max-[20rem]:grid-cols-[2.75rem_minmax(0,1fr)_minmax(0,1fr)_2.75rem] @[39rem]:grid-cols-[2.25rem_minmax(0,1fr)_6.25rem_5.5rem_7.25rem_2.25rem] @[39rem]:gap-x-1";

// The base styles make every control inherit its font, so a smaller size needs the `!`.
/** Keeps a focused control clear of the sticky bars above and below the lines. */
const CLEAR_OF_BARS = "scroll-mt-28 scroll-mb-40";

const cell = cn(
	CLEAR_OF_BARS,
	"border-line bg-paper text-ink placeholder:text-ink-faint hover:border-line-strong focus:border-accent focus:ring-accent/15 aria-invalid:border-danger! min-h-11 w-full min-w-0 rounded-lg border px-2 text-base transition-colors outline-none focus:bg-paper focus:ring-3 @[39rem]:min-h-10 @[39rem]:border-transparent @[39rem]:bg-transparent @[39rem]:px-2 @[39rem]:text-sm! @[39rem]:placeholder-shown:border-line",
);

interface ReceiptLineRowProps {
	/** It was reported as unfinished. Its message stays in place until the next check. */
	flagged: boolean;
	item: DraftItem;
	number: number;
	onEdit: (id: string, change: (item: DraftItem) => DraftItem) => void;
	onPeople: (id: string, button: HTMLElement) => void;
	onRemove: (id: string) => void;
	onSelect: (id: string, selected: boolean, range: boolean) => void;
	peopleNames: string;
	peopleSummary: string;
	pickerOpen: boolean;
	selected: boolean;
}

/** A long receipt has hundreds of controls, so only the line being changed renders again. */
export const ReceiptLineRow = memo(function ReceiptLineRow({
	flagged,
	item,
	number,
	onEdit,
	onPeople,
	onRemove,
	onSelect,
	peopleNames,
	peopleSummary,
	pickerOpen,
	selected,
}: ReceiptLineRowProps) {
	const id = item.id!;
	const name = `${item.type === "charge" ? "cargo" : "producto"} ${number}`;
	const problems = lineProblems(item);
	const problemId = `problema-${id}`;
	const describedBy = flagged ? problemId : undefined;
	const discount = item.lineDiscountMinor ?? null;
	return (
		<li
			className={cn(
				"border-line border-t py-1.5 transition-colors first:border-t-0 @[39rem]:py-0.5",
				selected && "bg-accent/8",
			)}
			data-line={id}
		>
			<div className={LINE_GRID}>
				<label className="grid min-h-11 cursor-pointer place-items-center @[39rem]:min-h-10">
					<input
						aria-label={`Seleccionar ${name}${item.label ? `: ${item.label}` : ""}`}
						checked={selected}
						className={cn(CLEAR_OF_BARS, "accent-accent size-4.5 cursor-pointer")}
						onChange={(event) =>
							onSelect(id, event.target.checked, (event.nativeEvent as MouseEvent).shiftKey)
						}
						type="checkbox"
					/>
				</label>
				<div className="col-span-4 min-w-0 @max-[20rem]:col-span-3 @[39rem]:col-span-1">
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
						placeholder={item.type === "charge" ? "Ej. Despacho" : "Producto"}
						title={item.label}
						value={item.label}
					/>
				</div>
				<div className="col-span-2 min-w-0 @max-[12rem]:col-span-4 @[39rem]:col-span-1">
					<MoneyInput
						aria-describedby={describedBy}
						aria-invalid={flagged && problems.includes("price")}
						aria-label={`Precio del ${name}`}
						className={cn(cell, "pl-5")}
						data-cell="price"
						enterKeyHint="next"
						onValueChange={(price) => onEdit(id, (line) => withLineAmounts(line, price, discount))}
						placeholder="Precio"
						prefix="$"
						value={linePrice(item)}
					/>
				</div>
				<div className="min-w-0 @max-[20rem]:col-span-2 @max-[12rem]:col-span-4">
					<MoneyInput
						aria-describedby={describedBy}
						aria-invalid={problems.includes("discount")}
						aria-label={`Descuento del ${name}`}
						className={cn(
							cell,
							// Most lines have none, and the column heading names it. On one line it shows up when used.
							"@[39rem]:hover:border-line-strong @[39rem]:focus:border-accent @[39rem]:hover:placeholder:text-ink-faint pl-5 @[39rem]:placeholder:text-transparent @[39rem]:placeholder-shown:border-transparent",
						)}
						data-cell="discount"
						enterKeyHint="next"
						onValueChange={(next) =>
							onEdit(id, (line) => withLineAmounts(line, linePrice(line), next))
						}
						placeholder="Dcto."
						prefix={discount ? "−" : undefined}
						value={discount}
					/>
				</div>
				<button
					aria-expanded={pickerOpen}
					aria-haspopup="dialog"
					aria-label={`Personas del ${name}: ${peopleNames}`}
					className={cn(
						CLEAR_OF_BARS,
						"hover:bg-ink/6 focus-visible:outline-accent flex min-h-11 min-w-0 items-center gap-1 rounded-lg px-2 text-left text-sm! transition-colors focus-visible:outline-2 @max-[20rem]:col-span-3 @[39rem]:min-h-10",
						item.participantIds ? "text-accent-strong font-semibold" : "text-ink-muted",
						flagged && problems.includes("people") && "text-danger",
					)}
					data-cell="people"
					onClick={(event) => onPeople(id, event.currentTarget)}
					title={peopleNames}
					type="button"
				>
					<span className="min-w-0 flex-1 truncate">{peopleSummary}</span>
					<ChevronDown aria-hidden className="shrink-0 opacity-70" size={14} />
				</button>
				<button
					aria-label={`Quitar ${name}${item.label ? `: ${item.label}` : ""}`}
					className={cn(
						CLEAR_OF_BARS,
						"text-ink-faint hover:bg-ink/6 hover:text-ink focus-visible:outline-ink grid min-h-11 place-items-center rounded-full transition-colors focus-visible:outline-2 @[39rem]:min-h-9",
					)}
					data-cell="remove"
					onClick={() => onRemove(id)}
					title="Quitar"
					type="button"
				>
					<X aria-hidden size={16} />
				</button>
			</div>
			{flagged ? (
				<p
					className={cn(
						"px-2 pb-1.5 text-xs leading-5 @[39rem]:pl-12",
						problems.length ? "text-danger" : "text-positive-strong",
					)}
					id={problemId}
				>
					{problems.length ? describeProblems(problems) : "Corregida."}
				</p>
			) : null}
		</li>
	);
});
