import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachExpenseReceipt, findExpenseReceipt } from "@/lib/db/receipts";
import { createExpense } from "@/lib/db/expenses";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-09T19:00:00.000Z");

const actor = {
	householdId: TEST_HOUSEHOLD_ID,
	userId: "user_alvaro",
	participantId: "participant_alvaro",
};

describe("private receipt persistence", () => {
	let bindings: TestBindings;
	beforeEach(async () => {
		bindings = await createTestBindings();
		await insertTestUser(bindings.database, {
			displayName: "Alvaro",
			id: "user_alvaro",
			participantId: "participant_alvaro",
		});
	});
	afterEach(async () => bindings.dispose());

	it("stores the body in R2 and associates only opaque metadata in D1", async () => {
		const expense = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 3000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-09",
				name: "Boleta",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (expense.err) throw new Error("fixture failed");
		const objectKey = `receipts/${expense.val.id}/opaque.pdf`;
		await bindings.receipts.put(objectKey, new TextEncoder().encode("private-pdf"), {
			httpMetadata: { contentType: "application/pdf" },
		});
		const attached = await attachExpenseReceipt(
			actor,
			expense.val.id,
			{ contentType: "application/pdf", filename: "boleta.pdf", objectKey, sizeBytes: 11 },
			bindings.database,
			NOW,
		);
		expect(attached.ok && attached.val.attached).toBe(true);
		const metadata = await findExpenseReceipt(TEST_HOUSEHOLD_ID, expense.val.id, bindings.database);
		expect(metadata.ok && metadata.val).toMatchObject({ filename: "boleta.pdf", objectKey });
		const stored = await bindings.receipts.get(objectKey);
		expect(await stored?.text()).toBe("private-pdf");
	});

	it("does not associate metadata with an unknown expense", async () => {
		const result = await attachExpenseReceipt(
			actor,
			"missing",
			{ contentType: "image/png", filename: "x.png", objectKey: "receipts/x.png", sizeBytes: 1 },
			bindings.database,
			NOW,
		);
		expect(result.ok && result.val.attached).toBe(false);
	});
});
