import { describe, expect, it } from "vitest";
import type { DraftItem } from "@/lib/types/expense-draft";
import {
	itemizationProblem,
	linePrice,
	mergeItemization,
	sumReceipt,
	withLineAmounts,
} from "@/lib/util/receipt-lines";

const line = (
	id: string,
	netAmountMinor: number | null,
	extra?: Partial<DraftItem>,
): DraftItem => ({
	id,
	label: id,
	netAmountMinor,
	...extra,
});

describe("receipt lines being written", () => {
	it("keeps an unfinished price and discount as they were typed", () => {
		const noPrice = withLineAmounts(line("Café", null), null, 500);
		expect([linePrice(noPrice), noPrice.lineDiscountMinor]).toEqual([null, 500]);
		const tooMuch = withLineAmounts(line("Café", null), 400, 500);
		expect([linePrice(tooMuch), tooMuch.lineDiscountMinor]).toEqual([400, 500]);
		expect(itemizationProblem({ discountMinor: null, items: [tooMuch] })).toMatch(
			/«Café»: El descuento supera/,
		);
		// Without a discount the line goes back to its plain shape.
		expect(withLineAmounts(tooMuch, 400, null)).toEqual(line("Café", 400));
	});

	it("adds up what each person owes before the receipt is complete", () => {
		const totals = sumReceipt(
			{
				discountMinor: 1_000,
				items: [
					withLineAmounts(line("Café", null), 6_000, 1_000),
					line("Pan", 5_000, { participantIds: ["luis"] }),
					line("Despacho", 2_000, { type: "charge" }),
					line("Sin precio", null),
					line("Sin nadie", 700, { participantIds: [] }),
					line("", null),
				],
			},
			["ana", "luis"],
		);
		expect(totals).toMatchObject({
			chargesMinor: 2_000,
			lineDiscountsMinor: 1_000,
			productsMinor: 11_700,
			shares: { ana: 3_250, luis: 7_750 },
			sumMinor: 11_700,
		});
	});
});

describe("mergeItemization", () => {
	it("keeps what each person did to different lines of the same receipt", () => {
		const base = {
			discountMinor: null,
			items: [line("pan", 100), line("té", 200), line("sal", 300), line("vino", 400)],
		};
		const mine = {
			discountMinor: null,
			items: [line("pan", 150), line("sal", 350), line("queso", 500)],
		};
		const theirs = {
			discountMinor: 50,
			items: [line("pan", 100), line("té", 250), line("sal", 999), line("jugo", 600)],
		};
		expect(mergeItemization(base, mine, theirs)).toEqual({
			discountMinor: 50,
			items: [
				line("pan", 150),
				// Removed by one person and changed by the other: nothing is lost.
				line("té", 250),
				line("sal", 350),
				line("jugo", 600),
				line("queso", 500),
			],
		});
	});
});
