import { describe, expect, it } from "vitest";
import { compareDrafts, mergeDrafts } from "@/components/expenses/draft-content";
import { type DraftItem, EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import {
	applyReceiptEdits,
	isBlankLine,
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
	it("keeps a line started with just product details when editing a newer draft", () => {
		const unfinished = { ...line("new", null, { label: "" }), product: { brand: "Campo" } };
		const items = [line("Pan", 1000), unfinished];
		expect(items.filter((item) => !isBlankLine(item))).toEqual(items);
		expect(itemizationProblem({ discountMinor: null, items })).toMatch(/falta el nombre/i);
	});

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

	it("keeps a printed price visible and requires a consistent line before publishing", () => {
		const partial = line("", null, { originalAmountMinor: 4_900 });
		const problem = (item: DraftItem) =>
			itemizationProblem({ discountMinor: null, items: [line("Pan", 6_700), item] });
		expect(linePrice(partial)).toBe(4_900);
		expect(problem(partial)).toMatch(/falta el nombre/i);
		const item = { ...partial, label: "Leche", netAmountMinor: 4_000 };
		expect(problem(item)).toMatch(/descuento/i);
		expect(problem({ ...item, lineDiscountMinor: 500 })).toMatch(/descuento/i);
		expect(problem({ ...item, lineDiscountMinor: 900 })).toBeNull();
	});

	it("keeps an unfinished price and discount as they were typed", () => {
		for (const discount of [0, 500]) {
			const noPrice = withLineAmounts(line("Café", null), null, discount);
			expect([linePrice(noPrice), noPrice.lineDiscountMinor]).toEqual([null, discount]);
		}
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
		const original = {
			participantIds: ["ana"],
			itemization: {
				discountMinor: 2,
				items: [
					{ id: "a", label: "Un producto", netAmountMinor: limit },
					{ id: "b", label: "Otro", netAmountMinor: 2 },
				],
			},
		};
		const mine = structuredClone(original);
		mine.itemization.items[1].label = "Pan";
		expect(applyReceiptEdits(original, mine, original).amountMinor).toBe(limit);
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
	it("keeps the rounding peso on the same product when its deletion is rejected", () => {
		const bread = line("pan", 1_000, { participantIds: ["ana"] });
		const tea = line("té", 1_000, { participantIds: ["luis"] });
		const version = (...items: DraftItem[]) => ({
			...EMPTY_DRAFT_CONTENT,
			itemization: { discountMinor: 1, items },
			participantIds: ["ana", "luis"],
		});
		const base = version(bread, tea);
		const edited = version({ ...bread, label: "Marraqueta" }, tea);
		const deleted = version(tea);
		for (const [mine, theirs] of [
			[edited, deleted],
			[deleted, edited],
		]) {
			const changes = compareDrafts(base, mine, theirs);
			expect(changes.overlapping).toHaveLength(1);
			const keep = mine === edited ? changes.overlapping : [];
			const result = mergeDrafts(mine, theirs, keep);
			expect(sumReceipt(result.itemization!, result.participantIds).shares).toEqual({
				ana: 999,
				luis: 1_000,
			});
		}
	});

	it("keeps a reordered receipt together when another editor changes a line", () => {
		const bread = line("pan", 100);
		const tea = line("té", 100);
		const version = (...items: DraftItem[]) => ({
			...EMPTY_DRAFT_CONTENT,
			itemization: { discountMinor: 1, items },
		});
		const mine = version(tea, bread);
		const theirs = version(bread, { ...tea, netAmountMinor: 150 });
		const { overlapping } = compareDrafts(version(bread, tea), mine, theirs);
		expect(overlapping).toHaveLength(1);
		expect(mergeDrafts(mine, theirs, overlapping).itemization).toEqual(mine.itemization);
	});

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
