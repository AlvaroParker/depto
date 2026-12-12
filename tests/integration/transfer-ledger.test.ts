import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database!,
}));

import { getDashboardSummary } from "@/lib/db/dashboard";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import {
	createExpense,
	findExpenseById,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import { payAllActorDebt, previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { attachPaymentProofToShare } from "@/lib/services/files";
import { setActorPaymentStatus } from "@/lib/services/reimbursements";
import type { MemberActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const ANA: MemberActor = {
	householdId: TEST_HOUSEHOLD_ID,
	participantId: "participant_alvaro",
	userId: "user_alvaro",
};
const CREDITOR = "participant_camila";

describe("transfer ledger", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		for (const [id, displayName, participantId] of [
			["user_alvaro", "Alvaro", "participant_alvaro"],
			["user_camila", "Camila", CREDITOR],
		] as const)
			await insertTestUser(database, { displayName, id, participantId });
	});

	afterEach(async () => {
		await expectConsistentLedger();
		await bindings.dispose();
	});

	const fields = (amountMinor: number) => ({
		amountMinor,
		currency: "CLP" as const,
		expenseDate: "2026-07-12",
		kindId: "kind-other",
		name: "Internet",
		paidByParticipantId: CREDITOR,
		participantIds: [ANA.participantId, CREDITOR],
	});

	/** An expense Camila paid, where the actor owes half. */
	async function owe(shareMinor: number, initiallyPaid = false) {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				...fields(shareMinor * 2),
				initialPaidParticipantIds: initiallyPaid ? [ANA.participantId] : [],
			},
			"user_camila",
		);
		return created.unwrap().id;
	}

	const detail = async (id: string) => {
		const expense = (await findExpenseById(TEST_HOUSEHOLD_ID, id)).unwrap()!;
		const share = expense.shares.find(({ participant }) => participant.id === ANA.participantId)!;
		return { expense, share, transfers: expense.reimbursements! };
	};

	const mark = async (id: string, status: "paid" | "pending", expected?: number) =>
		(await setActorPaymentStatus(id, status, ANA, expected)).unwrap();

	const pay = (amountMinor: number, idempotencyKey: string, expenseIds?: string[]) =>
		recordReimbursement(
			{ amountMinor, expenseIds, idempotencyKey, paidToParticipantId: CREDITOR },
			ANA,
			`hash:${amountMinor}`,
			null,
		);

	async function payAll(token?: string) {
		const preview = (await previewActorBulkPayment(CREDITOR, ANA)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		const confirmation = token ?? preview.preview.confirmationToken!;
		await payAllActorDebt(CREDITOR, confirmation, null, ANA);
		return confirmation;
	}

	const owed = async () =>
		(
			await getDashboardSummary({
				currentParticipantId: ANA.participantId,
				database,
				householdId: TEST_HOUSEHOLD_ID,
			})
		).unwrap().amountOwedMinor;

	async function transferTotals() {
		const rows = await database
			.prepare(
				`SELECT r.source, r.amount_minor AS amount, t.applied_minor AS applied, t.held_minor AS held,
				        t.unapplied_minor AS unapplied
				 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
				 ORDER BY r.rowid`,
			)
			.all();
		return rows.results;
	}

	/** Whatever happened in a test, every paid peso is backed by a transfer and never twice. */
	async function expectConsistentLedger() {
		const mismatched = await database
			.prepare("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")
			.all();
		expect(mismatched.results).toEqual([]);
		const overdrawn = await database
			.prepare("SELECT * FROM reimbursement_totals WHERE unapplied_minor < 0")
			.all();
		expect(overdrawn.results).toEqual([]);
	}

	it.each<[string, (id: string) => Promise<unknown>]>([
		["mark", (id) => mark(id, "paid")],
		["bulk", () => payAll()],
		["exact", () => pay(3_000, "exact")],
	])("keeps one %s transfer through reopening and paying again", async (source, settle) => {
		const id = await owe(3_000);
		await settle(id);
		expect(await transferTotals()).toEqual([
			{ amount: 3_000, applied: 3_000, held: 0, source, unapplied: 0 },
		]);

		await mark(id, "pending");
		expect(await owed()).toBe(3_000);
		const breakdown = await findDebtBreakdown({
			callerParticipantId: ANA.participantId,
			counterpartyId: CREDITOR,
			direction: "owed_by_caller",
			householdId: TEST_HOUSEHOLD_ID,
			page: 1,
			pageSize: 25,
		});
		expect(breakdown.unwrap()).toMatchObject({ totalAmountMinor: 3_000, unappliedMinor: 3_000 });
		expect(await transferTotals()).toEqual([
			{ amount: 3_000, applied: 0, held: 0, source, unapplied: 3_000 },
		]);
		expect((await detail(id)).transfers).toMatchObject([
			{ amountMinor: 3_000, releaseReason: "reopened", reversedByUserId: ANA.userId, source },
		]);

		await mark(id, "paid");
		expect(await owed()).toBe(0);
		expect(await transferTotals()).toEqual([
			{ amount: 3_000, applied: 3_000, held: 0, source, unapplied: 0 },
		]);
	});

	it("records shares that a new expense starts with as already paid", async () => {
		const id = await owe(3_000, true);
		expect((await detail(id)).transfers).toMatchObject([
			{ amountMinor: 3_000, debtorId: ANA.participantId, paidOn: null, source: "initial" },
		]);
	});

	it("reopens only what completed a share that other transfers had partly paid", async () => {
		const id = await owe(3_000);
		await pay(1_000, "partial");
		await mark(id, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 1_000, source: "exact" },
			{ amount: 2_000, applied: 2_000, source: "mark" },
		]);

		await mark(id, "pending");
		expect((await detail(id)).share).toMatchObject({
			reimbursedMinor: 1_000,
			remainingMinor: 2_000,
		});

		// Paying part of it again differs from what was reopened, so it is a new transfer. The
		// reopened money stays visible and lowers no debt.
		await pay(500, "second");
		expect(await owed()).toBe(1_500);
		await mark(id, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 1_000, unapplied: 0 },
			{ amount: 2_000, applied: 0, unapplied: 2_000 },
			{ applied: 500, unapplied: 0 },
			{ amount: 1_500, applied: 1_500, source: "mark", unapplied: 0 },
		]);
	});

	it("releases a payment when its expense is corrected, without paying the new amount", async () => {
		const id = await owe(3_000);
		const other = await owe(1_000);
		await pay(4_000, "both");
		const actor = { householdRole: "member", source: "session", userId: "user_camila" } as const;
		const update = { ...fields(10_000), resetPaidReimbursements: true };
		(await updateExpense(TEST_HOUSEHOLD_ID, id, update, actor)).unwrap();

		expect(await owed()).toBe(5_000);
		expect(await transferTotals()).toEqual([
			{ amount: 4_000, applied: 1_000, held: 0, source: "exact", unapplied: 3_000 },
		]);
		expect((await detail(id)).transfers).toMatchObject([{ releaseReason: "expense_edited" }]);
		expect((await detail(other)).transfers).toMatchObject([{ reversedAt: null }]);
	});

	it("holds a deleted expense's payment until the expense is restored", async () => {
		const id = await owe(3_000);
		await mark(id, "paid");
		(await softDeleteExpense(TEST_HOUSEHOLD_ID, id, "user_camila")).unwrap();
		expect(await transferTotals()).toMatchObject([{ applied: 0, held: 3_000, unapplied: 0 }]);

		(await restoreExpense(TEST_HOUSEHOLD_ID, id, "user_camila", false)).unwrap();
		expect(await transferTotals()).toMatchObject([{ applied: 3_000, held: 0, unapplied: 0 }]);
		expect((await detail(id)).share.status).toBe("paid");
	});

	it("replays the original exact payment after all of it was reopened", async () => {
		const first = await owe(1_000);
		const second = await owe(2_000);
		const original = await pay(3_000, "key", [first, second]);
		await mark(first, "pending");
		await mark(second, "pending");
		await owe(500);

		const retry = await pay(3_000, "key", [first, second]);
		if (original.kind !== "recorded" || retry.kind !== "recorded")
			throw new Error("Expected both.");
		expect(retry).toMatchObject({
			payment: { amountMinor: 3_000, id: original.payment.id, unappliedMinor: 3_000 },
			replayed: true,
		});
		expect(
			retry.payment.allocations.map(({ amountMinor, expenseId }) => [expenseId, amountMinor]),
		).toEqual([
			[first, 1_000],
			[second, 2_000],
		]);
		expect(await owed()).toBe(3_500);
	});

	it("records one transfer when the same share is paid twice at once", async () => {
		const id = await owe(3_000);
		await Promise.all([mark(id, "paid"), mark(id, "paid"), pay(3_000, "race", [id])]);
		expect(await transferTotals()).toMatchObject([{ amount: 3_000, applied: 3_000 }]);
	});

	it("refuses to pay an amount other than the one reviewed", async () => {
		const id = await owe(3_000);
		await pay(1_000, "partial");
		expect(await mark(id, "paid", 3_000)).toEqual({ kind: "changed" });
		const { share } = await detail(id);
		expect(
			await attachPaymentProofToShare(
				share.id,
				{ bytes: PNG_BYTES, contentType: "image/png", filename: "pago.png" },
				ANA,
				3_000,
			),
		).toEqual({ kind: "changed" });
		expect((await bindings.receipts.list()).objects).toEqual([]);
		expect(await owed()).toBe(2_000);
		expect(await mark(id, "paid", 2_000)).toMatchObject({ kind: "updated" });
	});

	it("does not pay an expense deleted after it was read", async () => {
		const id = await owe(3_000);
		state.database = {
			batch: async (statements: D1PreparedStatement[]) => {
				state.database = database;
				(await softDeleteExpense(TEST_HOUSEHOLD_ID, id, "user_camila")).unwrap();
				return database.batch(statements);
			},
			prepare: database.prepare.bind(database),
		} as unknown as D1Database;
		expect(await mark(id, "paid")).toEqual({ kind: "not_found" });
		expect(await transferTotals()).toEqual([]);
	});

	it("rejects allocations between other people, beyond the transfer, or rewritten", async () => {
		const id = await owe(3_000);
		await mark(id, "paid");
		await mark(id, "pending");
		const transfer = (await detail(id)).transfers[0].id;
		const allocate = (participantId: string, amountMinor: number) =>
			database
				.prepare(
					`INSERT INTO reimbursement_allocations
					   (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor)
					 SELECT ?, expense_id, id, ?, 0 FROM expense_shares
					 WHERE expense_id = ? AND participant_id = ?`,
				)
				.bind(transfer, amountMinor, id, participantId)
				.run();
		await expect(allocate(CREDITOR, 1)).rejects.toThrow(/stay within the household/);
		await expect(allocate(ANA.participantId, 3_001)).rejects.toThrow(/exceed the transfer/);
		await mark(id, "paid");
		await expect(
			database.prepare("UPDATE reimbursement_allocations SET amount_minor = 1").run(),
		).rejects.toThrow(/cannot change their targets/);
		await expect(
			database.prepare("UPDATE reimbursements SET voided_at = created_at").run(),
		).rejects.toThrow(/without allocations/);
	});
});
