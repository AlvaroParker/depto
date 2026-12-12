import { describe, expect, it } from "vitest";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import type { ExpenseFacts } from "@/lib/types/expense-review";
import {
	competingChanges,
	correctionChanges,
	describeOutsideChanges,
	expenseFacts,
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
});
