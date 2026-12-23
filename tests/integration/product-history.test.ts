import { afterEach, beforeEach, expect, it } from "vitest";
import { createExpenseDraft } from "@/lib/db/expense-drafts";
import { createExpense, softDeleteExpense } from "@/lib/db/expenses";
import { getProductHistory } from "@/lib/db/product-history";
import { EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import { ProductHistoryQuery } from "@/lib/types/product-history";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

let bindings: TestBindings;
beforeEach(async () => {
	bindings = await createTestBindings();
	await insertTestUser(bindings.database, { id: "ana", participantId: "participant_alvaro" });
});
afterEach(() => bindings.dispose());

it("drops an incomplete expense at the limit and paginates evidence without changing the summary", async () => {
	for (let day = 1; day <= 4; day++) {
		(
			await createExpense(
				home,
				{
					name: "Feria",
					expenseDate: `2026-09-0${day}`,
					kindId: "kind-other",
					paidByParticipantId: "participant_alvaro",
					participantIds: ["participant_alvaro"],
					currency: "CLP",
					amountMinor: 300000,
					itemization: {
						items: Array.from({ length: 300 }, (_, index) => ({ ...coffee, id: String(index) })),
					},
				},
				"ana",
				bindings.database,
			)
		).unwrap();
	}
	const report = await read({});
	expect(report).toMatchObject({
		truncated: true,
		lineCount: 900,
		results: [{ purchaseCount: 3, firstDate: "2026-09-02" }],
	});
	const detail = await read({ source: report.results[0].source, page: 2 });
	expect(detail.results).toEqual(report.results);
	expect(detail.lines[0].id).toBe("20");
	expect(await read({ dateTo: "2026-09-01" })).toMatchObject({ truncated: false, lineCount: 300 });
});

const coffee = {
	id: "cafe",
	label: "CAFE MOL",
	originalAmountMinor: 1200,
	lineDiscountMinor: 200,
	netAmountMinor: 1000,
	product: {
		name: "Café",
		brand: "Ñuble",
		gtin: "7801234567894",
		quantityUnit: "g",
		quantityMilli: 250000,
		unitPriceMinor: 4800,
	},
} as const;

async function read(input: unknown, household = home) {
	const result = await getProductHistory(
		household,
		ProductHistoryQuery.parse(input),
		bindings.database,
	);
	if (result.err) throw result.val.cause;
	return result.val;
}

it("reads only recorded CLP products in this household and preserves source amounts and dates", async () => {
	const db = bindings.database;
	const purchase = {
		name: "Compra feria",
		currency: "CLP" as const,
		expenseDate: "2026-09-06",
		amountMinor: 1200,
		kindId: "kind-other",
		paidByParticipantId: "participant_alvaro",
		participantIds: ["participant_alvaro"],
		merchantRut: "76.543.210-3",
		itemization: {
			discountMinor: 110,
			items: [
				coffee,
				{ id: "bolsa", label: "CAFE despacho", type: "charge" as const, netAmountMinor: 210 },
				{ id: "pan", label: "Pan 10%", netAmountMinor: 100 },
			],
		},
	};
	const expense = (await createExpense(home, purchase, "ana", db)).unwrap();
	const removed = (await createExpense(home, purchase, "ana", db)).unwrap();
	(await softDeleteExpense(home, removed.id, "ana", db)).unwrap();
	(
		await createExpenseDraft(
			{ householdId: home, userId: "ana", householdRole: "member" },
			{ ...EMPTY_DRAFT_CONTENT, ...purchase },
			null,
			db,
		)
	).unwrap();
	await insertTestHousehold(db, "other", "Otra casa", "other-");
	await insertTestUser(db, { householdId: "other", id: "leo", participantId: "leo" });
	(
		await createExpense(
			"other",
			{
				...purchase,
				kindId: "other-kind-other",
				participantIds: ["leo"],
				paidByParticipantId: "leo",
			},
			"leo",
			db,
		)
	).unwrap();
	const source = { expenseId: expense.id, itemId: "cafe" };
	expect(await read({})).toMatchObject({ lineCount: 2, total: 2 });
	expect(await read({ source }, "other")).toMatchObject({ results: [], lines: [] });
	expect(await read({ q: "%" })).toMatchObject({
		results: [{ label: "Pan 10%", latest: { price: null } }],
	});
	for (const q of ["cafe", "CAFÉ", "ñuble", "07801234567894"]) {
		expect(
			await read({ q, dateFrom: purchase.expenseDate, dateTo: purchase.expenseDate }),
		).toMatchObject({
			lineCount: 1,
			results: [{ source, purchaseCount: 1, change: null }],
		});
	}
	expect(await read({ dateTo: "2026-09-05" })).toMatchObject({ total: 0 });
	expect(await read({ source })).toMatchObject({
		merchants: [{ match: "rut", latest: { price: { minor: 4000, unit: "kg" } } }],
		lines: [{ ...coffee, discountMinor: 100, finalAmountMinor: 900, price: { minor: 4000 } }],
	});
});
