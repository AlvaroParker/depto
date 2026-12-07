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
