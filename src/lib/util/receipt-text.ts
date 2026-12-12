import type { DraftItem } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { createId } from "@/lib/util/ids";
import { withLineAmounts } from "@/lib/util/receipt-lines";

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

function fold(text: string): string {
	return text.normalize("NFD").replaceAll(/\p{M}/gu, "").trim().toLowerCase();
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

function parseLine(
	source: string,
	participants: Participant[],
):
	Exclude<ReceiptTextEntry, { kind: "discount" }> | { amount: number; kind: "off"; label: string } {
	const fail = (error: string) => ({ error, kind: "error" as const, source });
	const charge = /^\+\s*/.test(source);
	// A separator is kept as a tab, to tell a separate column from a number inside the name.
	let rest = source.replace(/^\+\s*/, "").replaceAll(/\s*[;\t]\s*/g, "\t");

	let participantIds: string[] | undefined;
	const people = /^(.*\d\s?[-−–]?)\s*\(([^()]+)\)$/.exec(rest);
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
		if (discount && !charge) {
			if (!rest) return fail("Falta el nombre antes del descuento.");
			return { amount: discount.amount, kind: "off", label: rest };
		}
		if (DECIMALS.test(rest)) return fail("Escribe el precio en pesos enteros, como 1.290.");
		return fail("Falta el precio al final, como 1.290.");
	}
	if (/\t/.test(price.rest) && takeAmount(price.rest, PRICE))
		return fail("Hay dos precios. Escribe el descuento con signo menos, como -500.");
	const label = price.rest
		.replaceAll(/\s+/g, " ")
		.replace(/[\s:.·−–-]+$/, "")
		.trim();
	if (/^total( a pagar)?$/.test(fold(label)))
		return { amountMinor: price.amount, kind: "total", source };
	if (!label) return fail("Falta el nombre antes del precio.");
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

/** Reads each written line on its own, so one mistake never discards the rest. */
export function parseReceiptText(text: string, participants: Participant[]): ReceiptTextEntry[] {
	const entries: ReceiptTextEntry[] = [];
	for (const source of text.split(/\r?\n/).map((line) => line.trim())) {
		if (!source) continue;
		const parsed = parseLine(source, participants);
		if (parsed.kind !== "off") {
			entries.push(parsed);
			continue;
		}
		// "Oferta -500" belongs to the product printed right above it.
		const above = entries.at(-1);
		if (
			/^(oferta|promo|ahorro)/.test(fold(parsed.label)) &&
			above?.kind === "line" &&
			above.item.netAmountMinor !== null
		) {
			const { item } = above;
			const price = item.originalAmountMinor ?? item.netAmountMinor;
			const total = (item.lineDiscountMinor ?? 0) + parsed.amount;
			if (total > price!) {
				entries.push({ error: "El descuento supera el precio.", kind: "error", source });
				continue;
			}
			entries[entries.length - 1] = {
				...above,
				item: withLineAmounts(item, price, total),
				source: `${above.source}\n${source}`,
			};
			continue;
		}
		entries.push({
			amountMinor: parsed.amount,
			kind: "discount",
			label: parsed.label.replaceAll(/\s+/g, " "),
			source,
		});
	}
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
