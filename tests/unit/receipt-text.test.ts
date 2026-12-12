import { describe, expect, it } from "vitest";
import type { Participant } from "@/lib/types/participant";
import { parseReceiptText } from "@/lib/util/receipt-text";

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
		["Huevos (30 un) 7.990 (todos)", ["product", "Huevos (30 un)", 7_990]],
	])("accepts %j", (text, expected) => {
		expect(read(text)).toEqual([expected]);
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
