import { describe, expect, it } from "vitest";
import type { Participant } from "@/lib/types/participant";
import { parseReceiptText, unreadText } from "@/lib/util/receipt-text";

const people = ["Ana", "Maximiliano Fernández", "Luis"].map((name, index): Participant => ({
	id: `p_${index}`,
	name,
	slug: name,
	sortOrder: index,
}));

/** The parts a person would check in the preview. */
function read(text: string) {
	return parseReceiptText(text, people).map((entry) => {
		if (entry.kind === "error") return ["error", entry.error];
		if (entry.kind !== "line") return [entry.kind, entry.amountMinor];
		const { item } = entry;
		return [
			item.type ?? "product",
			item.label,
			item.netAmountMinor,
			...(item.lineDiscountMinor ? [`${item.originalAmountMinor}-${item.lineDiscountMinor}`] : []),
			...(item.participantIds ? [item.participantIds.join("+")] : []),
		];
	});
}

describe("parseReceiptText", () => {
	it("reads the documented format", () => {
		expect(
			read(`
				Leche entera 1 L      6.540
				Café en grano         $8.990 -2.000
				Carne molida          4.990
				Oferta                -300
				Vino carménère 750    4.990 -500 (ana, maximiliano)
				+ Despacho            2.990
				Descuento tarjeta     -5.000
				Total                 20.700
			`),
		).toEqual([
			["product", "Leche entera 1 L", 6_540],
			["product", "Café en grano", 6_990, "8990-2000"],
			["product", "Carne molida", 4_690, "4990-300"],
			["product", "Vino carménère 750", 4_490, "4990-500", "p_0+p_1"],
			["charge", "Despacho", 2_990],
			["discount", 5_000],
			["total", 20_700],
		]);
	});

	it.each([
		["Pan\t1.290\t-90", ["product", "Pan", 1_200, "1290-90"]],
		["Pan; 1290", ["product", "Pan", 1_290]],
		["Pan - 1.290", ["product", "Pan", 1_290]],
		["Pan 1.290 90-", ["product", "Pan", 1_200, "1290-90"]],
		["Queso 5.990 (Ana)\nDcto. oferta -1.000", ["product", "Queso", 4_990, "5990-1000", "p_0"]],
		["Queso;5.000 (Ana)\nDcto.;Oferta;-1.500", ["product", "Queso", 3_500, "5000-1500", "p_0"]],
		["Pan 1.290\nDescuento: Oferta -90", ["product", "Pan", 1_200, "1290-90"]],
		["Pan 1.290\nDescuentos de oferta -90", ["product", "Pan", 1_200, "1290-90"]],
		["Queso 5.990\n- Oferta -1.000", ["product", "Queso", 4_990, "5990-1000"]],
		["Descuento tarjeta -1.000", ["discount", 1_000]],
		["Promo pack 1.000", ["product", "Promo pack", 1_000]],
		["Pan 1.290\nDcto. Oferta: -90", ["product", "Pan", 1_200, "1290-90"]],
		["Huevos (30 un) 7.990 (todos)", ["product", "Huevos (30 un)", 7_990]],
	])("accepts %j", (text, expected) => {
		expect(read(text)).toEqual([expected]);
	});

	it.each([
		["an unreadable product", "Queso 5,990\nOferta -1.000", /producto.*pesos enteros/],
		["an unreadable offer", "Queso 5.990\nOferta -1,000", /oferta.*signo menos/],
		["an offer without its minus", "Queso 5.990\nOferta 1.000", /oferta.*signo menos/],
		[
			"a prefixed offer without its minus",
			"Queso;5.000\nDcto.;Oferta;1.500",
			/oferta.*signo menos/,
		],
		["a global promotion", "Queso 5.000\nDescuento global promoción -1.500", /toda la/],
		["a loyalty discount", "Queso 5.990\nDescuento Club Ahorro -1.000", /toda la/],
		["a points redemption", "Queso 5.000\nAhorro por puntos -1.000", /toda la/],
		["a savings coupon", "Té 5.000 (Luis)\nCupón de ahorro -1.000", /toda la/],
		["a coupon with no scope", "Té 5.000 (Luis)\nCupón -1.000", /toda la/],
		["an unfamiliar promotion", "Queso 5.000\nPromoción Bienvenida -1.000", /toda la/],
		["a loyalty offer without a minus", "Queso 5.000\nPromo Club 1.000", /signo menos/],
		["an offer above the price", "Queso 500\nAhorro -1.000", /supera el precio/],
		["a promotion that can be from the bank", "Queso 5.990\nPromo Banco Sur -1.000", /toda la/],
		["a prefixed card promotion", "Queso 5.990\nDescuento promoción Visa -1.000", /toda la/],
		["a bank offer with columns", "Queso;5.990\nDcto.;Oferta;Banco;-1.000", /toda la/],
	])("holds a product and its offer back together for %s", (_, pair, message) => {
		const [bread, held, tea, ...rest] = parseReceiptText(`Pan 1.000\n${pair}\nTé 990`, people);
		expect([bread.kind, tea.kind, rest]).toEqual(["line", "line", []]);
		expect(held).toMatchObject({ error: expect.stringMatching(message), source: pair });
	});

	it("never gives an offer to a product it was not printed under", () => {
		// The card discount and the tea go in. The cheese and the lost offer stay, still apart.
		const entries = parseReceiptText(
			"Queso 5,990\nTé 990\nDescuento tarjeta -500\nOferta -1.000",
			people,
		);
		expect(entries.map((entry) => entry.kind)).toEqual(["error", "line", "discount", "error"]);
		expect(read(unreadText(entries).replace("5,990", "5.990"))).toEqual([
			["product", "Queso", 5_990],
			["error", expect.stringMatching(/no tiene un producto.*«Descuento -1.000»/)],
		]);
	});

	it("keeps an unreadable inline price with its discount for correction", () => {
		const text = "Queso 5,990 -1.000";
		const entries = parseReceiptText(`Pan 10.000 (Luis)\n${text}\nTotal 14.990`, people);
		expect(entries.map((entry) => entry.kind)).toEqual(["line", "error", "total"]);
		const remaining = unreadText(entries);
		expect(remaining).toBe(text);
		expect(read(remaining.replace("5,990", "5.990"))).toEqual([
			["product", "Queso", 4_990, "5990-1000"],
		]);
	});

	it("accepts the picker number for namesakes and leaves an ambiguous first name for correction", () => {
		const namesakes = people
			.slice(0, 2)
			.map((person, i) => ({ ...person, name: `Ana (${i + 1})` }));
		const entries = parseReceiptText("Pan 1.000 (Ana)\nCafé 1.200 (Ana (2))", namesakes);
		expect(entries).toMatchObject([
			{ kind: "error", source: "Pan 1.000 (Ana)" },
			{ kind: "line", item: { participantIds: ["p_1"] } },
		]);
	});

	it("never chooses between two different totals", () => {
		expect(read("Pan 1.000\nTotal 1.000\nTotal a pagar 1.000")).not.toContainEqual([
			"error",
			expect.anything(),
		]);
		expect(read("Pan 1.000\nTotal 1.000\nTotal 900")).toEqual([
			["product", "Pan", 1_000],
			["error", expect.stringMatching(/totales distintos/)],
			["error", expect.stringMatching(/totales distintos/)],
		]);
	});

	it.each([
		["Pan", /Falta el precio/],
		["Pan 1.290,50", /pesos enteros/],
		["Pan 12.5", /pesos enteros/],
		["Queso 5.9.90 -1.000", /precio/],
		["Queso -1.000", /precio/],
		["Descuento 500", /signo menos/],
		["Total 0", /mayor que cero/],
		["Total 1.000 -500", /total.*descuento/i],
		["Pan 9.007.199.254.740.993", /demasiado grande/],
		["Pan; 1.290; 90", /signo menos/],
		["Pan 500 -900", /supera el precio/],
		["1.290", /Falta el nombre/],
		["Pan 1.290 (Pedro)", /No reconocemos a «Pedro»/],
	])("explains what is wrong with %j and still reads the next line", (text, message) => {
		const [problem, next] = read(`${text}\nTé 990`);
		expect(problem[0]).toBe("error");
		expect(problem[1]).toMatch(message);
		expect(next).toEqual(["product", "Té", 990]);
	});
});
