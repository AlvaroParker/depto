import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import { createExpense, findExpenseById, softDeleteExpense } from "@/lib/db/expenses";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const [ana, beto, caro] = ["alvaro", "camila", "trinidad"].map((name) => ({
	householdId,
	userId: "user_" + name,
	participantId: "participant_" + name,
}));

describe("household settlement simulation", () => {
	let bindings: TestBindings;
	let db: D1Database;
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const { userId, participantId } of [ana, beto, caro]) {
			await insertTestUser(db, { id: userId, participantId });
		}
	});
	afterEach(async () => bindings.dispose());

	const read = async (actor = ana) => (await getSettlementSimulation(actor, db)).unwrap();
	async function owe(debtor: typeof ana, creditor: typeof ana, amount: number) {
		return (
			await createExpense(
				householdId,
				{
					name: "Luz",
					expenseDate: "2026-10-05",
					currency: "CLP",
					amountMinor: amount * 2,
					kindId: "kind-other",
					paidByParticipantId: creditor.participantId,
					participantIds: [debtor.participantId, creditor.participantId],
				},
				creditor.userId,
				db,
			)
		).unwrap().id;
	}

	it("keeps the two original debts after simulating a redirected payment on a partial balance", async () => {
		const first = await owe(ana, beto, 5000);
		const second = await owe(beto, caro, 3000);
		await recordReimbursement(
			{
				amountMinor: 2000,
				paidToParticipantId: beto.participantId,
				idempotencyKey: "partial",
				expenseIds: [first],
			},
			ana,
			"partial",
			null,
			db,
		);
		const result = (await read())!;
		expect(result.plan?.transfers).toMatchObject([
			{
				debtorId: ana.participantId,
				creditorId: caro.participantId,
				amountMinor: 3000,
				paths: [
					{
						shareIds: [first, second].map(
							(id) => result.debts.find((d) => d.expenseId === id)!.shareId,
						),
						requiredAgreementParticipantIds: [
							ana.participantId,
							beto.participantId,
							caro.participantId,
						],
					},
				],
			},
		]);
		const summary = (
			await getDashboardSummary({
				currentParticipantId: beto.participantId,
				householdId,
				database: db,
			})
		).unwrap();
		expect(summary).toMatchObject({ amountDueToMeMinor: 3000, amountOwedMinor: 3000 });
		expect(
			(
				await findDebtBreakdown(
					{
						householdId,
						callerParticipantId: ana.participantId,
						counterpartyId: beto.participantId,
						direction: "owed_by_caller",
						page: 1,
						pageSize: 10,
					},
					db,
				)
			).unwrap().totalAmountMinor,
		).toBe(3000);
	});

	it.each(["credit", "cancel", "archive"] as const)(
		"keeps %s separate from old debt and counts applied credit once",
		async (decision) => {
			const old = await owe(ana, beto, 4500);
			const id = await owe(ana, beto, 3000);
			await recordReimbursement(
				{
					amountMinor: 3000,
					paidToParticipantId: beto.participantId,
					expenseIds: [id],
					idempotencyKey: "original",
				},
				ana,
				"paid",
				null,
				db,
			);
			if (decision === "archive") {
				await db
					.prepare("UPDATE expenses SET deleted_at=datetime('now') WHERE id=?")
					.bind(id)
					.run();
				await db
					.prepare(
						`INSERT INTO payment_decisions(allocation_id,decision,decided_at)
				SELECT id,'archive',datetime('now') FROM reimbursement_allocations WHERE expense_id=?`,
					)
					.bind(id)
					.run();
			} else {
				const version = (await findExpenseById(householdId, id, db)).unwrap()!.version;
				expect(
					(
						await softDeleteExpense(householdId, id, beto.userId, db, undefined, version, decision)
					).unwrap().kind,
				).toBe("deleted");
			}
			const next = await owe(ana, beto, 1200);
			const result = (await read())!;
			expect(result.credits).toEqual(
				decision === "credit" ? [{ creditorId: beto.participantId, amountMinor: 1800 }] : [],
			);
			expect(result.plan?.transfers.map((t) => t.amountMinor)).toEqual([
				decision === "credit" ? 4500 : 5700,
			]);
			expect(result.debts.map((d) => d.expenseId).sort()).toEqual(
				decision === "credit" ? [old] : [old, next].sort(),
			);
			expect((await read(caro))?.credits).toEqual([]);
		},
	);

	it("uses only the selected membership and checks it again when reading", async () => {
		await owe(ana, beto, 1000);
		await insertTestHousehold(db, "second", "Otra casa", "second-");
		const other = { ...ana, householdId: "second", participantId: "another" };
		await db.batch([prepareTestMembership(db, other)]);
		expect((await read(other))?.debts).toEqual([]);
		expect(await read({ ...ana, participantId: beto.participantId })).toBeNull();
		await db.prepare("UPDATE participants SET active=0 WHERE id=?").bind(ana.participantId).run();
		expect(await read()).toBeNull();
		expect(await read(beto)).toMatchObject({ plan: null, problems: ["membership"] });
		await db
			.prepare("UPDATE app_users SET disabled_at=datetime('now') WHERE id=?")
			.bind(caro.userId)
			.run();
		expect(await read(caro)).toBeNull();
	});

	it("withholds the whole plan when a pending share has a different currency or a disputed creditor", async () => {
		const id = await owe(ana, beto, 1400);
		await owe(beto, caro, 1400);
		await db.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(id).run();
		expect(await read()).toMatchObject({ plan: null, problems: ["currency"] });
		await db
			.prepare("UPDATE expenses SET currency='CLP', paid_by_participant_id=? WHERE id=?")
			.bind(caro.participantId, id)
			.run();
		expect(await read()).toMatchObject({ plan: null, problems: ["creditor"] });
	});
});
