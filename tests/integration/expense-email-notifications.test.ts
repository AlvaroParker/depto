import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issueEmailVerificationLink, verifyEmailWithLink } from "@/lib/db/account-links";
import { createExpense } from "@/lib/db/expenses";
import { findExpenseNotificationRecipients } from "@/lib/db/participants";
import { changeOwnEmail } from "@/lib/db/users";
import { createExpenseForActor } from "@/lib/services/expenses";
import { hashPassword } from "@/lib/util/password";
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

	it("only mails the current verified address, including after a change", async () => {
		const { database } = bindings;
		const id = "user-camila";
		const currentPassword = crypto.randomUUID();
		await database
			.prepare("UPDATE app_users SET password_hash=? WHERE id=?")
			.bind(await hashPassword(currentPassword), id)
			.run();
		const verify = async () => {
			const issued = (await issueEmailVerificationLink(id, database)).unwrap();
			if (issued.kind !== "issued") throw new Error(issued.kind);
			expect((await verifyEmailWithLink(issued.link.token, database)).unwrap()).not.toBeNull();
		};
		const delivered: string[] = [];
		const publish = async () => {
			const result = await createExpenseForActor(
				{
					name: "Compra",
					amountMinor: 500,
					currency: "CLP",
					expenseDate: "2026-07-11",
					kindId: "kind-other",
					paidByParticipantId: "participant_alvaro",
					participantIds: ["participant_camila"],
				},
				{ householdId: TEST_HOUSEHOLD_ID, displayName: "Creator", userId: "user-creator" },
				{
					database,
					email: {
						apiKey: "fixture",
						appBaseUrl: "https://expenses.example",
						from: "avisos@example.test",
						fetcher: async (_, init) => {
							for (const message of JSON.parse(String(init?.body))) delivered.push(...message.to);
							return new Response(null, { status: 200 });
						},
					},
				},
			);
			if (result.kind !== "created") throw new Error(result.kind);
			return result.notification;
		};

		expect(await publish()).toBe("skipped");
		await verify();
		expect(await publish()).toBe("sent");
		const email = "nueva@example.test";
		expect((await changeOwnEmail(id, { currentPassword, email }, database)).unwrap()).toBe(
			"changed",
		);
		expect(await publish()).toBe("skipped");
		await verify();
		expect(await publish()).toBe("sent");
		expect(delivered).toEqual(["camila@example.com", email]);
	});

	it("returns only verified share recipients, excluding an external payer", async () => {
		await bindings.database
			.prepare("UPDATE app_users SET verified_email=email WHERE email IS NOT NULL")
			.run();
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
