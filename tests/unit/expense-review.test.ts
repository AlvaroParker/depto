import { describe, expect, it } from "vitest";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import type { ExpenseFacts } from "@/lib/types/expense-review";
import {
	competingChanges,
	correctionChanges,
	describeFieldChanges,
	describeOutsideChanges,
	expenseFacts,
	requiresCorrectionReview,
} from "@/lib/util/expense-review";

const people = ["ana", "beto"].map((id, sortOrder) => ({ id, name: id, slug: id, sortOrder }));

const stored: ExpenseDetail = {
	amountMinor: 1001,
	createdAt: "2026-12-01T12:00:00.000Z",
	createdByUserId: "ana",
	currency: "CLP",
	description: null,
	expenseDate: "2026-12-01",
	folio: "45",
	hasReceipt: false,
	id: "expense",
	kind: { iconKey: "other", id: "kind-other", name: "Otros", sortOrder: 1 },
	merchantName: "Almacén Ficticio",
	name: "Pan",
	payer: people[0],
	receiptContentType: null,
	receiptFilename: null,
	receiptSizeBytes: null,
	shares: people.map((participant, index) => ({
		id: `share-${participant.id}`,
		markedByUserId: null,
		paidAt: null,
		paidToParticipantId: "ana",
		participant,
		paymentProof: null,
		shareAmountMinor: index === 0 ? 501 : 500,
		status: "pending",
	})),
	splitMode: "equal",
	updatedAt: "2026-12-01T12:00:00.000Z",
	version: 3,
};

/** What the form sends when nobody touches it: no receipt identity, people in their own order. */
const untouched: ExpenseInput = {
	amountMinor: 1001,
	currency: "CLP",
	description: null,
	expenseDate: "2026-12-01",
	kindId: "kind-other",
	name: "Pan",
	paidByParticipantId: "ana",
	participantIds: ["beto", "ana"],
	splitMode: "equal",
};

it("names the receipt lines as competing when both people added or removed them all", () => {
	const plain = expenseFacts(stored);
	const itemized = (label: string): ExpenseFacts => ({
		...plain,
		receiptLines: {
			discountMinor: 0,
			lines: [
				{
					charge: false,
					id: label,
					label,
					lineDiscountMinor: 0,
					priceMinor: 1001,
					recipientIds: null,
				},
			],
			recipientIds: ["ana", "beto"],
		},
	});
	const competing = (opened: ExpenseFacts, theirs: ExpenseFacts, mine: ExpenseFacts) =>
		competingChanges(describeOutsideChanges(opened, theirs), { after: mine, before: theirs }).map(
			({ key }) => key,
		);
	expect(competing(plain, itemized("pan"), itemized("té"))).toEqual(["line:pan", "line:té"]);
	expect(competing(itemized("pan"), itemized("té"), plain)).toEqual(["lines"]);
	// Only their name changed, and the correction keeps it.
	const renamed = { name: "Queso" };
	expect(competing(plain, { ...plain, ...renamed }, { ...itemized("té"), ...renamed })).toEqual([]);
});

it("keeps competing assignments visible when a departure renumbers the stored namesakes", () => {
	const facts = expenseFacts(stored);
	const version = (id: string, name: string): ExpenseFacts => ({
		...facts,
		people: [{ id, name, shareMinor: 1001, paidMinor: 0 }],
		receiptLines: {
			discountMinor: 0,
			lines: [
				{
					charge: false,
					id: "pan",
					label: "Pan",
					lineDiscountMinor: 0,
					priceMinor: 1001,
					recipientIds: [id],
				},
			],
			recipientIds: ["ana"],
		},
	});
	const opened = version("first", "Camila (1)");
	const before = version("second", "Camila (1)");
	const after = version("third", "Diego");
	const names = new Map([
		["first", "Camila (1)"],
		["second", "Camila (2)"],
		["third", "Diego"],
	]);
	const outside = describeOutsideChanges(opened, before, { names });
	expect(outside.map((row) => [row.label, row.before, row.after])).toEqual([
		["Línea «Pan»", "Camila (1)", "Camila (2)"],
		["Parte de Camila (1)", "$1.001", "No participa"],
		["Parte de Camila (2)", "No participaba", "$1.001"],
	]);
	expect(competingChanges(outside, { before, after }, { names })).toMatchObject([
		{ key: "line:pan", before: "Camila (2)", after: "Diego" },
	]);
});

