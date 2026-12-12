import type { DraftItem } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { createId } from "@/lib/util/ids";
import { formatMoney } from "@/lib/util/format";
import { linePrice, withLineAmounts } from "@/lib/util/receipt-lines";

/*
 * One line per product, the way a receipt prints it: the name and then the price.
 *
 *   Leche entera 1 L      6.540            product
 *   Café en grano         8.990 -2.000     product with its own discount
 *   Oferta                -300             discount for the product above it
 *   Vino                  4.990 (Ana)      product for some people only
 *   + Despacho            2.990            charge
 *   Descuento tarjeta     -5.000           discount for the whole receipt
 *   Total                 156.050          printed total
 *
 * Columns may also be separated by tabs or semicolons, as a spreadsheet copies them.
 *
 * An offer lowers what some people owe, so it is read together with the product right above it. If
 * either cannot be read, both wait. An offer with no product above, or one that could be from a bank,
 * is never turned into a discount for the whole receipt: the person says which one it is. A blank
 * line keeps an offer apart from what is above it.
 */

export type ReceiptTextEntry = { source: string } & (
	| { error: string; kind: "error" }
	| { item: DraftItem; kind: "line" }
	| { amountMinor: number; kind: "discount"; label: string }
	| { amountMinor: number; kind: "total" }
);

const PESOS = String.raw`(\d{1,3}(?:\.\d{3})+|\d+)`;
const PRICE = new RegExp(String.raw`(?:^|\s)\$?\s?${PESOS}$`);
/** `-500`, and `500-` as some tills print it. The minus touches the number: `Pan - 500` is a price. */
const DISCOUNT = new RegExp(String.raw`(?:^|\s)(?:\$?[-−–]\$?${PESOS}|\$?${PESOS}[-−–])$`);
const DECIMALS = /\d[.,]\d{1,2}$|\d,\d+$/;
/** A minus alone cannot tell us whether a price is missing or the whole purchase is cheaper. */
const GLOBAL_DISCOUNT = /^[\s•*·–-]*(?:dcto|dscto|desc|descuento|rebaja|bonificacion)s?\b/;
/** In a positive line distinguish "Promo pack" from a promotion missing its minus. */
const WHOLE_RECEIPT =
	/\b(amex|banco\w*|bci|bco|boleta|canje\w*|cencosud|club|cmr|compra|credito|cuenta|cupon(?:es)?|debito|falabella|fidelidad|global(?:es)?|itau|lealtad|master\s?card|mercado pago|medio de pago|puntos?|ripley|santander|scotiabank|socios?|tarj\w*|tenpo|total|visa)\b/;
/** A minus before or after the last amount, readable or not, even apart from it. */
const WRITTEN_MINUS = /(?:[-−–]\s*\$?\s*\d[\d.,]*|\d\s*[-−–])\s*(?:\([^()]*\))?$/;

/** Between texts that were not written together, so an offer never joins another product. */
export const PASTE_SEPARATOR = "\n\n";

function fold(text: string): string {
	return text.normalize("NFD").replaceAll(/\p{M}/gu, "").trim().toLowerCase();
}

/** Column separators and punctuation in «Dcto.: oferta» do not change who gets the offer. */
function isOffer(text: string): boolean {
	const name = fold(text).replaceAll(/[;\s]+/g, " ");
	return (
		/^[•*·–\s-]*(?:oferta|promo|ahorro|cupon(?:es)?\b)/.test(name) ||
		(GLOBAL_DISCOUNT.test(name) && /\b(?:oferta|promo|ahorro|cupon(?:es)?\b)/.test(name))
	);
}

/** A plain offer may have a receipt printer's prefix, e.g. «Dcto.;Oferta».
 * If that prefix introduces other words too, a global discount is also plausible. */
function plainOffer(label: string): boolean {
	// A coupon or a rebate carries meaning of its own, even in "Cupón de ahorro".
	const subject = fold(label).replace(/^[\s•*·–-]*(?:dcto|dscto|desc|descuento)s?\b/, "");
	return /^[\s.:•*·–-]*(?:(?:de|en|por)\s+)?(?:ofertas?|promos?|promocion(?:es)?|ahorros?)[.:]*$/.test(
		subject,
	);
}

function toPesos(digits: string): number {
	return Number(digits.replaceAll(".", ""));
}

function takeAmount(text: string, pattern: RegExp): { amount: number; rest: string } | null {
	const match = pattern.exec(text);
	if (!match) return null;
	return { amount: toPesos(match[1] ?? match[2]), rest: text.slice(0, match.index).trim() };
}

