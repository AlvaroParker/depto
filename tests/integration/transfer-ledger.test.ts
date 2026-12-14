import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database!,
}));

import { paymentReview } from "@/lib/const/payment-proofs";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import { authorizeSharePaymentProofUpload, updateShareStatus } from "@/lib/db/expense-shares";
import {
	createExpense,
	findExpenseById,
	listExpenses,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { lookupReimbursement, recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import { paymentCredits } from "@/lib/db/transfer-history";
import {
	applyTransfer,
	findTransfer,
	listUnappliedTransfers,
	previewTransferApplication,
	releaseAllocation,
	voidTransfer,
} from "@/lib/db/transfers";
import { payAllActorDebt, previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { attachPaymentProofToShare } from "@/lib/services/files";
import {
	resolveActorShare,
	setActorPaymentStatus,
	updateActorOpenShareAmount,
} from "@/lib/services/reimbursements";
import { recordActorTransfer, reviewActorTransfer } from "@/lib/services/transfers";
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
const CAMILA: MemberActor = { ...ANA, participantId: CREDITOR, userId: "user_camila" };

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

	const mark = async (
		id: string,
		status: "paid" | "pending",
		expected?: number,
		reviewedShareId?: string,
	) => {
		const share = (await resolveActorShare(id, ANA)).unwrap();
		return (
			await setActorPaymentStatus(
				id,
				status,
				ANA,
				expected,
				reviewedShareId,
				share ? paymentReview(share) : undefined,
			)
		).unwrap();
	};

	const pay = (
		amountMinor: number,
		idempotencyKey: string,
		expenseIds?: string[],
		confirmedUnappliedMinor?: number,
	) =>
		recordReimbursement(
			{
				amountMinor,
				expenseIds,
				idempotencyKey,
				paidToParticipantId: CREDITOR,
				confirmedUnappliedMinor,
			},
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

	it("does not repeat an unanswered mark after its allocation was explicitly released", async () => {
		const id = await owe(3_000);
		const { share } = await detail(id);
		const actor = { id: ANA.userId, participantId: ANA.participantId };
		const confirm = async (review: string) =>
			(
				await updateShareStatus(
					TEST_HOUSEHOLD_ID,
					share.id,
					"paid",
					actor,
					database,
					undefined,
					3_000,
					review,
				)
			).unwrap();
		const original = paymentReview(share);
		expect(await confirm(original)).toMatchObject({ kind: "updated" });
		const { allocations, id: transferId } = await transferOf(id);
		expect(
			(
				await releaseAllocation(ANA, {
					allocationId: allocations[0].id,
					remainingMinor: 0,
					transferId,
				})
			).unwrap(),
		).toMatchObject({ kind: "done" });
		expect(await confirm(original)).toEqual({ kind: "changed" });
		expect(await transferTotals()).toMatchObject([{ amount: 3_000, unapplied: 3_000 }]);
		const fresh = (await resolveActorShare(id, ANA)).unwrap()!;
		expect(fresh.paymentEffect).toMatchObject({
			kind: "record",
			amountMinor: 3_000,
			unappliedMinor: 3_000,
		});
		expect(await confirm(paymentReview(fresh))).toMatchObject({ kind: "updated" });
		expect(await transferTotals()).toMatchObject([{ unapplied: 3_000 }, { applied: 3_000 }]);
	});

	it.each(["mark", "proof"])(
		"never substitutes new money for a reviewed reuse during a %s",
		async (method) => {
			const id = await owe(3_000, true);
			await mark(id, "pending");
			const other = await owe(3_000);
			const { share } = await detail(id);
			const actor = { id: ANA.userId, participantId: ANA.participantId };
			const access = (
				await authorizeSharePaymentProofUpload(TEST_HOUSEHOLD_ID, share.id, actor)
			).unwrap();
			if (access.kind !== "allowed") throw new Error("Expected access to the reviewed share.");
			const input = { expenseIds: [other], transferId: (await transferOf(id)).id };
			const preview = (await previewTransferApplication(ANA, input)).unwrap();
			if (preview.kind !== "preview") throw new Error("Expected a preview.");
			interleave(async () => {
				expect(
					(
						await applyTransfer(ANA, { ...input, confirmationToken: preview.confirmationToken! })
					).unwrap(),
				).toMatchObject({ kind: "done" });
			});
			const result =
				method === "mark"
					? (
							await updateShareStatus(
								TEST_HOUSEHOLD_ID,
								share.id,
								"paid",
								actor,
								undefined,
								undefined,
								3_000,
								paymentReview(share),
							)
						).unwrap()
					: await attachPaymentProofToShare(
							access.target,
							{ bytes: PNG_BYTES, contentType: "image/png", filename: "pago.png" },
							ANA,
							3_000,
						);
			expect(result).toMatchObject({ kind: "changed" });
			expect(share.paymentEffect).toMatchObject({ kind: "reuse", amountMinor: 3_000 });
			expect((await detail(id)).share).toMatchObject({
				status: "pending",
				paymentProof: null,
				paymentEffect: { kind: "record" },
			});
			expect(await transferTotals()).toMatchObject([{ applied: 3_000, unapplied: 0 }]);
		},
	);

	it("reuses all transfers released by the same reopening", async () => {
		const id = await owe(3_000);
		await pay(1_000, "partial");
		await pay(2_000, "rest");
		await mark(id, "pending");
		await mark(id, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 1_000, unapplied: 0 },
			{ applied: 2_000, unapplied: 0 },
		]);
	});

	it.each(["later", "tied"])("respects a %s release after reusing a payment", async (when) => {
		const id = await owe(3_000);
		await mark(id, "paid");
		await mark(id, "pending");
		await mark(id, "paid");
		const { allocations, id: transferId } = await transferOf(id);
		const releaseAt = when === "tied" ? new Date(allocations[0].releasedAt!) : new Date();
		const input = { allocationId: allocations[1].id, remainingMinor: 0, transferId };
		expect((await releaseAllocation(ANA, input, database, releaseAt)).unwrap()).toMatchObject({
			kind: "done",
		});

		await mark(id, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 0, unapplied: 3_000 },
			{ applied: 3_000, source: "mark", unapplied: 0 },
		]);
	});

	// Either way the share owes exactly what was released before the edit.
	it.each([
		["raised and partly paid", [4_000], 1_000],
		["changed and changed back", [4_000, 3_000], 0],
	])("records a new payment after an open share was %s", async (_case, edits, partialMinor) => {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				...fields(10_000),
				shareAllocations: [
					{ participantId: ANA.participantId, shareAmountMinor: 3_000 },
					{ participantId: CREDITOR, shareAmountMinor: 7_000 },
				],
				splitMode: "open",
			},
			"user_camila",
		);
		const { id } = created.unwrap();
		await mark(id, "paid");
		await mark(id, "pending");
		for (const amount of edits)
			expect((await updateActorOpenShareAmount(id, amount, ANA)).unwrap()).toMatchObject({
				kind: "updated",
			});
		if (partialMinor)
			expect((await pay(partialMinor, "after-edit", [id], 3_000)).kind).toBe("recorded");
		await mark(id, "paid", 3_000);
		expect((await transferTotals()).at(0)).toMatchObject({ applied: 0, unapplied: 3_000 });
		expect((await transferTotals()).at(-1)).toMatchObject({ applied: 3_000, source: "mark" });

		// Reopening after the edit is an ordinary reopening again.
		await mark(id, "pending");
		await mark(id, "paid");
		expect((await transferTotals()).at(-1)).toMatchObject({ applied: 3_000, source: "mark" });
		expect(await transferTotals()).toHaveLength(partialMinor ? 3 : 2);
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
		expect((await pay(500, "second", [id], 2_000)).kind).toBe("recorded");
		expect(await owed()).toBe(1_500);
		await mark(id, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 1_000, unapplied: 0 },
			{ amount: 2_000, applied: 0, unapplied: 2_000 },
			{ applied: 500, unapplied: 0 },
			{ amount: 1_500, applied: 1_500, source: "mark", unapplied: 0 },
		]);
	});

	it("keeps the paid part on a corrected expense without changing its sibling", async () => {
		const id = await owe(3_000);
		const other = await owe(1_000);
		await pay(4_000, "both");
		const actor = { householdRole: "member", source: "session", userId: "user_camila" } as const;
		const update = { ...fields(10_000), resetPaidReimbursements: true };
		(await updateExpense(TEST_HOUSEHOLD_ID, id, update, actor)).unwrap();

		expect(await owed()).toBe(2_000);
		expect(await transferTotals()).toEqual([
			{ amount: 4_000, applied: 4_000, held: 0, source: "exact", unapplied: 0 },
		]);
		expect((await detail(id)).transfers).toMatchObject([
			{ releaseReason: "expense_edited" },
			{ reversedAt: null, amountMinor: 3000 },
		]);
		expect((await detail(other)).transfers).toMatchObject([{ reversedAt: null }]);
		// The creditor is unchanged, but an expense-only retry could pay the replacement share.
		expect((await setActorPaymentStatus(id, "paid", ANA)).unwrap()).toEqual({ kind: "changed" });
		const corrected = (await detail(id)).share;
		expect(await mark(id, "paid", 2_000, corrected.id)).toMatchObject({ kind: "updated" });
	});

	it("uses the surplus from a smaller share only for new debt to the same person", async () => {
		const id = await owe(3000, true);
		const other = await owe(1000);
		const actor = { householdRole: "member", source: "session", userId: CAMILA.userId } as const;
		const edit = async (expense: string, amount: number) =>
			(
				await updateExpense(
					TEST_HOUSEHOLD_ID,
					expense,
					{ ...fields(amount * 2), resetPaidReimbursements: true },
					actor,
				)
			).unwrap();
		await edit(id, 1500);
		expect(await paymentCredits(ANA)).toMatchObject([{ id: CREDITOR, amountMinor: 1500 }]);
		const opposite = (
			await createExpense(
				TEST_HOUSEHOLD_ID,
				{ ...fields(3000), paidByParticipantId: ANA.participantId },
				ANA.userId,
			)
		).unwrap();
		expect(opposite.shares.find((s) => s.participant.id === CREDITOR)?.remainingMinor).toBe(1500);
		await edit(other, 1500);
		expect((await detail(other)).share.remainingMinor).toBe(1000);
		await edit(id, 3000);
		expect((await detail(id)).share.remainingMinor).toBe(500);
		expect(await paymentCredits(ANA)).toEqual([]);
		expect(await transferTotals()).toMatchObject([{ amount: 3000, applied: 3000, unapplied: 0 }]);
	});

	it.each(["detail", "list"])(
		"keeps the creditor consistent in %s when the payer changes during the read",
		async (view) => {
			const id = await owe(3_000);
			afterFirstRead(async () => {
				const changed = (
					await updateExpense(
						TEST_HOUSEHOLD_ID,
						id,
						{
							...fields(6_000),
							paidByParticipantId: "participant_trinidad",
							participantIds: [ANA.participantId, "participant_trinidad"],
							resetPaidReimbursements: false,
						},
						{ householdRole: "member", source: "session", userId: "user_camila" },
					)
				).unwrap();
				expect(changed.kind).toBe("updated");
			});
			const expense =
				view === "detail"
					? (await detail(id)).expense
					: (await listExpenses({ payer: CREDITOR }, { householdId: TEST_HOUSEHOLD_ID })).unwrap()
							.expenses[0];
			expect(expense?.payer.id).toBe(CREDITOR);
			const share = expense.shares.find(({ participant }) => participant.id === ANA.participantId)!;
			expect(share.paidToParticipantId).toBe(expense.payer.id);
			expect((await detail(id)).expense.payer.id).toBe("participant_trinidad");
			expect(await mark(id, "paid", 3_000, share.id)).toEqual({ kind: "changed" });
			expect(await transferTotals()).toEqual([]);
		},
	);

	it("does not pay a new creditor with a confirmation given for the previous one", async () => {
		const id = await owe(1_000);
		const reviewed = (await detail(id)).share;
		const reassign = async () =>
			(
				await updateExpense(
					TEST_HOUSEHOLD_ID,
					id,
					{
						...fields(2_000),
						paidByParticipantId: "participant_trinidad",
						participantIds: [ANA.participantId, "participant_trinidad"],
						resetPaidReimbursements: false,
					},
					{ householdRole: "member", source: "session", userId: "user_camila" },
				)
			).unwrap();
		interleave(reassign);
		expect(await mark(id, "paid", 1_000)).toEqual({ kind: "changed" });

		const { share } = await detail(id);
		expect(share).toMatchObject({ paidToParticipantId: "participant_trinidad" });
		expect(share.remainingMinor).toBe(reviewed.remainingMinor);
		// Without the reviewed share there is no telling which creditor the caller meant.
		expect(await mark(id, "paid")).toEqual({ kind: "changed" });
		expect(await mark(id, "paid", 1_000, reviewed.id)).toEqual({ kind: "changed" });
		expect(await transferTotals()).toEqual([]);

		expect(await mark(id, "paid", 1_000, share.id)).toMatchObject({ kind: "updated" });
		expect(await mark(id, "pending", 0, reviewed.id)).toEqual({ kind: "changed" });
		expect(await transferTotals()).toMatchObject([{ applied: 1_000 }]);
	});

	it("reopens a payment only if the caller had reviewed it as paid", async () => {
		const id = await owe(3_000);
		await pay(3_000, "competing");
		expect(await mark(id, "pending", 3_000)).toEqual({ kind: "changed" });
		expect(await owed()).toBe(0);
		expect(await mark(id, "pending", 0)).toMatchObject({ kind: "updated" });
		expect(await owed()).toBe(3_000);
	});

	it("keeps a transfer applied when its proof arrives during reopening", async () => {
		const id = await owe(3_000);
		await pay(3_000, "reviewed-payment");
		const { share } = await detail(id);
		interleave(async () => {
			const uploaded = await attachPaymentProofToShare(
				share.id,
				{ bytes: PNG_BYTES, contentType: "image/png", filename: "pago.png" },
				ANA,
				0,
			);
			expect(uploaded.kind).toBe("attached");
		});
		expect(await mark(id, "pending", 0, share.id)).toEqual({ kind: "changed" });
		// A tab without a review cannot detach the first proof either. An already paid retry is safe.
		expect((await setActorPaymentStatus(id, "paid", ANA)).unwrap().kind).toBe("updated");
		expect((await setActorPaymentStatus(id, "pending", ANA)).unwrap().kind).toBe("changed");
		expect((await detail(id)).share).toMatchObject({
			status: "paid",
			paymentProof: { filename: "pago.png" },
		});
		expect(await transferTotals()).toMatchObject([{ applied: 3_000, unapplied: 0 }]);
	});

	it.each(["credit", "cancel"] as const)(
		"retires only the deleted portion of a combined payment (%s)",
		async (payments) => {
			const id = await owe(3000);
			const other = await owe(1000);
			await pay(4000, "combined", [id, other]);
			const unchanged = await detail(other);
			const version = (await detail(id)).expense.version!;
			const remove = (choice?: "credit" | "cancel") =>
				softDeleteExpense(
					TEST_HOUSEHOLD_ID,
					id,
					CAMILA.userId,
					database,
					undefined,
					version,
					choice,
				).then((r) => r.unwrap().kind);
			expect(await remove()).toBe("payment_choice_required");
			expect(await remove(payments)).toBe("deleted");
			expect(await remove(payments)).toBe("deleted");
			expect(await transferTotals()).toMatchObject([
				{ amount: 4000, applied: 1000, held: 0, unapplied: payments === "credit" ? 3000 : 0 },
			]);
			expect(await detail(other)).toEqual(unchanged);
			const deletedVersion = await database
				.prepare("SELECT version FROM expenses WHERE id=?")
				.bind(id)
				.first<number>("version");
			const credits = (amount: number) =>
				payments === "credit" ? [[ANA.participantId, amount] as [string, number]] : [];
			expect(await paymentCredits(ANA)).toMatchObject(
				payments === "credit" ? [{ id: CREDITOR, amountMinor: 3000 }] : [],
			);
			expect(await paymentCredits(CAMILA)).toEqual([]);
			const later = await owe(1200);
			expect((await detail(later)).share.remainingMinor).toBe(payments === "credit" ? 0 : 1200);
			const restore = (amount = 1800) =>
				restoreExpense(
					TEST_HOUSEHOLD_ID,
					id,
					CAMILA.userId,
					false,
					database,
					deletedVersion!,
					[],
					credits(amount),
				).then((r) => r.unwrap());
			if (payments === "credit") {
				expect(await restore(3000)).toMatchObject({ status: "membership_conflict" });
				expect(await paymentCredits(ANA)).toMatchObject([{ id: CREDITOR, amountMinor: 1800 }]);
			}
			expect(await restore()).toMatchObject({ status: "restored" });
			expect(await restore()).toMatchObject({ status: "already_active" });
			expect(await paymentCredits(ANA)).toEqual([]);
			expect((await detail(id)).share.remainingMinor).toBe(payments === "credit" ? 1200 : 3000);
			expect(await detail(other)).toEqual(unchanged);
			expect(await transferTotals()).toHaveLength(1);
		},
	);

	it("spends two partial payments only once when two new expenses arrive together", async () => {
		const id = await owe(3_000);
		await pay(800, "first", [id]);
		await pay(1_200, "second", [id]);
		const { expense } = await detail(id);
		const removed = await softDeleteExpense(
			TEST_HOUSEHOLD_ID,
			id,
			CAMILA.userId,
			database,
			undefined,
			expense.version,
			"credit",
		);
		expect(removed.unwrap().kind).toBe("deleted");
		expect(await paymentCredits(ANA)).toMatchObject([{ id: CREDITOR, amountMinor: 2_000 }]);

		const purchases = await Promise.all([owe(1_500), owe(1_500)]);
		const remaining = await Promise.all(
			purchases.map(async (p) => (await detail(p)).share.remainingMinor),
		);
		expect(remaining.sort()).toEqual([0, 1_000]);
		expect(await paymentCredits(ANA)).toEqual([]);
		(await restoreExpense(TEST_HOUSEHOLD_ID, id, CAMILA.userId, false)).unwrap();
		expect((await detail(id)).share.remainingMinor).toBe(3_000);
		expect(await owed()).toBe(4_000);
		expect(await transferTotals()).toMatchObject([
			{ amount: 800, applied: 800, unapplied: 0 },
			{ amount: 1_200, applied: 1_200, unapplied: 0 },
		]);
	});

	it("archives a historical payment without losing its proof or restoring it as credit", async () => {
		const id = await owe(3000, true);
		const { share } = await detail(id);
		await database
			.prepare(
				`INSERT INTO expense_share_payment_proofs
			(share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
			VALUES (?, 'old-proof','proof.png','image/png',120,?,datetime('now'))`,
			)
			.bind(share.id, ANA.userId)
			.run();
		await database
			.prepare("UPDATE expenses SET deleted_at=datetime('now') WHERE id=?")
			.bind(id)
			.run();
		await database
			.prepare(
				`INSERT INTO payment_decisions (allocation_id,decision,decided_at)
			SELECT id,'archive',datetime('now') FROM reimbursement_allocations WHERE expense_id=?`,
			)
			.bind(id)
			.run();
		expect(await transferTotals()).toMatchObject([
			{ amount: 3000, applied: 0, held: 0, unapplied: 0 },
		]);
		expect(
			await database
				.prepare("SELECT object_key FROM reimbursement_proofs WHERE share_id=?")
				.bind(share.id)
				.first("object_key"),
		).toBe("old-proof");
		expect(
			await database
				.prepare(
					"SELECT json_extract(after_json,'$.decision') AS decision FROM expense_history WHERE expense_id=? AND action='reimbursement_reversed'",
				)
				.bind(id)
				.first("decision"),
		).toBe("archive");
		expect(await owed()).toBe(0);
		(await restoreExpense(TEST_HOUSEHOLD_ID, id, CAMILA.userId, false)).unwrap();
		expect(await owed()).toBe(3000);
	});

	it("separates held money from applied money on exact payment retries until restoration", async () => {
		const id = await owe(3_000);
		const other = await owe(1_000);
		const submit = () => pay(4_000, "held", [id, other]);
		expect(await submit()).toMatchObject({ kind: "recorded", replayed: false });
		await database
			.prepare("UPDATE expenses SET deleted_at=datetime('now') WHERE id=?")
			.bind(id)
			.run();
		expect(await submit()).toMatchObject({
			replayed: true,
			payment: { appliedMinor: 1_000, heldMinor: 3_000, unappliedMinor: 0 },
		});

		(await restoreExpense(TEST_HOUSEHOLD_ID, id, "user_camila", false)).unwrap();
		expect(await submit()).toMatchObject({
			replayed: true,
			payment: { appliedMinor: 4_000, heldMinor: 0, unappliedMinor: 0 },
		});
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
		expect((await setActorPaymentStatus(id, "paid", ANA)).unwrap()).toEqual({ kind: "changed" });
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
		expect((await setActorPaymentStatus(id, "paid", ANA, 2_000)).unwrap()).toMatchObject({
			kind: "updated",
		});
	});

	it("asks for the new amount when a pending open share kept its ID", async () => {
		const { id } = (
			await createExpense(
				TEST_HOUSEHOLD_ID,
				{
					...fields(10_000),
					splitMode: "open",
					shareAllocations: [
						{ participantId: ANA.participantId, shareAmountMinor: 3_000 },
						{ participantId: CREDITOR, shareAmountMinor: 7_000 },
					],
				},
				"user_camila",
			)
		).unwrap();
		const { share } = await detail(id);
		(await updateActorOpenShareAmount(id, 5_000, ANA)).unwrap();
		const actor = { id: ANA.userId, participantId: ANA.participantId };
		expect((await updateShareStatus(TEST_HOUSEHOLD_ID, share.id, "paid", actor)).unwrap()).toEqual({
			kind: "changed",
		});
		expect(await transferTotals()).toEqual([]);
		expect((await setActorPaymentStatus(id, "paid", ANA, 5_000, share.id)).unwrap()).toMatchObject({
			kind: "updated",
		});
	});

	it("rechecks a zero unapplied amount when another expense releases money during an exact payment", async () => {
		const previous = await owe(3_000, true);
		const id = await owe(3_000);
		interleave(async () => {
			expect((await mark(previous, "pending")).kind).toBe("updated");
		});
		expect(await pay(3_000, "exact", [id], 0)).toEqual({ kind: "confirmation_required" });
		expect(await transferTotals()).toMatchObject([{ applied: 0, unapplied: 3_000 }]);
		expect((await detail(id)).share.remainingMinor).toBe(3_000);
	});

	it("rechecks money released from a different expense before recording a new payment", async () => {
		const previous = await owe(3_000, true);
		const id = await owe(3_000);
		const { share } = await detail(id);
		const actor = { id: ANA.userId, participantId: ANA.participantId };
		const markFromPage = () =>
			updateShareStatus(
				TEST_HOUSEHOLD_ID,
				share.id,
				"paid",
				actor,
				undefined,
				undefined,
				3_000,
				paymentReview(share),
			);
		interleave(async () => {
			expect(await mark(previous, "pending")).toMatchObject({ kind: "updated" });
		});
		expect((await markFromPage()).unwrap()).toEqual({ kind: "changed" });
		expect((await markFromPage()).unwrap()).toEqual({ kind: "changed" });
		expect(await transferTotals()).toMatchObject([{ applied: 0, unapplied: 3_000 }]);
		const shared = (await findExpenseById(TEST_HOUSEHOLD_ID, id, database, CREDITOR)).unwrap()!;
		expect(shared.shares.find((part) => part.id === share.id)?.paymentEffect).not.toHaveProperty(
			"unappliedMinor",
		);
		expect(await mark(id, "paid")).toMatchObject({ kind: "updated" });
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

	const reviewed = async (amountMinor: number, idempotencyKey: string, expenseIds?: string[]) => {
		const input = { amountMinor, expenseIds, idempotencyKey, paidToParticipantId: CREDITOR };
		const result = (await reviewActorTransfer(ANA, input)).unwrap();
		if (result.kind !== "review") throw new Error("Expected a review.");
		const preview = result.review;
		const { confirmationToken } = preview;
		return {
			preview,
			record: async () =>
				(await recordActorTransfer(ANA, { ...input, confirmationToken }, null)).unwrap(),
		};
	};

	const transferOf = async (id: string) =>
		(await findTransfer(TEST_HOUSEHOLD_ID, (await detail(id)).transfers[0].id)).unwrap()!;

	/** Lets something else commit between reading the debt and writing the payment. */
	function interleave(change: () => Promise<unknown>) {
		state.database = {
			batch: async (statements: D1PreparedStatement[]) => {
				state.database = database;
				await change();
				return database.batch(statements);
			},
			prepare: database.prepare.bind(database),
		} as unknown as D1Database;
	}

	/** Lets something else commit after the first snapshot, whether one row or a batch. */
	function afterFirstRead(change: () => Promise<unknown>) {
		let pending = true;
		const after = async <T>(result: T) => {
			if (pending) {
				pending = false;
				state.database = database;
				await change();
			}
			return result;
		};
		// Miniflare's statements ignore assigned properties, so stand in for them and unwrap in batch.
		const originals = new Map<unknown, D1PreparedStatement>();
		const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
			const wrapped = {
				all: () => statement.all(),
				bind: (...values: unknown[]) => wrap(statement.bind(...values)),
				first: async () => after(await statement.first()),
			} as unknown as D1PreparedStatement;
			originals.set(wrapped, statement);
			return wrapped;
		};
		state.database = {
			batch: async (statements: D1PreparedStatement[]) =>
				after(await database.batch(statements.map((statement) => originals.get(statement)!))),
			prepare: (sql: string) => wrap(database.prepare(sql)),
		} as unknown as D1Database;
	}

	const rename = async (id: string) =>
		(
			await updateExpense(
				TEST_HOUSEHOLD_ID,
				id,
				{ ...fields(6_000), name: "Otro nombre", resetPaidReimbursements: false },
				{ householdRole: "member", source: "session", userId: "user_camila" },
			)
		).unwrap();

	it("records a previewed transfer only while every reviewed line is unchanged", async () => {
		const first = await owe(3_000);
		const second = await owe(1_000);
		const review = await reviewed(3_500, "reviewed", [first, second]);
		expect(review.preview.lines).toMatchObject([
			{ amountMinor: 3_000, expenseId: first, owedMinor: 3_000, remainingMinor: 0 },
			{ amountMinor: 500, expenseId: second, owedMinor: 1_000, remainingMinor: 500 },
		]);

		// The amounts still match after a rename. The reviewed expense version does not.
		interleave(() => rename(first));
		expect(await review.record()).toMatchObject({ kind: "changed" });
		expect(await review.record()).toMatchObject({ kind: "changed" });
		expect(await transferTotals()).toEqual([]);

		const current = await reviewed(3_500, "reviewed", [first, second]);
		expect(await current.record()).toMatchObject({ kind: "recorded", replayed: false });
		expect(await current.record()).toMatchObject({ kind: "recorded", replayed: true });
		expect(await owed()).toBe(500);
		expect(await transferTotals()).toHaveLength(1);
	});

	it("replays an identical submission that commits before the debt is read again", async () => {
		const id = await owe(3_000);
		const review = await reviewed(3_000, "twin", [id]);
		afterFirstRead(() => review.record());
		expect(await review.record()).toMatchObject({ kind: "recorded", replayed: true });

		const { allocations, id: transferId } = await transferOf(id);
		(
			await releaseAllocation(ANA, {
				allocationId: allocations[0].id,
				remainingMinor: 0,
				transferId,
			})
		).unwrap();
		const input = { expenseIds: [id], transferId };
		const preview = (await previewTransferApplication(ANA, input)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		const apply = async () =>
			(
				await applyTransfer(ANA, { ...input, confirmationToken: preview.confirmationToken! })
			).unwrap();
		afterFirstRead(apply);
		expect(await apply()).toMatchObject({ kind: "done", replayed: true });
		expect(await transferTotals()).toMatchObject([{ amount: 3_000, applied: 3_000 }]);
	});

	it("replays a payment with totals and lines from the same moment", async () => {
		const id = await owe(3_000);
		await pay(3_000, "snapshot");
		const { allocations, id: transferId } = await transferOf(id);
		const lookup = async () => {
			const found = await lookupReimbursement(
				ANA.householdId,
				ANA.userId,
				{ idempotencyKey: "snapshot" },
				"hash:3000",
				state.database!,
			);
			if (found?.kind !== "recorded") throw new Error("Expected the payment.");
			return found.payment;
		};
		afterFirstRead(() =>
			releaseAllocation(
				ANA,
				{ allocationId: allocations[0].id, remainingMinor: 0, transferId },
				database,
			),
		);
		expect(await lookup()).toMatchObject({
			allocations: [{ releasedAt: null }],
			unappliedMinor: 0,
		});
		expect(await lookup()).toMatchObject({
			allocations: [{ releasedAt: expect.any(String) }],
			unappliedMinor: 3_000,
		});
	});

	it("moves a transfer's money to another expense without paying twice", async () => {
		const wrong = await owe(3_000);
		await mark(wrong, "paid");
		const { allocations, id: transferId } = await transferOf(wrong);
		const right = await owe(2_000);
		const release = () =>
			releaseAllocation(ANA, {
				allocationId: allocations[0].id,
				remainingMinor: 0,
				transferId,
			}).then((result) => result.unwrap());
		expect(await release()).toMatchObject({ kind: "done", replayed: false });
		expect(await release()).toMatchObject({ kind: "done", replayed: true });
		expect(await owed()).toBe(5_000);
		expect((await listUnappliedTransfers(TEST_HOUSEHOLD_ID, CREDITOR)).unwrap()).toMatchObject([
			{ id: transferId, unappliedMinor: 3_000 },
		]);

		const input = { expenseIds: [right], transferId };
		const preview = (await previewTransferApplication(ANA, input)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		expect(preview).toMatchObject({ amountMinor: 2_000, unappliedAfterMinor: 1_000 });
		const apply = async () =>
			(
				await applyTransfer(ANA, { ...input, confirmationToken: preview.confirmationToken! })
			).unwrap();
		const competing = await Promise.all([apply(), apply()]);
		expect(competing).toMatchObject([{ kind: "done" }, { kind: "done" }]);
		expect(competing.filter((result) => result.kind === "done" && !result.replayed)).toHaveLength(
			1,
		);
		expect((await detail(right)).share.status).toBe("paid");
		expect(await owed()).toBe(3_000);
		expect(await transferTotals()).toMatchObject([
			{ amount: 3_000, applied: 2_000, unapplied: 1_000 },
		]);
	});

	it("asks again when the same application would leave more of the payment unused", async () => {
		const first = await owe(1_000);
		const second = await owe(2_000);
		await pay(3_000, "combined", [first, second]);
		const { id: transferId, allocations } = await transferOf(first);
		const release = (index: number) =>
			releaseAllocation(ANA, {
				allocationId: allocations[index].id,
				remainingMinor: 0,
				transferId,
			});
		await release(0);
		const input = { expenseIds: [first], transferId };
		const preview = (await previewTransferApplication(ANA, input)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		expect(preview.unappliedAfterMinor).toBe(0);
		await release(1);
		expect(
			(
				await applyTransfer(ANA, { ...input, confirmationToken: preview.confirmationToken! })
			).unwrap(),
		).toEqual({ kind: "changed" });
		expect(await owed()).toBe(3_000);
	});

	it("does not apply released money to an expense that changed after the review", async () => {
		const source = await owe(3_000);
		await mark(source, "paid");
		const { allocations, id: transferId } = await transferOf(source);
		(
			await releaseAllocation(ANA, {
				allocationId: allocations[0].id,
				remainingMinor: 0,
				transferId,
			})
		).unwrap();
		const input = { expenseIds: [source], transferId };
		const preview = (await previewTransferApplication(ANA, input)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		interleave(() => rename(source));
		expect(
			(
				await applyTransfer(ANA, { ...input, confirmationToken: preview.confirmationToken! })
			).unwrap(),
		).toEqual({ kind: "changed" });
		expect(await owed()).toBe(3_000);
	});

	it("releases one of several transfers that paid the same share", async () => {
		const id = await owe(3_000);
		await pay(1_000, "partial");
		await mark(id, "paid");
		const { allocations, id: transferId } = await transferOf(id);
		(
			await releaseAllocation(ANA, {
				allocationId: allocations[0].id,
				remainingMinor: 0,
				transferId,
			})
		).unwrap();
		expect((await detail(id)).share).toMatchObject({
			reimbursedMinor: 2_000,
			remainingMinor: 1_000,
			status: "pending",
		});
	});

	it("voids a transfer that never happened, only as it was reviewed", async () => {
		const first = await owe(1_000);
		const second = await owe(2_000);
		await pay(3_000, "never", [first, second]);
		const { allocations, id: transferId } = await transferOf(first);
		const reviewed = allocations.map(({ id, amountMinor }) => ({
			id,
			remainingMinor: 0,
			reimbursedMinor: amountMinor,
		}));
		const voiding = async (activeAllocations: typeof reviewed, actor = ANA) =>
			(await voidTransfer(actor, { activeAllocations, transferId })).unwrap();

		expect(await voiding(reviewed.slice(0, 1))).toEqual({ kind: "changed" });
		expect(await voiding(reviewed, CAMILA)).toEqual({ kind: "not_found" });
		expect(await owed()).toBe(0);

		expect(await voiding(reviewed)).toMatchObject({ kind: "done", replayed: false });
		expect(await voiding(reviewed)).toMatchObject({ kind: "done", replayed: true });
		expect(await owed()).toBe(3_000);

		// A late retry reports what happened to the original instead of paying again.
		expect(await pay(3_000, "never", [first, second])).toMatchObject({
			payment: { id: transferId, unappliedMinor: 0, voidedAt: expect.any(String) },
			replayed: true,
		});
		expect(await owed()).toBe(3_000);
		await mark(first, "paid");
		expect(await transferTotals()).toMatchObject([
			{ applied: 0, unapplied: 0 },
			{ amount: 1_000, applied: 1_000, source: "mark" },
		]);
	});

	it("keeps money in a deleted expense until it is restored", async () => {
		const id = await owe(3_000);
		await mark(id, "paid");
		const { allocations, id: transferId } = await transferOf(id);
		const allocationId = allocations[0].id;
		await database
			.prepare("UPDATE expenses SET deleted_at=datetime('now') WHERE id=?")
			.bind(id)
			.run();
		expect(
			(await releaseAllocation(ANA, { allocationId, remainingMinor: 0, transferId })).unwrap(),
		).toEqual({
			kind: "held",
		});
		expect(
			(
				await voidTransfer(ANA, {
					activeAllocations: [{ id: allocationId, remainingMinor: 0, reimbursedMinor: 3_000 }],
					transferId,
				})
			).unwrap(),
		).toEqual({ kind: "held" });
		expect(await transferTotals()).toMatchObject([{ held: 3_000, unapplied: 0 }]);
	});

	it("lets only the active person who owes the money correct their transfer", async () => {
		const id = await owe(3_000);
		await mark(id, "paid");
		const { allocations, id: transferId } = await transferOf(id);
		const input = { allocationId: allocations[0].id, remainingMinor: 0, transferId };
		expect((await releaseAllocation(CAMILA, input)).unwrap()).toEqual({ kind: "not_found" });
		expect((await findTransfer("another-household", transferId)).unwrap()).toBeNull();
		await database
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(ANA.participantId)
			.run();
		expect((await releaseAllocation(ANA, input)).err).toBe(true);
		expect(await transferTotals()).toMatchObject([{ applied: 3_000 }]);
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
