import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense } from "@/lib/db/expenses";
import {
	getTelegramBalance,
	getTelegramDebtBreakdown,
	getTelegramExpense,
	getTelegramExpenseContext,
	listTelegramExpenses,
	type TelegramConversationServiceDependencies,
} from "@/lib/telegram/conversation-service";
import type { ExpenseDetail } from "@/lib/types/expense";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-08-31T12:00:00.000Z");
const actorRequest = { telegramUserId: "111111", version: 1 } as const;

describe("Telegram conversation read service", () => {
	let bindings: TestBindings;
	let dependencies: TelegramConversationServiceDependencies;
	let expenses: {
		actorAsParticipant: ExpenseDetail;
		actorAsPayer: ExpenseDetail;
		otherActorExpense: ExpenseDetail;
		unrelated: ExpenseDetail;
	};

	beforeEach(async () => {
		bindings = await createTestBindings();
		dependencies = { database: bindings.database };
		await insertTestUser(bindings.database, {
			displayName: "Alvaro",
			id: "user_alvaro",
			participantId: "participant_alvaro",
			telegramUserId: "111111",
			username: "alvaro",
		});
		await insertTestUser(bindings.database, {
			displayName: "Camila",
			id: "user_camila",
			participantId: "participant_camila",
			telegramUserId: "222222",
			username: "camila",
		});

		async function expense(
			input: Parameters<typeof createExpense>[1],
			createdAtOffset: number,
		): Promise<ExpenseDetail> {
			const created = await createExpense(
				TEST_HOUSEHOLD_ID,
				input,
				"user_alvaro",
				bindings.database,
				new Date(NOW.getTime() + createdAtOffset),
			);
			if (created.err) throw new Error("Could not create the Telegram read fixture.");
			return created.val;
		}

		expenses = {
			actorAsPayer: await expense(
				{
					amountMinor: 9_000,
					currency: "CLP",
					description: "Cuenta compartida",
					expenseDate: "2026-08-30",
					kindId: "kind-gas",
					name: "Gas hogar",
					paidByParticipantId: "participant_alvaro",
					participantIds: ["participant_camila", "participant_trinidad"],
				},
				1_000,
			),
			actorAsParticipant: await expense(
				{
					amountMinor: 6_000,
					currency: "CLP",
					description: "Compra semanal",
					expenseDate: "2026-08-31",
					kindId: "kind-groceries",
					name: "Mercado semanal",
					paidByParticipantId: "participant_camila",
					participantIds: ["participant_alvaro", "participant_camila"],
				},
				2_000,
			),
			unrelated: await expense(
				{
					amountMinor: 3_000,
					currency: "CLP",
					expenseDate: "2026-09-01",
					kindId: "kind-food",
					name: "Pan ajeno",
					paidByParticipantId: "participant_camila",
					participantIds: ["participant_camila"],
				},
				3_000,
			),
			otherActorExpense: await expense(
				{
					amountMinor: 12_000,
					currency: "CLP",
					expenseDate: "2026-08-29",
					kindId: "kind-internet",
					name: "Internet hogar",
					paidByParticipantId: "participant_trinidad",
					participantIds: ["participant_alvaro", "participant_trinidad"],
				},
				4_000,
			),
		};
	});

	afterEach(async () => bindings.dispose());

	it("returns active reference data and current upload constraints for the caller", async () => {
		const result = await getTelegramExpenseContext(actorRequest, dependencies);

		expect(result).toMatchObject({
			data: {
				caller: {
					displayName: "Alvaro",
					participant: { id: "participant_alvaro", name: "Alvaro", slug: "alvaro" },
				},
				currencies: ["CLP"],
				household: { id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
				fileLimits: {
					paymentProofs: {
						contentTypes: ["image/jpeg", "image/png", "image/webp"],
						maxBytes: 10_485_760,
					},
					receipts: {
						contentTypes: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
						maxBytes: 10_485_760,
					},
				},
				splitModes: ["equal", "custom"],
			},
			kind: "ok",
			version: 1,
		});
		if (result.kind !== "ok") throw new Error("Expected Telegram context.");
		expect(result.data.participants.map(({ id }) => id)).toEqual([
			"participant_alvaro",
			"participant_camila",
			"participant_trinidad",
		]);
		expect(result.data.categories[0]).toEqual({
			id: "kind-rent",
			name: "Arriendo",
			sortOrder: 1,
		});
		expect(result.data.categories.at(-1)).toEqual({
			id: "kind-other",
			name: "Otros",
			sortOrder: 17,
		});
	});

	it("maps the actor's personal balance and excludes unrelated recent expenses", async () => {
		const result = await getTelegramBalance(actorRequest, dependencies);

		expect(result).toMatchObject({
			data: {
				amountDueToMeMinor: 9_000,
				amountOwedMinor: 9_000,
				currency: "CLP",
				dueToMeExpenseCount: 1,
				expectedSpendMinor: 9_000,
				owedExpenseCount: 2,
				participantId: "participant_alvaro",
				spentSoFarMinor: 9_000,
			},
			kind: "ok",
			version: 1,
		});
		if (result.kind !== "ok") throw new Error("Expected Telegram balance.");
		expect(result.data.recentExpenses.map(({ name }) => name)).toEqual([
			"Mercado semanal",
			"Gas hogar",
			"Internet hogar",
		]);
		expect(
			result.data.debtsByParticipant.map((debt) => ({
				due: debt.amountDueToMeMinor,
				name: debt.participant.name,
				owed: debt.amountOwedMinor,
			})),
		).toEqual([
			{ due: 4_500, name: "Trinidad", owed: 6_000 },
			{ due: 4_500, name: "Camila", owed: 3_000 },
		]);
	});

	it("returns exact directional debt contributions without netting reciprocal balances", async () => {
		const dueToCaller = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_trinidad",
				direction: "due_to_caller",
				page: 1,
				pageSize: 10,
			},
			dependencies,
		);
		const owedByCaller = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_trinidad",
				direction: "owed_by_caller",
				page: 1,
				pageSize: 10,
			},
			dependencies,
		);

		expect(dueToCaller).toEqual({
			data: {
				counterparty: {
					id: "participant_trinidad",
					name: "Trinidad",
					slug: "trinidad",
					sortOrder: 3,
				},
				currency: "CLP",
				direction: "due_to_caller",
				expenses: [
					{
						expenseDate: "2026-08-30",
						id: expenses.actorAsPayer.id,
						name: "Gas hogar",
						shareAmountMinor: 4_500,
					},
				],
				hasMore: false,
				page: 1,
				pageSize: 10,
				totalAmountMinor: 4_500,
				totalExpenseCount: 1,
			},
			kind: "ok",
			version: 1,
		});
		expect(owedByCaller).toMatchObject({
			data: {
				counterparty: { id: "participant_trinidad", name: "Trinidad" },
				direction: "owed_by_caller",
				expenses: [
					{
						expenseDate: "2026-08-29",
						id: expenses.otherActorExpense.id,
						name: "Internet hogar",
						shareAmountMinor: 6_000,
					},
				],
				totalAmountMinor: 6_000,
				totalExpenseCount: 1,
			},
			kind: "ok",
			version: 1,
		});
	});

	it("keeps every outgoing balance row aligned with its expense breakdown", async () => {
		const balance = await getTelegramBalance(actorRequest, dependencies);
		if (balance.kind !== "ok") throw new Error("Expected Telegram balance.");
		const outgoing = balance.data.debtsByParticipant.filter(
			({ amountOwedMinor }) => amountOwedMinor > 0,
		);

		expect(
			outgoing.map(({ amountOwedMinor, participant }) => ({
				amountOwedMinor,
				name: participant.name,
			})),
		).toEqual([
			{ amountOwedMinor: 6_000, name: "Trinidad" },
			{ amountOwedMinor: 3_000, name: "Camila" },
		]);

		const breakdowns = await Promise.all(
			outgoing.map(async (debt) => ({
				debt,
				result: await getTelegramDebtBreakdown(
					{
						...actorRequest,
						counterpartyId: debt.participant.id,
						direction: "owed_by_caller",
						page: 1,
						pageSize: 10,
					},
					dependencies,
				),
			})),
		);
		for (const { debt, result } of breakdowns) {
			expect(result).toMatchObject({
				data: {
					counterparty: { id: debt.participant.id },
					direction: "owed_by_caller",
					totalAmountMinor: debt.amountOwedMinor,
					totalExpenseCount: debt.amountOwedExpenseCount,
				},
				kind: "ok",
				version: 1,
			});
		}
		expect(
			breakdowns.map(({ result }) =>
				result.kind === "ok" ? result.data.expenses.map(({ name }) => name) : [],
			),
		).toEqual([["Internet hogar"], ["Mercado semanal"]]);
	});

	it("paginates debt contributions while keeping the aggregate independent of the page", async () => {
		for (const [name, amountMinor, expenseDate, offset] of [
			["Agua", 1_000, "2026-09-01", 5_000],
			["Luz", 2_000, "2026-09-02", 6_000],
		] as const) {
			const created = await createExpense(
				TEST_HOUSEHOLD_ID,
				{
					amountMinor,
					currency: "CLP",
					expenseDate,
					kindId: "kind-water",
					name,
					paidByParticipantId: "participant_alvaro",
					participantIds: ["participant_trinidad"],
				},
				"user_alvaro",
				bindings.database,
				new Date(NOW.getTime() + offset),
			);
			if (created.err) throw new Error("Could not create a debt pagination fixture.");
		}

		const firstPage = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_trinidad",
				direction: "due_to_caller",
				page: 1,
				pageSize: 2,
			},
			dependencies,
		);
		const secondPage = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_trinidad",
				direction: "due_to_caller",
				page: 2,
				pageSize: 2,
			},
			dependencies,
		);

		expect(firstPage).toMatchObject({
			data: {
				expenses: [{ name: "Luz" }, { name: "Agua" }],
				hasMore: true,
				page: 1,
				pageSize: 2,
				totalAmountMinor: 7_500,
				totalExpenseCount: 3,
			},
			kind: "ok",
		});
		expect(secondPage).toMatchObject({
			data: {
				expenses: [{ name: "Gas hogar" }],
				hasMore: false,
				page: 2,
				pageSize: 2,
				totalAmountMinor: 7_500,
				totalExpenseCount: 3,
			},
			kind: "ok",
		});
	});

	it("excludes paid, deleted, zero, and unrelated shares from debt totals", async () => {
		const paid = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 2_000,
				currency: "CLP",
				expenseDate: "2026-09-01",
				kindId: "kind-water",
				name: "Paid water",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			new Date(NOW.getTime() + 7_000),
		);
		const deleted = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 3_000,
				currency: "CLP",
				expenseDate: "2026-09-02",
				kindId: "kind-electricity",
				name: "Deleted electricity",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			new Date(NOW.getTime() + 8_000),
		);
		const zero = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 1_000,
				currency: "CLP",
				expenseDate: "2026-09-03",
				kindId: "kind-food",
				name: "Zero Trinidad share",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila", "participant_trinidad"],
				shareAllocations: [
					{ participantId: "participant_camila", shareAmountMinor: 1_000 },
					{ participantId: "participant_trinidad", shareAmountMinor: 0 },
				],
				splitMode: "custom",
			},
			"user_alvaro",
			bindings.database,
			new Date(NOW.getTime() + 9_000),
		);
		if (paid.err || deleted.err || zero.err) {
			throw new Error("Could not create excluded debt fixtures.");
		}
		await bindings.database.batch([
			bindings.database
				.prepare(
					`UPDATE expense_shares
					 SET status = 'paid', paid_at = ?, marked_by_user_id = ?, updated_at = ?
					 WHERE expense_id = ? AND participant_id = 'participant_trinidad'`,
				)
				.bind(NOW.toISOString(), "user_alvaro", NOW.toISOString(), paid.val.id),
			bindings.database
				.prepare("UPDATE expenses SET deleted_at = ?, updated_at = ? WHERE id = ?")
				.bind(NOW.toISOString(), NOW.toISOString(), deleted.val.id),
		]);

		const result = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_trinidad",
				direction: "due_to_caller",
				page: 1,
				pageSize: 10,
			},
			dependencies,
		);

		expect(result).toMatchObject({
			data: {
				expenses: [{ name: "Gas hogar" }],
				totalAmountMinor: 4_500,
				totalExpenseCount: 1,
			},
			kind: "ok",
		});
	});

	it("returns zero for a valid counterparty without debt and conceals unknown counterparties", async () => {
		await bindings.database
			.prepare(
				`INSERT INTO participants
				 (id, name, slug, sort_order, active, created_at, updated_at, household_id)
				 VALUES ('participant_nobody', 'Nobody', 'nobody', 4, 1, ?, ?, ?)`,
			)
			.bind(NOW.toISOString(), NOW.toISOString(), TEST_HOUSEHOLD_ID)
			.run();
		const zero = await getTelegramDebtBreakdown(
			{
				...actorRequest,
				counterpartyId: "participant_nobody",
				direction: "due_to_caller",
				page: 1,
				pageSize: 10,
			},
			dependencies,
		);
		expect(zero).toMatchObject({
			data: {
				expenses: [],
				hasMore: false,
				totalAmountMinor: 0,
				totalExpenseCount: 0,
			},
			kind: "ok",
		});
		expect(
			await getTelegramDebtBreakdown(
				{
					...actorRequest,
					counterpartyId: "participant_unknown",
					direction: "due_to_caller",
					page: 1,
					pageSize: 10,
				},
				dependencies,
			),
		).toEqual({ kind: "not_found", version: 1 });
		expect(
			await getTelegramDebtBreakdown(
				{
					...actorRequest,
					counterpartyId: "participant_alvaro",
					direction: "due_to_caller",
					page: 1,
					pageSize: 10,
				},
				dependencies,
			),
		).toEqual({ kind: "invalid_request", version: 1 });
	});

	it("paginates and filters only expenses involving the resolved actor", async () => {
		const firstPage = await listTelegramExpenses(
			{ ...actorRequest, query: { page: 1, pageSize: 1 } },
			dependencies,
		);
		const secondPage = await listTelegramExpenses(
			{ ...actorRequest, query: { page: 2, pageSize: 1 } },
			dependencies,
		);
		const filtered = await listTelegramExpenses(
			{
				...actorRequest,
				query: {
					kindId: "kind-groceries",
					payerId: "participant_camila",
					pending: "mine",
					q: " semanal ",
				},
			},
			dependencies,
		);

		expect(firstPage).toMatchObject({
			data: { page: 1, pageSize: 1, total: 3 },
			kind: "ok",
			version: 1,
		});
		expect(secondPage).toMatchObject({
			data: { page: 2, pageSize: 1, total: 3 },
			kind: "ok",
			version: 1,
		});
		expect(filtered).toMatchObject({ data: { page: 1, pageSize: 10, total: 1 }, kind: "ok" });
		if (firstPage.kind !== "ok" || secondPage.kind !== "ok" || filtered.kind !== "ok") {
			throw new Error("Expected actor-scoped Telegram pages.");
		}
		expect(firstPage.data.expenses.map(({ name }) => name)).toEqual(["Mercado semanal"]);
		expect(secondPage.data.expenses.map(({ name }) => name)).toEqual(["Gas hogar"]);
		expect(filtered.data.expenses.map(({ name }) => name)).toEqual(["Mercado semanal"]);
		expect(firstPage.data.expenses.some(({ id }) => id === expenses.unrelated.id)).toBe(false);
	});

	it("returns detail to a payer or share participant without internal account metadata", async () => {
		const payerResult = await getTelegramExpense(
			{ ...actorRequest, expenseId: expenses.actorAsPayer.id },
			dependencies,
		);
		const participantResult = await getTelegramExpense(
			{ ...actorRequest, expenseId: expenses.actorAsParticipant.id },
			dependencies,
		);

		expect(payerResult).toMatchObject({
			data: {
				amountMinor: 9_000,
				currency: "CLP",
				name: "Gas hogar",
				payer: { id: "participant_alvaro", slug: "alvaro", sortOrder: 1 },
				receipt: null,
				shares: [
					{ participant: { id: "participant_camila" }, shareAmountMinor: 4_500 },
					{ participant: { id: "participant_trinidad" }, shareAmountMinor: 4_500 },
				],
			},
			kind: "ok",
			version: 1,
		});
		expect(participantResult).toMatchObject({
			data: { id: expenses.actorAsParticipant.id, name: "Mercado semanal" },
			kind: "ok",
		});
		if (payerResult.kind !== "ok") throw new Error("Expected expense detail.");
		expect(payerResult.data).not.toHaveProperty("createdByUserId");
		expect(payerResult.data.shares[0]).not.toHaveProperty("paymentProof");
	});

	it("conceals unrelated and missing expenses with the same not-found result", async () => {
		expect(
			await getTelegramExpense({ ...actorRequest, expenseId: expenses.unrelated.id }, dependencies),
		).toEqual({ kind: "not_found", version: 1 });
		expect(
			await getTelegramExpense(
				{ ...actorRequest, expenseId: "expense-that-does-not-exist" },
				dependencies,
			),
		).toEqual({ kind: "not_found", version: 1 });
	});

	it("revalidates unknown and disabled Telegram accounts on every read", async () => {
		expect(
			await getTelegramExpenseContext({ telegramUserId: "999999", version: 1 }, dependencies),
		).toEqual({ kind: "unauthorized", version: 1 });

		await bindings.database
			.prepare("UPDATE participants SET active = 0, left_at = ? WHERE id = 'participant_alvaro'")
			.bind(NOW.toISOString())
			.run();
		expect(await getTelegramExpenseContext(actorRequest, dependencies)).toEqual({
			kind: "unauthorized",
			version: 1,
		});
		expect(
			await getTelegramExpense(
				{ ...actorRequest, expenseId: expenses.actorAsPayer.id },
				dependencies,
			),
		).toEqual({ kind: "unauthorized", version: 1 });

		await bindings.database
			.prepare("UPDATE participants SET active = 1, left_at = NULL WHERE id = 'participant_alvaro'")
			.run();
		await bindings.database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = 'user_alvaro'")
			.bind(NOW.toISOString())
			.run();

		expect(await getTelegramExpenseContext(actorRequest, dependencies)).toEqual({
			kind: "unauthorized",
			version: 1,
		});
		expect(await getTelegramBalance(actorRequest, dependencies)).toEqual({
			kind: "unauthorized",
			version: 1,
		});
		expect(
			await getTelegramDebtBreakdown(
				{
					...actorRequest,
					counterpartyId: "participant_trinidad",
					direction: "due_to_caller",
					page: 1,
					pageSize: 10,
				},
				dependencies,
			),
		).toEqual({ kind: "unauthorized", version: 1 });
		expect(await listTelegramExpenses({ ...actorRequest, query: {} }, dependencies)).toEqual({
			kind: "unauthorized",
			version: 1,
		});
		expect(
			await getTelegramExpense(
				{ ...actorRequest, expenseId: expenses.actorAsPayer.id },
				dependencies,
			),
		).toEqual({ kind: "unauthorized", version: 1 });
	});

	it("requires a household choice for several memberships and never reads across households", async () => {
		await insertTestHousehold(bindings.database, "household_other", "Otra casa", "other-");
		await prepareTestMembership(bindings.database, {
			householdId: "household_other",
			participantId: "participant_alvaro_other",
			userId: "user_alvaro",
		}).run();

		const households = [
			{ id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
			{ id: "household_other", name: "Otra casa" },
		];
		expect(await getTelegramExpenseContext(actorRequest, dependencies)).toEqual({
			households,
			kind: "household_required",
			version: 1,
		});
		expect(await listTelegramExpenses({ ...actorRequest, query: {} }, dependencies)).toEqual({
			households,
			kind: "household_required",
			version: 1,
		});

		const context = await getTelegramExpenseContext(
			{ ...actorRequest, householdId: TEST_HOUSEHOLD_ID },
			dependencies,
		);
		expect(context).toMatchObject({
			data: {
				caller: { participant: { id: "participant_alvaro" } },
				household: { id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
			},
			kind: "ok",
		});

		const other = { ...actorRequest, householdId: "household_other" };
		expect(await getTelegramExpenseContext(other, dependencies)).toMatchObject({
			data: {
				caller: { participant: { id: "participant_alvaro_other" } },
				household: { id: "household_other", name: "Otra casa" },
			},
			kind: "ok",
		});
		expect(
			await getTelegramExpense({ ...other, expenseId: expenses.actorAsPayer.id }, dependencies),
		).toEqual({ kind: "not_found", version: 1 });
		expect(await listTelegramExpenses({ ...other, query: {} }, dependencies)).toMatchObject({
			data: { expenses: [], total: 0 },
			kind: "ok",
		});
	});

	it("rejects malformed request data before touching the ledger", async () => {
		expect(await getTelegramExpenseContext({}, dependencies)).toEqual({
			kind: "invalid_request",
			version: 1,
		});
		expect(await getTelegramBalance({ ...actorRequest, extra: true }, dependencies)).toEqual({
			kind: "invalid_request",
			version: 1,
		});
		expect(
			await getTelegramDebtBreakdown(
				{
					...actorRequest,
					counterpartyId: "participant_trinidad",
					direction: "due_to_caller",
					page: Number.MAX_SAFE_INTEGER,
					pageSize: 10,
				},
				dependencies,
			),
		).toEqual({ kind: "invalid_request", version: 1 });
		expect(
			await listTelegramExpenses({ ...actorRequest, query: { pageSize: 11 } }, dependencies),
		).toEqual({ kind: "invalid_request", version: 1 });
		expect(await getTelegramExpense({ ...actorRequest, expenseId: "" }, dependencies)).toEqual({
			kind: "invalid_request",
			version: 1,
		});
	});

	it("maps database failures to the stable storage error without throwing", async () => {
		const brokenDependencies = {
			database: {
				prepare() {
					throw new Error("database unavailable");
				},
			} as unknown as D1Database,
		};

		expect(await getTelegramExpenseContext(actorRequest, brokenDependencies)).toEqual({
			kind: "storage_error",
			version: 1,
		});
		expect(await getTelegramBalance(actorRequest, brokenDependencies)).toEqual({
			kind: "storage_error",
			version: 1,
		});
		expect(
			await getTelegramDebtBreakdown(
				{
					...actorRequest,
					counterpartyId: "participant_trinidad",
					direction: "due_to_caller",
					page: 1,
					pageSize: 10,
				},
				brokenDependencies,
			),
		).toEqual({ kind: "storage_error", version: 1 });
		expect(await listTelegramExpenses({ ...actorRequest, query: {} }, brokenDependencies)).toEqual({
			kind: "storage_error",
			version: 1,
		});
		expect(
			await getTelegramExpense(
				{ ...actorRequest, expenseId: expenses.actorAsPayer.id },
				brokenDependencies,
			),
		).toEqual({ kind: "storage_error", version: 1 });
	});
});
