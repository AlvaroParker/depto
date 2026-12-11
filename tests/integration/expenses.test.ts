import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense, findExpenseById, listExpenses } from "@/lib/db/expenses";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-09T15:30:00.000Z");

describe("expense persistence", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
		await insertTestUser(bindings.database, {
			displayName: "Alvaro",
			id: "user_alvaro",
			participantId: "participant_alvaro",
			username: "alvaro",
		});
	});

	afterEach(async () => bindings.dispose());

	it("atomically creates the expense and exactly ordered shares", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				kindId: "kind-other",
				description: "Compra semanal",
				expenseDate: "2026-07-08",
				name: "Supermercado",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);

		expect(result.ok).toBe(true);
		if (result.err) return;
		expect(result.val.shares.map((share) => share.shareAmountMinor)).toEqual([3_334, 3_333, 3_333]);
		expect(result.val.shares.map((share) => share.status)).toEqual([
			"settled",
			"pending",
			"pending",
		]);
		expect(result.val.shares.map((share) => share.paidToParticipantId)).toEqual([
			null,
			"participant_alvaro",
			"participant_alvaro",
		]);
	});

	it("creates equal shares only for recipients when an active payer is outside the split", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-08",
				kindId: "kind-other",
				name: "Regalo compartido",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);

		expect(result.ok).toBe(true);
		if (result.err) return;
		expect(result.val.payer.id).toBe("participant_alvaro");
		expect(
			result.val.shares.map((share) => ({
				amount: share.shareAmountMinor,
				participantId: share.participant.id,
				paidToParticipantId: share.paidToParticipantId,
				status: share.status,
			})),
		).toEqual([
			{
				amount: 5_000,
				participantId: "participant_camila",
				paidToParticipantId: "participant_alvaro",
				status: "pending",
			},
			{
				amount: 5_000,
				participantId: "participant_trinidad",
				paidToParticipantId: "participant_alvaro",
				status: "pending",
			},
		]);
	});

	it("creates selected non-payer shares as already paid with creator audit data", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-08",
				initialPaidParticipantIds: ["participant_camila", "participant_trinidad"],
				kindId: "kind-other",
				name: "Supermercado reembolsado",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);

		expect(result.ok).toBe(true);
		if (result.err) return;
		expect(result.val.shares).toMatchObject([
			{
				markedByUserId: null,
				paidAt: null,
				paidToParticipantId: null,
				status: "settled",
			},
			{
				markedByUserId: "user_alvaro",
				paidAt: NOW.toISOString(),
				paidToParticipantId: "participant_alvaro",
				paymentProof: null,
				status: "paid",
			},
			{
				markedByUserId: "user_alvaro",
				paidAt: NOW.toISOString(),
				paidToParticipantId: "participant_alvaro",
				paymentProof: null,
				status: "paid",
			},
		]);
	});

	it("writes nothing for an invalid initial paid selection", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 1_000,
				currency: "CLP",
				expenseDate: "2026-07-09",
				initialPaidParticipantIds: ["participant_unknown"],
				kindId: "kind-other",
				name: "Inválido",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);

		expect(result.err).toBe(true);
		const expenseCount = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM expenses")
			.first<{ count: number }>();
		const shareCount = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM expense_shares")
			.first<{ count: number }>();
		expect(expenseCount?.count).toBe(0);
		expect(shareCount?.count).toBe(0);
	});

	it("splits only among selected participants and keeps old shares when a user is added", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-08",
				name: "Compra de dos",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (result.err) throw result.val;
		expect(result.val.shares.map((share) => share.participant.id)).toEqual([
			"participant_alvaro",
			"participant_camila",
		]);
		expect(result.val.shares.map((share) => share.shareAmountMinor)).toEqual([5_000, 5_000]);

		await bindings.database
			.prepare(
				"INSERT INTO participants (id, name, slug, sort_order, active, created_at, updated_at, household_id) VALUES ('participant_new', 'Nueva', 'nueva', 4, 1, ?, ?, ?)",
			)
			.bind(NOW.toISOString(), NOW.toISOString(), TEST_HOUSEHOLD_ID)
			.run();
		const unchanged = await findExpenseById(TEST_HOUSEHOLD_ID, result.val.id, bindings.database);
		expect(unchanged.ok && unchanged.val?.shares).toHaveLength(2);
	});

	it("lists and reads complete active expense information newest first", async () => {
		const older = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 30_000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-01",
				name: "Internet",
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		const newer = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 4_500,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-09",
				name: "Pan",
				paidByParticipantId: "participant_trinidad",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			new Date(NOW.getTime() + 1_000),
		);
		expect(older.ok && newer.ok).toBe(true);
		if (older.err || newer.err) return;

		const page = await listExpenses(
			{},
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(page.ok).toBe(true);
		if (page.err) return;
		expect(page.val.total).toBe(2);
		expect(page.val.expenses.map((expense) => expense.name)).toEqual(["Pan", "Internet"]);
		expect(page.val.expenses.every((expense) => expense.shares.length === 3)).toBe(true);

		const detail = await findExpenseById(TEST_HOUSEHOLD_ID, older.val.id, bindings.database);
		expect(detail.ok && detail.val?.name).toBe("Internet");
		expect(detail.ok && detail.val?.createdByUserId).toBe("user_alvaro");
	});

	it("writes nothing when the payer is not an active participant", async () => {
		const result = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 1_000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-09",
				name: "Inválido",
				paidByParticipantId: "participant_unknown",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		expect(result.err).toBe(true);
		const expenseCount = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM expenses")
			.first<{ count: number }>();
		const shareCount = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM expense_shares")
			.first<{ count: number }>();
		expect(expenseCount?.count).toBe(0);
		expect(shareCount?.count).toBe(0);
	});
});