/** Full names, or the start of one when only one person matches. */
function findPeople(names: string, participants: Participant[]): string[] | { unknown: string } {
	const ids = new Set<string>();
	for (const name of names.split(/\s*,\s*|\s+[ye]\s+/).filter(Boolean)) {
		const wanted = fold(name);
		const exact = participants.filter((person) => fold(person.name) === wanted);
		const matches = exact.length
			? exact
			: participants.filter((person) => fold(person.name).startsWith(wanted));
		if (matches.length !== 1) return { unknown: name };
		ids.add(matches[0].id);
	}
	return [...ids];
}

type ParsedLine =
	| Exclude<ReceiptTextEntry, { kind: "discount" }>
	| { amount: number; kind: "off"; label: string; source: string };

function parseLine(source: string, participants: Participant[]): ParsedLine {
	const fail = (error: string) => ({ error, kind: "error" as const, source });
	const charge = /^\+\s*/.test(source);
	// A separator is kept as a tab, to tell a separate column from a number inside the name.
	let rest = source.replace(/^\+\s*/, "").replaceAll(/\s*[;\t]\s*/g, "\t");

	let participantIds: string[] | undefined;
	// Namesakes use the same number as the picker, for example «(Camila (2))».
	const people = /^(.*\d\s?[-−–]?)\s*\(((?:[^()]|\(\d+\))+)\)$/.exec(rest);
	if (people) {
		rest = people[1].trim();
		if (fold(people[2]) !== "todos") {
			const found = findPeople(people[2], participants);
			if ("unknown" in found)
				return fail(
					`No reconocemos a «${found.unknown}». Usa: ${participants.map((person) => person.name).join(", ")}.`,
				);
			participantIds = found;
		}
	}

	const discount = takeAmount(rest, DISCOUNT);
	if (discount) rest = discount.rest;
	const price = takeAmount(rest, PRICE);
	if (
		(price && !Number.isSafeInteger(price.amount)) ||
		(discount && !Number.isSafeInteger(discount.amount))
	)
		return fail("El monto es demasiado grande. Revisa los dígitos de la línea.");
	if (!price) {
		if (DECIMALS.test(rest))
			return fail(
				/[-−–]\$?\d[\d.,]*$/.test(rest)
					? "Escribe el descuento en pesos enteros y con signo menos, como -1.000."
					: "Escribe el precio en pesos enteros, como 1.290.",
			);
		if (discount && !charge) {
			if (!rest) return fail("Falta el nombre antes del descuento.");
			if (participantIds)
				return fail("Un descuento no lleva personas. Indícalas en la línea del producto.");
			const label = rest.replaceAll(/\s+/g, " ");
			if (!isOffer(label) && !GLOBAL_DISCOUNT.test(fold(label)))
				return fail(
					"Revisa el precio antes del descuento. Si es para toda la boleta, escribe «Descuento -1.000».",
				);
			return {
				amount: discount.amount,
				kind: "off",
				label,
				source,
			};
		}
		return fail("Falta el precio al final, como 1.290.");
	}
	if (/\t/.test(price.rest) && takeAmount(price.rest, PRICE))
		return fail("Hay dos precios. Escribe el descuento con signo menos, como -500.");
	const label = price.rest
		.replaceAll(/\s+/g, " ")
		.replace(/[\s:.·−–-]+$/, "")
		.trim();
	if (/^total( a pagar)?$/.test(fold(label))) {
		if (price.amount === 0) return fail("El total de la boleta debe ser mayor que cero.");
		if (discount) return fail("Escribe el total final y el descuento en líneas separadas.");
		return { amountMinor: price.amount, kind: "total", source };
	}
	if (!label) return fail("Falta el nombre antes del precio.");
	if (!discount && GLOBAL_DISCOUNT.test(fold(label)) && !isOffer(label))
		return fail(
			"Escribe el descuento con signo menos, como «Descuento -500». Si es un producto, ingrésalo con «Agregar producto».",
		);
	if (label.length > 200) return fail("El nombre admite hasta 200 caracteres.");
	if (discount && discount.amount > price.amount) return fail("El descuento supera el precio.");
	const item: DraftItem = {
		id: createId(),
		label,
		netAmountMinor: null,
		...(charge ? { type: "charge" as const } : {}),
		...(participantIds ? { participantIds } : {}),
	};
	return {
		item: withLineAmounts(item, price.amount, discount?.amount ?? null),
		kind: "line",
		source,
	};
}

/**
 * Reads a line as the offer of a product, or `null` when it is something else, such as a product
 * called "Promo pack". `unsure` is a line that cannot be read and could be either of them.
 */
