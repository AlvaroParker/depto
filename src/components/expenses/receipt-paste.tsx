"use client";

import { CircleAlert, CircleCheck } from "lucide-react";
import { useEffect, useId, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { DraftItem } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { cn } from "@/lib/util/cn";
import { formatMoney } from "@/lib/util/format";
import { isCharge, linePrice } from "@/lib/util/receipt-lines";
import { parseReceiptText, type ReceiptTextEntry, unreadText } from "@/lib/util/receipt-text";

const formatGuide = [
	["Leche entera 1 L 6.540", "Nombre y precio"],
	["Café 8.990 -2.000", "Con descuento propio"],
	["Oferta -300", "Descuento del producto justo arriba"],
	["Vino 4.990 (Ana)", "Solo para esas personas"],
	["+ Despacho 2.990", "Cargo"],
	["Descuento tarjeta -5.000", "Descuento de toda la boleta"],
] as const;

export interface PastedReceipt {
	discountMinor: number;
	items: DraftItem[];
	totalMinor: number | null;
}

interface ReceiptPasteProps {
	/** How many more lines fit in this receipt. */
	capacity: number;
	/** Null while the existing discount is unreadable. */
	currentDiscountMinor: number | null;
	/** The total written so far, which a pasted one would replace. */
	currentTotalMinor: number;
	/** The person just opened it, instead of coming back to what they had left here. */
	focusOnMount: boolean;
	onAdd: (pasted: PastedReceipt) => void;
	onClose: () => void;
	onTextChange: (text: string) => void;
	participants: Participant[];
	text: string;
}

function describe(
	entry: Exclude<ReceiptTextEntry, { kind: "error" }>,
	participants: Participant[],
	currentTotalMinor: number,
) {
	if (entry.kind === "total")
		return {
			amount: formatMoney(entry.amountMinor),
			label: "Total de la boleta",
			note:
				currentTotalMinor && currentTotalMinor !== entry.amountMinor
					? `Reemplaza el total actual, ${formatMoney(currentTotalMinor)}`
					: "",
		};
	if (entry.kind === "discount")
		return {
			amount: `−${formatMoney(entry.amountMinor)}`,
			label: entry.label,
			note: "Descuento de toda la boleta",
		};
	const { item } = entry;
	const people = participants.filter((person) => item.participantIds?.includes(person.id));
	return {
		amount: formatMoney(item.netAmountMinor ?? 0),
		label: item.label,
		note: [
			...(isCharge(item) ? ["Cargo"] : []),
			...(item.lineDiscountMinor
				? [`${formatMoney(linePrice(item)!)} − ${formatMoney(item.lineDiscountMinor)}`]
				: []),
			...(people.length ? [`Solo ${people.map((person) => person.name).join(", ")}`] : []),
		].join(" · "),
	};
}

export function ReceiptPaste({
	capacity,
	currentDiscountMinor,
	currentTotalMinor,
	focusOnMount,
	onAdd,
	onClose,
	onTextChange,
	participants,
	text,
}: ReceiptPasteProps) {
	const id = useId();
	const textarea = useRef<HTMLTextAreaElement>(null);
	const correcting = useRef(false);
	const entries = useMemo(() => parseReceiptText(text, participants), [text, participants]);
	const valid = entries.filter((entry) => entry.kind !== "error");
	const lines = valid.flatMap((entry) => (entry.kind === "line" ? [entry.item] : []));
	const errorCount = entries.length - valid.length;
	// Correcting an earlier product by appending it later would change which line
	// receives a rounding peso. A trailing bad entry can safely wait in the box.
	const firstError = entries.findIndex((entry) => entry.kind === "error");
	const wouldReorder =
		firstError >= 0 && entries.slice(firstError + 1).some((entry) => entry.kind === "line");
	const tooMany = lines.length > capacity;
	const discountMinor = valid.reduce(
		(sum, entry) => (entry.kind === "discount" ? sum + entry.amountMinor : sum),
		0,
	);
	const discountError =
		discountMinor > 0 && currentDiscountMinor === null
			? "Corrige el descuento de la boleta antes de sumar el que pegaste."
			: !Number.isSafeInteger((currentDiscountMinor ?? 0) + discountMinor)
				? "La suma de los descuentos de la boleta es demasiado grande. Revisa los montos."
				: null;
	const cannotAdd = valid.length === 0 || tooMany || wouldReorder || Boolean(discountError);

	useEffect(() => {
		if (focusOnMount) textarea.current?.focus();
	}, [focusOnMount]);

	function add() {
		if (cannotAdd) return;
		onAdd({
			discountMinor,
			items: lines,
			totalMinor: valid.find((entry) => entry.kind === "total")?.amountMinor || null,
		});
		// What could not be read stays here to be corrected.
		onTextChange(unreadText(entries));
		if (errorCount === 0) onClose();
		else correcting.current = true;
	}

	// The preview gets shorter, so the text is only in its place once that is on the page.
	useEffect(() => {
		if (!correcting.current) return;
		correcting.current = false;
		textarea.current?.focus({ preventScroll: true });
		textarea.current?.scrollIntoView?.({ block: "nearest" });
	}, [text]);

	return (
		<section
			aria-labelledby={`${id}-title`}
			className="bg-paper-strong/55 my-3 grid min-w-0 gap-4 rounded-2xl p-4"
		>
			<div className="grid min-w-0 gap-2">
				<label className="text-sm font-semibold" htmlFor={`${id}-text`} id={`${id}-title`}>
					Pega o escribe una línea por producto
				</label>
				<textarea
					aria-describedby={`${id}-format`}
					className="border-line-strong bg-paper text-ink placeholder:text-ink-muted focus:border-accent focus:ring-accent/15 min-h-40 w-full min-w-0 resize-y scroll-mt-32 scroll-mb-40 rounded-xl border px-3 py-2.5 font-mono! text-base leading-6 outline-none focus:ring-3 @xl:text-sm!"
					data-paste-text
					id={`${id}-text`}
					onChange={(event) => onTextChange(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
							event.preventDefault();
							add();
						}
					}}
					placeholder={"Pan 2.390\nQueso 5.990 -500"}
					ref={textarea}
					spellCheck={false}
					value={text}
					wrap="off"
				/>
				<dl
					className="text-ink-muted grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 text-xs leading-5 @max-[20rem]:grid-cols-1"
					id={`${id}-format`}
				>
					{formatGuide.map(([example, meaning]) => (
						<div className="contents" key={example}>
							<dt className="text-ink font-mono">{example}</dt>
							<dd>{meaning}</dd>
						</div>
					))}
				</dl>
			</div>

			{entries.length > 0 ? (
				<ul
					aria-label="Vista previa de lo pegado"
					className="divide-line border-line focus-visible:outline-accent max-h-64 divide-y overflow-y-auto overscroll-contain border-y text-sm focus-visible:outline-2"
					// A long receipt scrolls here, and the keyboard needs a way in.
					tabIndex={0}
				>
					{/* What needs attention goes first. A long receipt would hide it at the end. */}
					{[...entries.filter((entry) => entry.kind === "error"), ...valid].map((entry, index) => {
						const failed = entry.kind === "error";
						const shown = failed
							? { amount: "", label: entry.source, note: entry.error }
							: describe(entry, participants, currentTotalMinor);
						const Icon = failed ? CircleAlert : CircleCheck;
						return (
							<li className="flex min-w-0 items-start gap-2.5 py-2" key={index}>
								<Icon
									aria-hidden
									className={cn("mt-0.5 shrink-0", failed ? "text-danger" : "text-positive-strong")}
									size={16}
								/>
								<span className="min-w-0 flex-1">
									{/* A product held back with its offer shows both, as they were written. */}
									<span className="block [overflow-wrap:anywhere] whitespace-pre-line">
										{shown.label}
									</span>
									{shown.note ? (
										<span
											className={cn(
												"block text-xs [overflow-wrap:anywhere]",
												failed ? "text-danger" : "text-ink-muted",
											)}
										>
											{shown.note}
										</span>
									) : null}
								</span>
								<span className="shrink-0">{shown.amount}</span>
							</li>
						);
					})}
				</ul>
			) : null}

			<div className="flex flex-col gap-3 @xl:flex-row @xl:items-center">
				<p
					className={cn(
						"min-h-5 flex-1 text-xs leading-5",
						tooMany || discountError || errorCount ? "text-danger" : "text-ink-muted",
					)}
					role="status"
				>
					{tooMany
						? `Una boleta admite 300 líneas. Aquí caben ${capacity} más.`
						: wouldReorder
							? "Corrige las líneas marcadas antes de agregar el resto para conservar el orden de la boleta."
							: (discountError ??
								(errorCount
									? `${errorCount === 1 ? "Hay algo por corregir" : `Hay ${errorCount} cosas por corregir`}. ${valid.length ? "Si agregas el resto, quedará aquí lo que falte corregir." : ""}`
									: ""))}
				</p>
				<div className="flex flex-col-reverse gap-2 @xl:flex-row">
					<Button
						onClick={() => {
							onTextChange("");
							onClose();
						}}
						variant="ghost"
					>
						{text.trim() ? "Descartar" : "Cerrar"}
					</Button>
					<Button disabled={cannotAdd} onClick={add}>
						{valid.length > lines.length && lines.length === 0
							? "Aplicar"
							: lines.length === 1
								? "Agregar 1 línea"
								: `Agregar ${lines.length || ""} líneas`.replace("  ", " ")}
					</Button>
				</div>
			</div>
		</section>
	);
}
