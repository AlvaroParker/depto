import { describe, expect, it } from "vitest";
import type { ExpenseShare } from "@/lib/types/expense";
import { allocateReceipt } from "@/lib/types/itemization";
import { participantLabels, participantNames } from "@/lib/util/participant-names";
import { buildReceiptBreakdown } from "@/lib/util/receipt-breakdown";

const names = { p_ana: "Ana", p_beto: "Beto", p_caro: "Caro" } as const;

function purchase() {
	const { itemization, shareAllocations } = allocateReceipt({
		amountMinor: 9_000,
		participantIds: ["p_ana", "p_beto", "p_caro"],
		itemization: {
			discountMinor: 1_001,
			items: [
				{ label: "Pan", netAmountMinor: 2_000 },
				{ label: "Café", netAmountMinor: 5_000, participantIds: ["p_caro", "p_ana"] },
				{ label: "Té", netAmountMinor: 3_001, participantIds: ["p_beto"] },
			],
		},
	});
	const owed = new Map(shareAllocations.map((s) => [s.participantId, s.shareAmountMinor]));
	// Shares arrive in household order, which differs from the stored allocation order.
	const shares = (["p_caro", "p_beto", "p_ana"] as const).map((id, sortOrder): ExpenseShare => ({
		id: `share_${id}`,
		markedByUserId: null,
		paidAt: null,
		paidToParticipantId: null,
		participant: { id, name: names[id], slug: id, sortOrder },
		paymentProof: null,
		shareAmountMinor: owed.get(id)!,
		status: "pending",
	}));
	return { expense: { amountMinor: 9_000, payer: shares[0].participant, shares }, itemization };
}

const context = {
	roster: participantLabels(
		purchase().expense.shares.map(({ participant }) => ({
			...participant,
			active: participant.id !== "p_beto",
		})),
	),
	viewerParticipantId: "p_ana",
};