function readOffer(
	parsed: ParsedLine,
): { amount: number } | { error: string; unsure: boolean } | null {
	if (!isOffer(parsed.kind === "off" ? parsed.label : parsed.source)) return null;
	if (parsed.kind === "off") {
		const amount = formatMoney(parsed.amount).replace("$", "-");
		// Only an unqualified offer names the preceding product unambiguously. A
		// store can qualify a promotion in ways we have never seen before.
		return !plainOffer(parsed.label)
			? {
					error: `No sabemos si «${parsed.label}» es del producto o de toda la boleta. Para el producto, escribe «Oferta ${amount}» justo debajo. Para toda la boleta, escribe «Descuento ${amount}».`,
					unsure: false,
				}
			: { amount: parsed.amount };
	}
	const minus = WRITTEN_MINUS.test(parsed.source);
	if (parsed.kind === "error") return { error: parsed.error, unsure: !minus };
	if (parsed.kind !== "line" || parsed.item.lineDiscountMinor) return null;
	const label = fold(parsed.item.label);
	if (!minus && !plainOffer(label) && !GLOBAL_DISCOUNT.test(label) && !WHOLE_RECEIPT.test(label))
		return null;
	return {
		error:
			"Si es un descuento, escribe el signo menos junto al monto, como -1.000. Si es un producto, ingrésalo con «Agregar producto».",
		unsure: false,
	};
}

/** A product with the offers printed under it, or any other line by itself. */
function readGroup([first, ...rest]: ParsedLine[]): ReceiptTextEntry {
	if (rest.length === 0) {
		const offer = readOffer(first);
		if (first.kind === "off" && !offer)
			return {
				amountMinor: first.amount,
				kind: "discount",
				label: first.label,
				source: first.source,
			};
		if (first.kind === "off") {
			const amount = formatMoney(first.amount).replace("$", "-");
			return {
				error:
					offer && "error" in offer
						? offer.error
						: `Esta oferta no tiene un producto justo arriba. Escríbela debajo del suyo. Si es de toda la boleta, escribe «Descuento ${amount}».`,
				kind: "error",
				source: first.source,
			};
		}
		return offer && "error" in offer
			? { error: offer.error, kind: "error", source: first.source }
			: first;
	}
	const source = [first, ...rest].map((line) => line.source).join("\n");
	const problems = first.kind === "error" ? [`Corrige el producto. ${first.error}`] : [];
	let discount = 0;
	for (const line of rest) {
		const offer = readOffer(line)!;
		if ("error" in offer) problems.push(`Corrige la oferta. ${offer.error}`);
		else discount += offer.amount;
	}
	if (first.kind === "line") {
		const { item } = first;
		const price = linePrice(item)!;
		discount += item.lineDiscountMinor ?? 0;
		if (discount > price) problems.push("El descuento supera el precio.");
		if (problems.length === 0)
			return { ...first, item: withLineAmounts(item, price, discount), source };
	}
	return {
		error: `${problems.join(" ")} Producto y oferta se agregan juntos.`,
		kind: "error",
		source,
	};
}

/** What could not be read, to correct it. The blank lines keep offers away from other products. */
export function unreadText(entries: ReceiptTextEntry[]): string {
	return entries
		.flatMap((entry) => (entry.kind === "error" ? [entry.source] : []))
		.join(PASTE_SEPARATOR);
}

/** Reads each product on its own, so one mistake never discards the rest. */
export function parseReceiptText(text: string, participants: Participant[]): ReceiptTextEntry[] {
	const groups: ParsedLine[][] = [];
	/** An offer on the next line belongs to the last group. */
	let open = false;
	for (const source of text.split(/\r?\n/).map((line) => line.trim())) {
		if (!source) {
			open = false;
			continue;
		}
		const parsed = parseLine(source, participants);
		const offer = readOffer(parsed);
		if (open && offer) {
			groups.at(-1)!.push(parsed);
			continue;
		}
		groups.push([parsed]);
		const lost = offer && !("unsure" in offer && offer.unsure);
		open = !lost && (parsed.kind === "line" || parsed.kind === "error");
	}
	const entries = groups.map(readGroup);
	// Choosing one of several totals would be a guess, so each one waits for a person to decide.
	const totals = new Set(
		entries.flatMap((entry) => (entry.kind === "total" ? [entry.amountMinor] : [])),
	);
	if (totals.size < 2) return entries;
	return entries.map((entry) =>
		entry.kind === "total"
			? {
					error: "Hay totales distintos. Deja solo el de la boleta.",
					kind: "error",
					source: entry.source,
				}
			: entry,
	);
}
