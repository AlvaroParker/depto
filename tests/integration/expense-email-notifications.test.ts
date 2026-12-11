import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense } from "@/lib/db/expenses";
import { findExpenseNotificationRecipients } from "@/lib/db/participants";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

describe("expense email recipients", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
		await insertTestUser(bindings.database, {
			displayName: "Creator",
			id: "user-creator",
			participantId: "participant_creator",
			role: "admin",
			username: "creator",
		});
		await insertTestUser(bindings.database, {
			email: "alvaro@example.com",
			id: "user-alvaro",
			participantId: "participant_alvaro",
		});
		await insertTestUser(bindings.database, {
			email: "camila@example.com",
			id: "user-camila",
			participantId: "participant_camila",
		});
	});

	afterEach(async () => bindings.dispose());

	it("returns only share recipients with configured emails, excluding an external payer", async () => {
		const kind = await bindings.database
			.prepare("SELECT id FROM expense_kinds WHERE household_id = ? ORDER BY sort_order LIMIT 1")
			.bind(TEST_HOUSEHOLD_ID)
			.first<{ id: string }>();
		if (!kind) throw new Error("Missing expense kind fixture.");
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_001,
				currency: "CLP",
				description: null,
				expenseDate: "2026-07-11",
				kindId: kind.id,
				name: "Compra",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila", "participant_trinidad"],
			},
			"user-creator",
			bindings.database,
		);
		if (created.err) throw created.val;

		const recipients = await findExpenseNotificationRecipients(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			bindings.database,
		);
		expect(recipients.ok && recipients.val).toEqual([
			{
				email: "camila@example.com",
				name: "Camila",
				participantId: "participant_camila",
				shareAmountMinor: 5_001,
			},
		]);
	});
});
