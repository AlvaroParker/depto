import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { getMonthlyStatement, UnsupportedStatementCurrency } from "@/lib/db/monthly-statement";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import {
	applyTransfer,
	previewTransferApplication,
	releaseAllocation,
	voidTransfer,
} from "@/lib/db/transfers";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const member = { householdId: home, participantId: "participant_alvaro", userId: "alvaro" };
const payer = { householdId: home, participantId: "participant_camila", userId: "camila" };
const fields = {
	amountMinor: 20002,
	currency: "CLP" as const,
	expenseDate: "2025-11-30",
	kindId: "kind-other",
	name: "Gas",
	paidByParticipantId: payer.participantId,
	participantIds: [member.participantId, payer.participantId],
};

describe("monthly statements", () => {
	let bindings: TestBindings;
	let db: D1Database;
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const actor of [member, payer])
			await insertTestUser(db, { id: actor.userId, participantId: actor.participantId });
	});
	afterEach(() => bindings.dispose());

	const statement = async (month: string, actor = member) =>
		(await getMonthlyStatement(actor, month, db)).unwrap()!;
	const buy = async () =>
		(await createExpense(home, fields, payer.userId, db, new Date("2025-12-01T01:00Z"))).unwrap();
	async function pay(amountMinor: number) {
		const result = await recordReimbursement(
			{
				amountMinor,
				paidOn: "2025-12-01",
				paidToParticipantId: payer.participantId,
				idempotencyKey: "transfer",
			},
			member,
			"hash",
			null,
			db,
		);
		if (result.kind !== "recorded") throw new Error(result.kind);
		return result.payment.id;
	}

	it("separates purchases, actual payments and today's directional debts across months", async () => {
		const bill = await buy();
		await pay(7000);
		(
			await createExpense(
				home,
				{
					...fields,
					paidByParticipantId: member.participantId,
					participantIds: [payer.participantId],
					expenseDate: "2025-12-02",
					amountMinor: 3001,
				},
				member.userId,
				db,
			)
		).unwrap();
		const november = await statement("2025-11");
		expect(november).toMatchObject({
			consumptionMinor: 10001,
			paidUpfrontMinor: 0,
			cash: [],
			owed: { opening: { amountMinor: 0 }, incurredMinor: 10001, closing: { amountMinor: 10001 } },
		});
		expect(november.counterparties[0].lines[0].applications).toMatchObject([
			{ paidOn: "2025-12-01", amountMinor: 7000 },
		]);
		const december = await statement("2025-12");
		expect(december).toMatchObject({
			consumptionMinor: 0,
			paidUpfrontMinor: 3001,
			owed: { opening: november.owed.closing, appliedMinor: 7000, closing: { amountMinor: 3001 } },
			due: { closing: { amountMinor: 3001 } },
			cash: [
				{ paidOn: "2025-12-01", allocations: [{ expenseId: bill.id, expenseDate: "2025-11-30" }] },
			],
			sent: { datedMinor: 7000 },
		});
		expect(await statement("2025-11", payer)).toMatchObject({
			consumptionMinor: 10001,
			paidUpfrontMinor: 20002,
		});
		expect(await statement("2025-12", payer)).toMatchObject({
			received: { datedMinor: 7000 },
			owed: december.due,
			due: december.owed,
		});
	});

	it("reconciles released, reapplied, held and voided money without creating more cash", async () => {
		const bill = await buy();
		const transferId = await pay(4000);
		const allocationId = (await statement("2025-12")).cash[0].allocations[0].id;
		(
			await releaseAllocation(
				member,
				{ transferId, allocationId },
				db,
				new Date("2026-01-01T02:00Z"),
			)
		).unwrap();
		expect(await statement("2025-12")).toMatchObject({
			owed: { closing: { amountMinor: 10001 } },
			sent: { datedMinor: 4000, unappliedMinor: 4000 },
			adjustments: [{ allocations: [{ id: allocationId, releaseReason: "released" }] }],
		});
		const preview = (await previewTransferApplication(member, { transferId }, db)).unwrap();
		if (preview.kind !== "preview") throw new Error(preview.kind);
		(
			await applyTransfer(
				member,
				{ transferId, confirmationToken: preview.confirmationToken! },
				db,
				new Date("2026-01-02T15:00Z"),
			)
		).unwrap();
		const january = await statement("2026-01");
		expect(january).toMatchObject({
			cash: [],
			owed: { opening: { amountMinor: 10001 }, appliedMinor: 4000, closing: { amountMinor: 6001 } },
		});
		(
			await softDeleteExpense(home, bill.id, payer.userId, db, new Date("2026-01-03T12:00Z"))
		).unwrap();
		expect(await statement("2025-12")).toMatchObject({
			owed: { closing: { amountMinor: 0 } },
			sent: { datedMinor: 4000, heldMinor: 4000, unappliedMinor: 0 },
		});
		expect((await statement("2026-01")).changes).toMatchObject([
			{ action: "deleted", expenseId: bill.id },
		]);
		(await restoreExpense(home, bill.id, payer.userId, false, db)).unwrap();
		expect((await statement("2026-01")).owed).toEqual(january.owed);
		const activeAllocationIds = [january.adjustments[0].allocations[1].id];
		(
			await voidTransfer(
				member,
				{ transferId, activeAllocationIds },
				db,
				new Date("2026-02-03T12:00Z"),
			)
		).unwrap();
		expect((await statement("2025-12")).cash).toEqual([]);
		expect(await statement("2026-02")).toMatchObject({
			adjustments: [{ id: transferId, voidedAt: "2026-02-03T12:00:00.000Z" }],
			owed: { closing: { amountMinor: 10001 } },
			reserved: [],
		});
	});

	it("restates corrected shares once and dates their audit entries in Santiago", async () => {
		const bill = await buy();
		(
			await updateExpense(
				home,
				bill.id,
				{ ...fields, amountMinor: 25000, resetPaidReimbursements: false },
				{
					householdRole: "member",
					source: "session",
					userId: payer.userId,
				},
				db,
				new Date("2026-01-01T01:30:00Z"),
			)
		).unwrap();
		expect((await statement("2025-11")).consumptionMinor).toBe(12500);
		const december = await statement("2025-12");
		expect(december.changes).toContainEqual(
			expect.objectContaining({ action: "expense_updated", beforeMinor: 20002, afterMinor: 25000 }),
		);
		expect(december.owed.opening.amountMinor).toBe(12500);
		expect(december.owed.closing).toEqual(december.owed.opening);
		expect((await statement("2026-01")).changes).toEqual([]);
	});

	it("refuses to report legacy amounts in pesos, including payments held on deleted expenses", async () => {
		const expense = await buy();
		await pay(4000);
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(expense.id).run();
		const unsupported = async (month: string) => {
			const result = await getMonthlyStatement(member, month, db);
			expect(result.err && result.val.cause).toBeInstanceOf(UnsupportedStatementCurrency);
		};
		await unsupported("2025-11");
		await db
			.prepare("UPDATE expenses SET deleted_at = '2026-01-02' WHERE id = ?")
			.bind(expense.id)
			.run();
		await unsupported("2025-12");
	});

	it("retains former counterparties and denies stale, disabled or crossed memberships", async () => {
		await buy();
		await pay(10);
		await insertTestHousehold(db, "cabin", "Sur", "south-");
		const cabin = { ...member, householdId: "cabin", participantId: "south" };
		await prepareTestMembership(db, { ...cabin, role: "admin" }).run();
		expect(await statement("2025-12", cabin)).toMatchObject({
			cash: [],
			counterparties: [],
			changes: [],
			people: [{ id: "south" }],
		});
		expect(await statement("2025-12", { ...member, householdId: "cabin" })).toBeNull();
		await db.prepare("UPDATE participants SET active=0 WHERE id=?").bind(payer.participantId).run();
		expect(await statement("2025-12", payer)).toBeNull();
		expect((await statement("2025-12")).owed.closing.amountMinor).toBe(9991);
		await db
			.prepare("UPDATE app_users SET disabled_at=? WHERE id=?")
			.bind(new Date().toISOString(), member.userId)
			.run();
		expect(await statement("2025-12")).toBeNull();
	});
});
