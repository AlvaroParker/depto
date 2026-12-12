import { describe, expect, it } from "vitest";
import { allocateReceipt, ItemizationSchema } from "@/lib/types/itemization";

const participantIds = ["participant_a", "participant_b", "participant_c"];

describe("allocateReceipt", () => {
	it("spreads per-line rounding across participants instead of one fixed person", () => {
		const items = Array.from({ length: 300 }, (_, i) => ({ label: `L${i}`, netAmountMinor: 100 }));
		const { shareAllocations } = allocateReceipt({
			amountMinor: 30_000,
			participantIds,
			itemization: { items },
		});
		expect(shareAllocations.map((s) => s.shareAmountMinor)).toEqual([10_000, 10_000, 10_000]);
	});

	it("keeps the printed price and leaves charges out of the whole-receipt discount", () => {
		const items = [
			{
				label: "Café",
				lineDiscountMinor: 2_000,
				netAmountMinor: 6_990,
				originalAmountMinor: 8_990,
			},
			{ label: "Pan", netAmountMinor: 3_010, participantIds: ["participant_b"] },
			{ label: "Despacho", netAmountMinor: 2_990, type: "charge" as const },
		];
		const { itemization, shareAllocations } = allocateReceipt({
			amountMinor: 11_990,
			participantIds,
			itemization: { discountMinor: 1_000, items },
		});
		expect(itemization.items.map((item) => [item.discountMinor, item.finalAmountMinor])).toEqual([
			[699, 6_291],
			[301, 2_709],
			[0, 2_990],
		]);
		expect(itemization.items[0]).toMatchObject({
			lineDiscountMinor: 2_000,
			originalAmountMinor: 8_990,
		});
		expect(shareAllocations.reduce((sum, share) => sum + share.shareAmountMinor, 0)).toBe(11_990);
		// Lines without the new details keep the JSON they always had.
		expect(Object.keys(itemization.items[1])).toEqual([
			"id",
			"label",
			"netAmountMinor",
			"participantIds",
			"discountMinor",
			"finalAmountMinor",
			"shareAllocations",
		]);
	});

	it.each([
		[
			"an original price that does not explain the amount",
			{ lineDiscountMinor: 100, originalAmountMinor: 900 },
			/precio original/,
		],
		["an original price without its discount", { originalAmountMinor: 100 }, /precio original/],
		["a discount for charges alone", { type: "charge" as const }, /Los cargos no reciben/],
	])("refuses %s", (_, detail, message) => {
		expect(() =>
			allocateReceipt({
				amountMinor: 50,
				participantIds,
				itemization: {
					discountMinor: 50,
					items: [{ label: "Pan", netAmountMinor: 100, ...detail }],
				},
			}),
		).toThrow(message);
	});

	it("serializes items identically after a stored receipt is re-parsed and re-allocated", () => {
		const input = {
			amountMinor: 250,
			participantIds,
			itemization: {
				items: [
					{ label: "Pan", netAmountMinor: 100 },
					{ label: "Leche", netAmountMinor: 150, participantIds: ["participant_b"] },
				],
			},
		};
		const first = allocateReceipt(input).itemization;
		const reparsed = ItemizationSchema.parse(JSON.parse(JSON.stringify(first)));
		const second = allocateReceipt({ ...input, itemization: reparsed }).itemization;
		expect(second.items.map((item) => JSON.stringify(item))).toEqual(
			first.items.map((item) => JSON.stringify(item)),
		);
	});
});
