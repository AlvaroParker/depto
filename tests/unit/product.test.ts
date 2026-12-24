import { describe, expect, it } from "vitest";
import type { DraftProduct, ProductUnit } from "@/lib/types/product";
import { gtinProblem } from "@/lib/util/gtin";
import {
	derivePrices,
	formatDerivedPrices,
	parseMeasure,
	reportedTotal,
} from "@/lib/util/product-measure";

const prices = (product: DraftProduct, amountMinor: number | null) =>
	formatDerivedPrices(derivePrices(product, amountMinor)).replaceAll(" ", " ");

describe("prices worked out from a product", () => {
	it.each<[string, DraftProduct, number, string]>([
		["weighed", { quantityMilli: 345, quantityUnit: "kg" }, 687, "≈ $1.991 por kg"],
		["weighed in grams", { quantityMilli: 250_000, quantityUnit: "g" }, 990, "$3.960 por kg"],
		[
			"several packs",
			{
				packageCount: 6,
				packageSizeMilli: 125_000,
				packageSizeUnit: "g",
				quantityMilli: 2_000,
				quantityUnit: "un",
			},
			3_000,
			"$1.500 c/u · $2.000 por kg",
		],
		[
			// 100 / 0,333 is 300,3003…: a float division of the rounded price per unit would drift.
			"a division that never ends",
			{
				packageSizeMilli: 333_000,
				packageSizeUnit: "ml",
				quantityMilli: 3_000,
				quantityUnit: "un",
			},
			300,
			"$100 c/u · ≈ $300 por L",
		],
	])("%s", (_, product, amount, expected) => {
		expect(prices(product, amount)).toBe(expected);
	});

	it("says nothing when the quantity is unknown or makes no sense", () => {
		// Assuming one unit would make a pack of six look like an expensive single.
		expect(prices({ packageSizeMilli: 1_000, packageSizeUnit: "l" }, 1_000)).toBe("");
		expect(prices({ quantityMilli: 1_500, quantityUnit: "un" }, 1_000)).toBe("");
		expect(prices({ quantityMilli: 1_000, quantityUnit: "un" }, null)).toBe("");
	});

	it("multiplies the printed price by the reference unit, even when the weight is in grams", () => {
		expect(
			reportedTotal({ quantityMilli: 345_000, quantityUnit: "g", unitPriceMinor: 1_990 }),
		).toBe(687);
	});
});

it.each<[string, ProductUnit, number | null]>([
	["0,345", "kg", 345],
	["0.345", "kg", 345],
	["1.500", "kg", 1_500],
	["1.500", "g", 1_500_000],
	["2", "un", 2_000],
	["345 g", "g", 345_000],
	["1 L", "l", 1000],
	["1 caja", "un", null],
	["1.234,5", "kg", 1_234_500],
	// Reading part of these would make up another quantity, and with it another price.
	["1,0015", "l", null],
	["2x500", "g", null],
	["1234567", "g", null],
	["kg", "kg", null],
])("reads «%s» in %s", (text, unit, milli) => {
	expect(parseMeasure(text, unit)).toEqual(milli === null ? null : { milli, unit });
});

it("takes the unit from the receipt before interpreting the decimal separator", () => {
	expect(parseMeasure("1 kg", "g")).toEqual({ milli: 1000, unit: "kg" });
	expect(parseMeasure("1 L", "g")).toEqual({ milli: 1000, unit: "l" });
	expect(parseMeasure("500 g", "kg")).toEqual({ milli: 500000, unit: "g" });
	expect(parseMeasure("1.500ml", "un")).toEqual({ milli: 1500000, unit: "ml" });
});

it("accepts only barcodes that identify the product in every shop", () => {
	for (const valid of [
		"7801234567894",
		"96385074",
		"00000096385074",
		"036000291452",
		"17801234567891",
	])
		expect(gtinProblem(valid), valid).toBeNull();
	// A wrong digit, a missing one, and a scale label with its price inside.
	for (const wrong of [
		"7801234567891",
		"780123456789",
		"2012345006873",
		"20000004",
		"000020000004",
		"0000020000004",
		"00000020000004",
		"00000000000000",
	])
		expect(gtinProblem(wrong), wrong).not.toBeNull();
});
