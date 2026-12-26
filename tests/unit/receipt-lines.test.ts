import { describe, expect, it } from "vitest";
import { compareDrafts, mergeDrafts } from "@/components/expenses/draft-content";
import { type DraftItem, EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import { withStoredProducts } from "@/lib/types/product";
import { sameItemization, withLineIds as identifyDraftLines } from "@/lib/util/draft-lines";
import {
	amountFieldId,
	applyReceiptEdits,
	describeProblems,
	isBlankLine,
	itemizationProblem,
	linePrice,
	receiptEdits,
	type ReceiptVersion,
	sumReceipt,
	unreadableFields,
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

	it("retains a line started with product details or an unreadable printed unit price", () => {
		const blank = line("new", null, { label: "" });
		const unfinished = { ...blank, product: { quantityMilli: 500 } };
		expect(isBlankLine(unfinished)).toBe(false);
		expect(itemizationProblem({ discountMinor: null, items: [unfinished] })).toMatch(/producto/);
		const field = amountFieldId("new", "unitPrice");
		const unreadable = { [field]: "1.990,50" };
		expect(isBlankLine(blank, unreadable)).toBe(false);
		expect(unreadableFields({ discountMinor: null, items: [blank] }, unreadable)).toEqual([field]);
		expect(describeProblems(blank, unreadable)).toMatch(/precio impreso en pesos enteros/);
		const size = amountFieldId("new", "size");
		const quantity = amountFieldId("new", "quantity");
		const count = amountFieldId("new", "count");
		const measurements = { [count]: "6,5", [size]: "2x500 g", [quantity]: "1 lb" };
		expect(isBlankLine(blank, measurements)).toBe(false);
		const price = amountFieldId("new", "price");
		expect(
			unreadableFields(
				{ discountMinor: null, items: [blank] },
				{ ...measurements, ...unreadable, [price]: "12,50" },
				"money",
			),
		).toEqual([price]);
		expect(unreadableFields({ discountMinor: null, items: [blank] }, measurements)).toEqual([
			quantity,
			size,
			count,
		]);
	});

	it("reserves matching products before assigning IDs to otherwise identical lines", () => {
		const milk = { label: "Leche", netAmountMinor: 1_000 };
		const first = { ...milk, id: "a", product: { brand: "Uno" } };
		const second = { ...milk, id: "b", product: { brand: "Dos" } };
		const stored = [first, second];
		const identified = identifyDraftLines([milk, { ...milk, product: first.product }], stored);
		const items = withStoredProducts(identified, stored);
		expect(items).toEqual([second, first]);
		expect(sameItemization({ discountMinor: null, items }, { discountMinor: 0, items })).toBe(true);
	});

	it("flags product details on a charge before publishing would discard them", () => {
		const charge = line("Despacho", 900, { type: "charge", product: { brand: "Uno" } });
		expect(itemizationProblem({ discountMinor: null, items: [charge] })).toMatch(/cargos/);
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

describe("recorded receipt corrections", () => {
	const version = (brand: string | null, netAmountMinor = 100): ReceiptVersion => ({
		participantIds: ["ana", "former"],
		itemization: {
			discountMinor: 1,
			items: [
				{
					id: "milk",
					label: "Leche",
					netAmountMinor,
					product: brand ? { brand } : null,
				},
			],
		},
	});

	it("merges a brand with a newer price, package and historical assignment, even on retry", () => {
		const opened = version("Uno");
		const mine = version("Dos");
		const stored = version("Uno", 250);
		const latest = stored.itemization.items[0];
		latest.participantIds = ["former"];
		latest.product = { brand: "Uno", packageCount: 6 };
		const merged = applyReceiptEdits(opened, mine, stored);
		expect(merged.amountMinor).toBe(249);
		expect(merged.itemization.items).toEqual([
			{ ...latest, product: { brand: "Dos", packageCount: 6 } },
		]);
		const prior = receiptEdits(opened, mine);
		expect(applyReceiptEdits(opened, opened, merged, prior)).toEqual({
			...stored,
			amountMinor: 249,
		});
	});

	it("clears the last detail explicitly and never restores a deleted line for a brand edit", () => {
		const opened = version("Uno");
		const stored = version("Uno", 250);
		const cleared = applyReceiptEdits(opened, version(null), stored);
		expect(
			withStoredProducts(cleared.itemization.items, stored.itemization.items)[0].product,
		).toBeUndefined();
		const replacement = { id: "tea", label: "Té", netAmountMinor: 200 };
		stored.itemization.items = [replacement];
		const merged = applyReceiptEdits(opened, version("Dos"), stored);
		expect(merged.amountMinor).toBe(199);
		expect(merged.itemization.items.map((item) => item.id)).toEqual(["tea"]);
	});

	it("can amend the details on a new line after an unanswered save", () => {
		const opened = version(null);
		const sent = structuredClone(opened);
		const extra = { id: "tea", label: "Té", netAmountMinor: 200 };
		sent.itemization.items.push({ ...extra, product: { brand: "Uno" } });
		const mine = structuredClone(opened);
		mine.itemization.items.push({ ...extra, product: { brand: "Dos" } });
		const merged = applyReceiptEdits(opened, mine, sent, receiptEdits(opened, sent));
		expect(merged.itemization.items).toEqual(mine.itemization.items);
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

	it("joins details and prices that different people changed on the same line", () => {
		const receipt = (...items: DraftItem[]) => ({ discountMinor: null, items });
		const counted = { quantityMilli: 2_000, quantityUnit: "un" as const };
		const base = receipt(
			line("pan", 100, { product: null }),
			line("té", 200, { product: { ...counted, brand: "Uno" } }),
			line("sal", 300, { product: counted }),
		);
		const mine = receipt(
			line("pan", 150, { product: null }),
			line("té", 200, { product: { ...counted, brand: "Dos" } }),
			line("sal", 300, { product: null }),
		);
		const theirs = receipt(
			line("pan", 100, { product: counted }),
			line("té", 250, { product: { quantityMilli: 500, quantityUnit: "kg", brand: "Uno" } }),
			line("sal", 350, { product: counted }),
		);
		const draft = (itemization: ReturnType<typeof receipt>) => ({
			...EMPTY_DRAFT_CONTENT,
			itemization,
		});
		const changes = compareDrafts(draft(base), draft(mine), draft(theirs));
		expect(changes.overlapping).toEqual([]);
		expect(mergeDrafts(draft(mine), draft(theirs), changes.mine).itemization).toEqual(
			receipt(
				line("pan", 150, { product: counted }),
				line("té", 250, { product: { quantityMilli: 500, quantityUnit: "kg", brand: "Dos" } }),
				line("sal", 350, { product: undefined }),
			),
		);
	});

	it("asks which detail to keep, and never mixes a quantity with another one's unit", () => {
		const draft = (product: DraftItem["product"]) => ({
			...EMPTY_DRAFT_CONTENT,
			itemization: { discountMinor: null, items: [line("pan", 100, { product })] },
		});
		const [base, mine, theirs] = [
			draft({ brand: "Uno" }),
			draft({ brand: "Uno", quantityMilli: 2_000, quantityUnit: "un", unitPriceMinor: 50 }),
			draft({ brand: "Dos", quantityMilli: 500, quantityUnit: "kg" }),
		];
		const { mine: onlyMine, overlapping } = compareDrafts(base, mine, theirs);
		expect(onlyMine).toEqual([]);
		expect(overlapping.map((group) => group.label)).toEqual(["Línea 1, cantidad y precio impreso"]);
		const product = (kept: typeof overlapping) =>
			mergeDrafts(mine, theirs, kept).itemization?.items[0].product;
		expect(product([])).toEqual(theirs.itemization.items[0].product);
		expect(product(overlapping)).toEqual({
			brand: "Dos",
			quantityMilli: 2_000,
			quantityUnit: "un",
			unitPriceMinor: 50,
		});
	});
});
