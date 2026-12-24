import { expect, it } from "vitest";
import { summarizeProducts } from "@/lib/db/product-history";
import { ProductHistoryQuery, type ProductLine } from "@/lib/types/product-history";
import type { Product } from "@/lib/types/product";

const milk: Product = {
	gtin: "7801234567894",
	name: "Leche",
	brand: "Sur",
	quantityUnit: "un",
	quantityMilli: 1000,
	packageSizeUnit: "l",
	packageSizeMilli: 1000,
};

function line(day: number, product: Product, amount = 1000): ProductLine {
	return {
		id: "item",
		label: "LECHE",
		product,
		expenseId: String(day),
		expenseDate: `2026-04-0${day}`,
		expenseName: "Compra",
		merchantName: "Feria",
		merchantRut: null,
		netAmountMinor: amount,
		finalAmountMinor: amount,
		discountMinor: 0,
	};
}

const query = ProductHistoryQuery.parse({});
const source = { expenseId: "2", itemId: "item" };

it("weights repeated lines once per receipt and compares before rounding", () => {
	const result = summarizeProducts(
		[
			line(2, milk, 1001),
			{ ...line(2, { ...milk, quantityMilli: 3000 }, 3000), id: "other" },
			line(1, {
				...milk,
				gtin: "07801234567894",
				packageSizeMilli: 1000000,
				packageSizeUnit: "ml",
			}),
		],
		{ ...query, source },
	);
	expect(result.results).toMatchObject([
		{
			purchaseCount: 2,
			purchaseDays: 2,
			latest: { lineCount: 2, price: { minor: 1000, unit: "l", approximate: true } },
			previousDayPurchase: { price: { minor: 1000, approximate: false } },
			change: { direction: "up", percentMagnitude: 0 },
		},
	]);
	expect(result.unassignedPurchases).toBe(2);
});

it("keeps conflicting identities, package formats, unknown quantities and dimensions apart even when suggesting matches", () => {
	const different: Product[] = [
		{ name: "Leche descremada" },
		{ brand: "Norte" },
		{ packageSizeUnit: "kg" },
		{ packageSizeMilli: 500, packageCount: 2 },
		{ packageSizeMilli: 500 },
		{ quantityMilli: undefined, quantityUnit: undefined },
		{ gtin: "96385074" },
		{ quantityUnit: "l" },
	];
	const result = summarizeProducts(
		[line(2, milk), ...different.map((p) => line(1, { ...milk, ...p }))],
		{ ...query, matchNames: true },
	);
	expect(result.total).toBe(different.length + 1);
	expect(result.results.every((r) => !r.change)).toBe(true);
	expect(result.results.find((r) => !r.product?.quantityMilli)?.latest.price).toBeNull();
});

it("does not compare products from different shops with padded internal codes or placeholders", () => {
	for (const gtin of ["00000020000004", "00000000000000"]) {
		const product = { gtin, quantityUnit: "un" as const, quantityMilli: 1000 };
		const report = summarizeProducts(
			[line(2, product), { ...line(1, product, 3000), label: "PAN", merchantName: "Otra tienda" }],
			query,
		);
		expect(report.results.map((r) => r.match)).toEqual(["individual", "individual"]);
	}
});

it("requires opt-in for names, never crosses shops with an internal code and leaves legacy text alone", () => {
	const plain = { ...milk, gtin: undefined };
	const sku = { ...plain, merchantCode: "A5" };
	const one = line(2, plain);
	const two = { ...line(1, plain, 1250), merchantName: "FERIA" };
	expect(summarizeProducts([one, two], query).total).toBe(2);
	const opted = { ...query, matchNames: true, source };
	const suggestion = summarizeProducts([one, two], opted);
	expect(suggestion.results[0]).toMatchObject({
		match: "suggested_name",
		change: { direction: "down", percentMagnitude: 20 },
	});
	expect(suggestion.merchants).toMatchObject([{ match: "suggested_name", purchaseCount: 2 }]);
	const codeLines = [line(2, sku), line(1, sku)];
	expect(summarizeProducts(codeLines, query).total).toBe(2);
	expect(summarizeProducts(codeLines, opted).results[0].match).toBe("suggested_code");
	const byRut = codeLines.map((l) => ({ ...l, merchantRut: "76.543.210-3" }));
	expect(summarizeProducts(byRut, query).total).toBe(1);
	byRut[1].merchantRut = "18.972.631-7";
	expect(summarizeProducts(byRut, { ...query, matchNames: true }).total).toBe(2);
	expect(
		summarizeProducts(
			byRut.map((l) => ({ ...l, product: undefined })),
			{ ...query, matchNames: true },
		).total,
	).toBe(2);
});