it("reviews exchanged products even at equal totals and identifies repeated labels and default recipients", () => {
	const before = expenseFacts(stored);
	before.people.push({ id: "luz", name: "Luz", paidMinor: 0, shareMinor: 1001 });
	const line = { charge: false, label: "Pan", lineDiscountMinor: 0, priceMinor: 1001 };
	before.amountMinor = 2602;
	before.people[0].shareMinor += 600;
	before.receiptLines = {
		discountMinor: 0,
		lines: [
			{
				...line,
				charge: true,
				label: "Despacho",
				priceMinor: 600,
				id: "fee",
				recipientIds: ["ana"],
			},
			{ ...line, id: "one", recipientIds: null },
			{ ...line, id: "two", recipientIds: ["luz"] },
		],
		recipientIds: ["ana", "beto"],
	};
	const after = structuredClone(before);
	const [, one, two] = after.receiptLines!.lines;
	one.label = "Pan de molde";
	expect(requiresCorrectionReview({ before, after, people: [] })).toBe(false);
	one.label = "Pan";
	[one.recipientIds, two.recipientIds] = [two.recipientIds, one.recipientIds];
	expect(requiresCorrectionReview({ before, after, people: [] })).toBe(true);
	expect(describeFieldChanges(before, after)).toMatchObject([
		{
			label: "Producto 1 «Pan»",
			before: expect.stringContaining("ana y beto"),
			after: "Luz",
		},
		{
			label: "Producto 2 «Pan»",
			before: "Luz",
			after: expect.stringContaining("ana y beto"),
		},
	]);

	// The first save added these lines to a plain split and lost its answer. A collaborator
	// exchanged the equal-price purchases before the next review, with all shares unchanged.
	const plain = { ...before, receiptLines: null, splitLabel: "Montos específicos" };
	const change = describeOutsideChanges(plain, after, { attemptedReceipt: before.receiptLines });
	expect(change).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				key: "line:one",
				before: "Por defecto · ana y beto",
				after: "Luz",
			}),
			expect.objectContaining({
				key: "line:two",
				before: "Luz",
				after: "Por defecto · ana y beto",
			}),
		]),
	);

	// Remove the first Pan and add another at the end. The second Pan moves into first place.
	// The total and every person's share are unchanged, so neither can identify these lines.
	after.receiptLines!.lines = [after.receiptLines!.lines[0], two, { ...one, id: "new" }];
	expect(describeFieldChanges(before, after).map(({ label }) => label)).toEqual([
		"Producto 1 (se quita) «Pan»",
		"Producto 2 pasa a producto 1 «Pan»",
		"Producto 2 (nuevo) «Pan»",
	]);

	// Someone else removed a product before these two. Name their positions on both screens.
	const local = [{ id: "first", charge: false, label: "" }, one, two];
	const saved = structuredClone(before);
	saved.receiptLines!.lines[1].label = "Té";
	saved.receiptLines!.lines[2].label = "Café";
	after.receiptLines!.lines = [after.receiptLines!.lines[0], one, two];
	expect(describeFieldChanges(saved, after, { local }).map(({ label }) => label)).toEqual([
		"Producto 1 «Té» (producto 2 en tu edición)",
		"Producto 2 «Café» (producto 3 en tu edición)",
	]);
});

describe("correction changes", () => {
	it("sends only the fields the person changed", () => {
		expect(correctionChanges(stored, untouched)).toEqual({ details: {} });
		expect(correctionChanges(stored, { ...untouched, description: "Marraquetas" })).toEqual({
			details: { description: "Marraquetas" },
		});
		expect(correctionChanges(stored, { ...untouched, folio: null })).toEqual({
			details: { folio: null },
		});
	});

	it("sends the whole division when any part of it changes", () => {
		const custom = {
			shareAllocations: [
				{ participantId: "ana", shareAmountMinor: 501 },
				{ participantId: "beto", shareAmountMinor: 500 },
			],
			splitMode: "custom",
		} as const;
		for (const change of [
			{ amountMinor: 1000 },
			{ paidByParticipantId: "beto" },
			{ participantIds: ["ana"] },
			{ ...custom, shareAllocations: [...custom.shareAllocations] },
		]) {
			const { details, division } = correctionChanges(stored, { ...untouched, ...change });
			expect(details).toEqual({});
			expect(division).toMatchObject({ amountMinor: 1001, currency: "CLP", ...change });
		}
		// The same amounts by hand, as an itemized receipt nobody touched sends them.
		const itemized = { ...stored, splitMode: "custom" } as const;
		expect(
			correctionChanges(itemized, {
				...untouched,
				...custom,
				shareAllocations: [...custom.shareAllocations],
			}),
		).toEqual({ details: {} });
	});

	it("mentions product details only on the lines where the person changed them", () => {
		const line = (id: string, product?: { brand: string } | null) => ({
			id,
			label: id,
			netAmountMinor: 500,
			product,
		});
		const itemized = {
			...stored,
			itemization: {
				defaultParticipantIds: ["ana", "beto"],
				discountMinor: 0,
				items: [line("pan", { brand: "Uno" }), line("té"), line("sal", { brand: "Uno" })].map(
					(item) => ({
						...item,
						product: item.product ?? undefined,
						discountMinor: 0,
						finalAmountMinor: 500,
						shareAllocations: [],
					}),
				),
			},
		};
		const { division } = correctionChanges(itemized, {
			...untouched,
			itemization: { items: [line("pan", { brand: "Dos" }), line("té", null), line("sal", null)] },
		});
		// Leaving it out keeps what is stored, which someone may have written after this page opened.
		expect(division?.itemization?.items.map((item) => item.product)).toEqual([
			{ brand: "Dos" },
			undefined,
			null,
		]);
	});
});