describe("buildReceiptBreakdown", () => {
	it("keeps a literal household name distinct from numbers assigned to namesakes", () => {
		const { expense } = purchase();
		const [a, b, c] = expense.shares.map(({ participant }) => participant);
		const people = [
			{ ...a, name: "Camila" },
			{ ...b, name: "Camila" },
			{ ...c, name: "Cámila (1)" },
		];
		expect([...participantNames(people).values()]).toEqual([
			"Camila (2)",
			"Camila (3)",
			"Cámila (1)",
		]);
	});

	it("reconciles a discounted purchase and keeps people who left the household", () => {
		const { expense, itemization } = purchase();
		const breakdown = buildReceiptBreakdown({ ...context, expense, itemization });

		expect(breakdown).toMatchObject({
			beforeMinor: 10_001n,
			discountMinor: 1_001,
			reconciles: true,
			totalMinor: 9_000,
		});
		expect(breakdown.people.map((p) => [p.name, p.itemCount, p.leftHousehold, p.isViewer])).toEqual(
			[
				["Caro", 2, false, false],
				["Beto (ya no está en la casa)", 2, true, false],
				["Ana", 2, false, true],
			],
		);
		expect(breakdown.people.map((p) => p.totalMinor)).toEqual(
			expense.shares.map((share) => share.shareAmountMinor),
		);
		expect(breakdown.lines[1].shares.map((share) => share.person.name)).toEqual(["Caro", "Ana"]);
	});

	it("recovers the global discount from legacy lines, without overriding a recorded value", () => {
		const { expense, itemization } = purchase();
		const legacy = structuredClone(itemization);
		Reflect.deleteProperty(legacy, "discountMinor");
		expect(buildReceiptBreakdown({ ...context, expense, itemization: legacy })).toMatchObject({
			discountMinor: 1_001,
			reconciles: true,
		});
		itemization.discountMinor = 0;
		expect(buildReceiptBreakdown({ ...context, expense, itemization }).reconciles).toBe(false);
	});

	it("keeps charges and product offers apart from the discounted products", () => {
		const { expense } = purchase();
		const { itemization, shareAllocations } = allocateReceipt({
			amountMinor: 9_000,
			participantIds: ["p_caro", "p_beto", "p_ana"],
			itemization: {
				discountMinor: 500,
				items: [
					{ label: "Despacho", netAmountMinor: 3_500, type: "charge" },
					{
						label: "Té",
						lineDiscountMinor: 1_000,
						netAmountMinor: 6_000,
						originalAmountMinor: 7_000,
					},
				],
			},
		});
		for (const share of expense.shares)
			share.shareAmountMinor = shareAllocations.find(
				(allocation) => allocation.participantId === share.participant.id,
			)!.shareAmountMinor;

		expect(buildReceiptBreakdown({ ...context, expense, itemization })).toMatchObject({
			beforeMinor: 6_000n,
			chargesMinor: 3_500,
			lines: [
				{ label: "Té", offer: { discountMinor: 1_000, originalMinor: 7_000 } },
				{ discountMinor: 0, isCharge: true, label: "Despacho", offer: null },
			],
			reconciles: true,
		});
	});

	it.each([
		["alone", "Beto", "Camila"],
		["next to the same first name", "camila Rojas", "Camila Eugenia"],
		["next to the same first names", "Cámila Eugenia Soto", "Camila Eugenia de los Ángeles"],
	])("shortens a very long name %s without making it ambiguous", (_, other, shortName) => {
		const { expense, itemization } = purchase();
		const [camila, neighbor, ana] = expense.shares;
		camila.participant.name = "Camila Eugenia de los Ángeles Montenegro";
		neighbor.participant.name = other;

		const { people } = buildReceiptBreakdown({
			...context,
			roster: participantLabels(
				expense.shares.map(({ participant }) => ({ ...participant, active: true })),
			),
			expense,
			itemization,
		});

		expect(people[0]).toMatchObject({ name: camila.participant.name, shortName });
		expect(people[2].shortName).toBe(ana.participant.name);
	});

	it("distinguishes namesakes on a product and in the totals, including a payer outside the split", () => {
		const { expense, itemization } = purchase();
		expense.shares[0].participant.name = expense.shares[1].participant.name = "Camila";
		expense.payer = { id: "p_camila", name: "Camila", slug: "camila", sortOrder: -1 };
		const activeParticipants = expense.shares.map(({ participant }) => ({
			...participant,
			active: true,
		}));
		const otherCreditor = { ...expense.payer, id: "another", active: false, sortOrder: -2 };
		const { lines, payerName, people, reconciles } = buildReceiptBreakdown({
			...context,
			roster: participantLabels([
				...activeParticipants,
				otherCreditor,
				{ ...expense.payer, active: false },
			]),
			expense,
			itemization,
		});
		expect(payerName).toBe("Camila (2) (ya no está en la casa)");
		expect(reconciles).toBe(true);
		expect(people.map((person) => person.name)).toEqual(["Camila (1)", "Camila (2)", "Ana"]);
		expect(lines[0].shares.map(({ person }) => person.shortName)).toEqual([
			"Camila (1)",
			"Camila (2)",
			"Ana",
		]);
		const rejoined = buildReceiptBreakdown({
			...context,
			roster: participantLabels([
				...activeParticipants,
				otherCreditor,
				{ ...expense.payer, active: true },
			]),
			expense,
			itemization,
		});
		expect(rejoined.payerName).toBe("Camila (1)");
		expect(rejoined.people.map((person) => person.name)).toEqual([
			"Camila (2)",
			"Camila (3)",
			"Ana",
		]);
	});

	it.each([
		["the recorded total", { amountMinor: 9_001 }],
		["a recorded share", { movePesos: 1 }],
		["a participant without a recorded share", { dropShare: true }],
	])("reports when the lines disagree with %s", (_, change) => {
		const { expense, itemization } = purchase();
		if ("amountMinor" in change) expense.amountMinor = change.amountMinor!;
		if ("movePesos" in change) {
			expense.shares[0].shareAmountMinor += 1;
			expense.shares[1].shareAmountMinor -= 1;
		}
		if ("dropShare" in change) expense.shares.pop();

		expect(buildReceiptBreakdown({ ...context, expense, itemization }).reconciles).toBe(false);
	});
});
