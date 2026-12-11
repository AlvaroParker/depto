import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense, listExpenses, softDeleteExpense } from "@/lib/db/expenses";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-09T21:00:00.000Z");

describe("expense search and filters", () => {
	let bindings: TestBindings;
	beforeEach(async () => {
		bindings = await createTestBindings();
		await insertTestUser(bindings.database, {
			displayName: "Alvaro",
			id: "user_alvaro",
			participantId: "participant_alvaro",
			username: "alvaro",
		});
		await insertTestUser(bindings.database, {
			displayName: "Trinidad",
			id: "user_trinidad",
			participantId: "participant_trinidad",
			username: "trinidad",
		});
	});
	afterEach(async () => bindings.dispose());

	it("combines search, payer, pending, stable sorting, pagination, and deletion exclusion", async () => {
		const fixtures = [
			{
				date: "2026-07-08",
				description: "feria del barrio",
				kind: "kind-other",
				name: "Verduras",
				payer: "participant_camila",
			},
			{
				date: "2026-07-09",
				description: "compra semanal",
				kind: "kind-groceries",
				name: "Mercado",
				payer: "participant_camila",
			},
			{
				date: "2026-07-09",
				description: "para la once",
				kind: "kind-other",
				name: "Pan",
				payer: "participant_alvaro",
			},
		];
		const created = [];
		for (const [index, item] of fixtures.entries()) {
			const result = await createExpense(
				TEST_HOUSEHOLD_ID,
				{
					amountMinor: 3000,
					currency: "CLP",
					kindId: item.kind,
					expenseDate: item.date,
					name: item.name,
					description: item.description,
					paidByParticipantId: item.payer,
					participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
				},
				"user_alvaro",
				bindings.database,
				new Date(NOW.getTime() + index * 1000),
			);
			if (result.err) throw new Error("fixture failed");
			created.push(result.val);
		}
		// Each share owner marks their own share; admins cannot mark other people's shares.
		for (const share of created[0].shares.filter((item) => item.status === "pending")) {
			const paid = await updateShareStatus(
				TEST_HOUSEHOLD_ID,
				share.id,
				"paid",
				{
					id: share.participant.id.replace("participant_", "user_"),
					participantId: share.participant.id,
				},
				bindings.database,
				NOW,
			);
			expect(paid.ok && paid.val.kind).toBe("updated");
		}

		const combined = await listExpenses(
			{ kind: "kind-groceries", payer: "participant_camila", pending: true, q: " compra " },
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(combined.ok && combined.val.expenses.map((expense) => expense.name)).toEqual([
			"Mercado",
		]);
		const settled = await listExpenses(
			{ pending: false },
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(settled.ok && settled.val.expenses.map((expense) => expense.name)).toEqual(["Verduras"]);
		const personal = await listExpenses(
			{ payer: "participant_camila", pending: "mine", q: "mercado" },
			{
				currentParticipantId: "participant_alvaro",
				database: bindings.database,
				householdId: TEST_HOUSEHOLD_ID,
			},
		);
		expect(personal.ok && personal.val.expenses.map((expense) => expense.name)).toEqual([
			"Mercado",
		]);
		const missingIdentity = await listExpenses(
			{ pending: "mine" },
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(missingIdentity.err).toBe(true);
		const firstPage = await listExpenses(
			{ page: 1, pageSize: 2 },
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		const secondPage = await listExpenses(
			{ page: 2, pageSize: 2 },
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(firstPage.ok && firstPage.val.expenses.map((expense) => expense.name)).toEqual([
			"Pan",
			"Mercado",
		]);
		expect(secondPage.ok && secondPage.val.expenses.map((expense) => expense.name)).toEqual([
			"Verduras",
		]);
		const alvaroMarketShare = created[1].shares.find(
			(share) => share.participant.id === "participant_alvaro",
		);
		if (!alvaroMarketShare) throw new Error("Alvaro share fixture is missing");
		await updateShareStatus(
			TEST_HOUSEHOLD_ID,
			alvaroMarketShare.id,
			"paid",
			{ id: "user_alvaro", participantId: "participant_alvaro" },
			bindings.database,
			NOW,
		);
		const personalAfterPayment = await listExpenses(
			{ pending: "mine" },
			{
				currentParticipantId: "participant_alvaro",
				database: bindings.database,
				householdId: TEST_HOUSEHOLD_ID,
			},
		);
		expect(personalAfterPayment.ok && personalAfterPayment.val.expenses).toEqual([]);

		await softDeleteExpense(
			TEST_HOUSEHOLD_ID,
			created[2].id,
			"user_alvaro",
			bindings.database,
			NOW,
		);
		const active = await listExpenses(
			{},
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(active.ok && active.val.expenses.map((expense) => expense.name)).toEqual([
			"Mercado",
			"Verduras",
		]);
	});
});
