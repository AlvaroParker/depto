import { describe, expect, it } from "vitest";
import { compareDrafts, mergeDrafts } from "@/components/expenses/draft-content";
import { type DraftItem, EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import {
	itemizationProblem,
	linePrice,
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
	it("requires an assigned placeholder to be completed before publication", () => {
		const placeholder = line("", null);
		const bread = line("Pan", 1_000);
		expect(itemizationProblem({ discountMinor: null, items: [bread, placeholder] })).toBeNull();
		expect(
			itemizationProblem({
				discountMinor: null,
				items: [bread, { ...placeholder, participantIds: ["ana"] }],
			}),
		).toMatch(/falta el nombre/i);
	});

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

	it("takes the discount off the exact subtotal even when the subtotal exceeds the safe total", () => {
		const limit = Number.MAX_SAFE_INTEGER;
		const totals = sumReceipt(
			{ discountMinor: 2, items: [line("Un producto", limit), line("Otro", 2)] },
			["ana"],
		);
		expect(totals.productsMinor).toBe(BigInt(limit) + 2n);
		expect(totals.shares).toEqual({ ana: limit });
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
			chargesMinor: 2_000n,
			lineDiscountsMinor: 1_000n,
			productsMinor: 11_700n,
			shares: { ana: 3_250, luis: 7_750 },
			sumMinor: 11_700n,
		});
	});
});

describe("receipt draft conflicts", () => {
	it("combines independent edits and requires a choice for changed or removed lines", () => {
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
		const own = { ...EMPTY_DRAFT_CONTENT, itemization: mine };
		const latest = { ...EMPTY_DRAFT_CONTENT, itemization: theirs };
		const changes = compareDrafts({ ...EMPTY_DRAFT_CONTENT, itemization: base }, own, latest);
		expect(changes.overlapping.map((group) => group.label)).toEqual(["Línea 2", "Línea 3"]);
		const [tea, salt] = changes.overlapping;
		expect(mergeDrafts(own, latest, [...changes.mine, salt]).itemization).toEqual({
			discountMinor: 50,
			items: [
				line("pan", 150),
				line("té", 250),
				line("sal", 350),
				line("jugo", 600),
				line("queso", 500),
			],
		});
		expect(mergeDrafts(own, latest, [...changes.mine, tea]).itemization?.items).toEqual([
			line("pan", 150),
			line("sal", 999),
			line("jugo", 600),
			line("queso", 500),
		]);
	});
});
