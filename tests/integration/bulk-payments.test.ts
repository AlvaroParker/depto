import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({
		APP_BASE_URL: "https://expenses.example",
		DB: state.database,
		RECEIPTS: state.receipts,
		RESEND_API_KEY: "",
		RESEND_FROM_EMAIL: "",
	}),
	getDatabase: () => {
		if (!state.database) throw new Error("Missing test database");
		return state.database;
	},
}));

import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { attachPaymentProofToShare } from "@/lib/services/files";
import { recordReimbursement } from "@/lib/db/reimbursements";
import {
	payAllActorDebt,
	previewActorBulkPayment,
	type BulkPaymentProofFile,
} from "@/lib/services/bulk-payments";
import { setActorPaymentStatus } from "@/lib/services/reimbursements";
import type { MemberActor } from "@/lib/types/actor";
import type { ExpenseDetail } from "@/lib/types/expense";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import {
	insertTestHousehold,
	prepareTestAccount,
	prepareTestMembership,
} from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-12T15:00:00.000Z");
const ALVARO_ACTOR: MemberActor = {
	householdId: TEST_HOUSEHOLD_ID,
	participantId: "participant_alvaro",
	userId: "user_alvaro",
};
const TRINIDAD_ACTOR: MemberActor = {
	householdId: TEST_HOUSEHOLD_ID,
	participantId: "participant_trinidad",
	userId: "user_trinidad",
};
const PROOF: BulkPaymentProofFile = {
	bytes: PNG_BYTES,
	contentType: "image/png",
	filename: "transferencia.png",
};
const loadProof = async () => PROOF;

describe("bulk payments", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		const members = [
			["user_alvaro", "Alvaro", "participant_alvaro"],
			["user_camila", "Camila", "participant_camila"],
			["user_trinidad", "Trinidad", "participant_trinidad"],
		] as const;
		await bindings.database.batch([
			...members.map(([id, displayName]) =>
				prepareTestAccount(bindings.database, { displayName, id }),
			),
			...members.map(([userId, name, participantId]) =>
				prepareTestMembership(bindings.database, { name, participantId, userId }),
			),
		]);
	});

	afterEach(async () => {
		state.database = null;
		state.receipts = null;
		await bindings.dispose();
	});

	async function expense(
		name: string,
		amountMinor: number,
		payer: "participant_alvaro" | "participant_camila" | "participant_trinidad",
		participants: string[],
	) {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor,
				currency: "CLP",
				expenseDate: "2026-07-12",
				kindId: "kind-other",
				name,
				paidByParticipantId: payer,
				participantIds: participants,
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw created.val;
		return created.val;
	}

	const sharedWithCamila = (name: string, amountMinor: number) =>
		expense(name, amountMinor, "participant_camila", ["participant_alvaro", "participant_camila"]);

	async function edit(
		target: ExpenseDetail,
		changes: Partial<{ amountMinor: number; name: string; paidByParticipantId: string }>,
	) {
		const updated = await updateExpense(
			TEST_HOUSEHOLD_ID,
			target.id,
			{
				amountMinor: target.amountMinor,
				currency: "CLP",
				expenseDate: target.expenseDate,
				kindId: "kind-other",
				name: target.name,
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_alvaro", "participant_camila"],
				resetPaidReimbursements: false,
				...changes,
			},
			{ householdRole: "member", source: "session", userId: "user_camila" },
			bindings.database,
		);
		if (updated.err || updated.val.kind !== "updated") throw new Error("Expected an update.");
	}

	async function review(actor = ALVARO_ACTOR) {
		const reviewed = await previewActorBulkPayment("participant_camila", actor);
		if (reviewed.err || reviewed.val.kind !== "preview") throw new Error("Expected a preview.");
		return reviewed.val.preview;
	}

	async function reviewedToken() {
		const { confirmationToken } = await review();
		if (!confirmationToken) throw new Error("Expected something to pay.");
		return confirmationToken;
	}

	async function storedObjectKeys() {
		return (await bindings.receipts.list()).objects.map(({ key }) => key);
	}

	async function paidShareCount() {
		return bindings.database
			.prepare("SELECT COUNT(*) AS total FROM expense_shares WHERE status = 'paid'")
			.first<number>("total");
	}

	it("pays only the actor's outgoing shares to one participant", async () => {
		await expense("Internet", 6_000, "participant_camila", [
			"participant_alvaro",
			"participant_camila",
		]);
		await expense("Agua", 10_000, "participant_camila", [
			"participant_alvaro",
			"participant_camila",
		]);
		await expense("Gas", 4_000, "participant_trinidad", [
			"participant_alvaro",
			"participant_trinidad",
		]);
		await expense("Compra inversa", 2_000, "participant_alvaro", [
			"participant_alvaro",
			"participant_camila",
		]);

		const preview = await review();
		expect(preview).toMatchObject({
			expenseCount: 2,
			totalAmountMinor: 8_000,
			amountDueToMeMinor: 1_000,
		});
		expect(preview.obligations.map(({ name, remainingMinor }) => [name, remainingMinor])).toEqual(
			expect.arrayContaining([
				["Internet", 3_000],
				["Agua", 5_000],
			]),
		);
		const result = await payAllActorDebt(
			"participant_camila",
			preview.confirmationToken ?? "",
			null,
			ALVARO_ACTOR,
		);
		expect(result.ok && result.val).toMatchObject({
			kind: "paid",
			payment: {
				amountPaidMinor: 8_000,
				paidExpenseCount: 2,
				proofAttached: false,
				replayed: false,
			},
		});

		const dashboard = await getDashboardSummary({
			currentParticipantId: "participant_alvaro",
			database: bindings.database,
			householdId: TEST_HOUSEHOLD_ID,
		});
		if (dashboard.err) throw new Error("Missing dashboard");
		expect(
			dashboard.val.debtsByParticipant.map((debt) => [
				debt.participant.name,
				debt.amountOwedMinor,
				debt.amountDueToMeMinor,
			]),
		).toEqual([
			["Trinidad", 2_000, 0],
			["Camila", 0, 1_000],
		]);
	});

	it("distinguishes two creditors with identical expenses through payment review and replay", async () => {
		await sharedWithCamila("Feria", 6_000);
		await expense("Feria", 6_000, "participant_trinidad", [
			"participant_alvaro",
			"participant_trinidad",
		]);
		await bindings.database
			.prepare(
				"UPDATE participants SET name='Camila', sort_order=CASE WHEN id='participant_camila' THEN 2 ELSE 3 END WHERE id IN ('participant_camila','participant_trinidad')",
			)
			.run();
		const dashboard = await getDashboardSummary({
			currentParticipantId: ALVARO_ACTOR.participantId,
			database: bindings.database,
			householdId: TEST_HOUSEHOLD_ID,
		});
		expect(
			dashboard.unwrap().debtsByParticipant.map((d) => [d.participant.name, d.amountOwedMinor]),
		).toEqual([
			["Camila (1)", 3_000],
			["Camila (2)", 3_000],
		]);
		const reviewed = await review();
		expect(reviewed.paidToParticipant.name).toBe("Camila (1)");
		for (const replayed of [false, true]) {
			const result = await payAllActorDebt(
				"participant_camila",
				reviewed.confirmationToken!,
				null,
				ALVARO_ACTOR,
			);
			expect(result.unwrap()).toMatchObject({
				kind: "paid",
				payment: { paidToParticipant: { name: "Camila (1)" }, replayed },
			});
		}
	});

	it("stores one proof object and keeps it after every share is reopened", async () => {
		const first = await expense("Internet", 6_000, "participant_camila", [
			"participant_alvaro",
			"participant_camila",
		]);
		const second = await expense("Agua", 10_000, "participant_camila", [
			"participant_alvaro",
			"participant_camila",
		]);
		const result = await payAllActorDebt(
			"participant_camila",
			await reviewedToken(),
			loadProof,
			ALVARO_ACTOR,
		);
		expect(result.ok && result.val.kind).toBe("paid");

		const proofs = await bindings.database
			.prepare("SELECT share_id, object_key FROM expense_share_payment_proofs ORDER BY share_id")
			.all<{ object_key: string; share_id: string }>();
		expect(proofs.results).toHaveLength(2);
		expect(new Set(proofs.results.map((proof) => proof.object_key)).size).toBe(1);
		const objectKey = proofs.results[0].object_key;
		expect(await bindings.receipts.get(objectKey)).not.toBeNull();

		await setActorPaymentStatus(first.id, "pending", ALVARO_ACTOR);
		await setActorPaymentStatus(second.id, "pending", ALVARO_ACTOR);
		expect(await storedObjectKeys()).toEqual([objectKey]);
	});

	// Each change lands after the confirmation was checked and its proof uploaded, so only the
	// comparison inside the payment transaction can catch it.
	it.each<[string, (first: ExpenseDetail, second: ExpenseDetail) => Promise<unknown>]>([
		[
			"amounts edited to the same total",
			async (first, second) => {
				await edit(first, { amountMinor: 10_000 });
				await edit(second, { amountMinor: 6_000 });
			},
		],
		["a renamed expense", (first) => edit(first, { name: "Internet de julio" })],
		["a new payer", (first) => edit(first, { paidByParticipantId: "participant_alvaro" })],
		[
			"a partial payment",
			() =>
				recordReimbursement(
					{
						amountMinor: 1_000,
						idempotencyKey: "partial",
						paidToParticipantId: "participant_camila",
					},
					ALVARO_ACTOR,
					"hash",
					null,
				),
		],
		["one expense paid", (first) => setActorPaymentStatus(first.id, "paid", ALVARO_ACTOR)],
		["a deleted expense", (first) => softDeleteExpense(TEST_HOUSEHOLD_ID, first.id, "user_camila")],
		["a new expense", () => sharedWithCamila("Gas", 2_000)],
	])("pays nothing after %s and requires confirming the new review", async (_case, change) => {
		const first = await sharedWithCamila("Internet", 6_000);
		const second = await sharedWithCamila("Agua", 10_000);
		const token = await reviewedToken();
		let paidBefore: number | null = null;

		const result = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				await change(first, second);
				paidBefore = await paidShareCount();
				return PROOF;
			},
			ALVARO_ACTOR,
		);

		const refreshed = await review();
		expect(result.ok && result.val).toEqual({ kind: "changed", preview: refreshed });
		expect(refreshed.confirmationToken).not.toBe(token);
		expect(await paidShareCount()).toBe(paidBefore);
		expect(await storedObjectKeys()).toEqual([]);

		const reconfirmed = await payAllActorDebt(
			"participant_camila",
			refreshed.confirmationToken ?? "",
			loadProof,
			ALVARO_ACTOR,
		);
		expect(reconfirmed.ok && reconfirmed.val).toMatchObject({
			kind: "paid",
			payment: {
				amountPaidMinor: refreshed.totalAmountMinor,
				paidExpenseCount: refreshed.expenseCount,
			},
		});
		expect((await review()).confirmationToken).toBeNull();
	});

	it("rechecks reciprocal currency during upload without affecting other pairs or retries", async () => {
		await sharedWithCamila("Internet", 6_000);
		const original = await reviewedToken();
		await payAllActorDebt("participant_camila", original, loadProof, ALVARO_ACTOR);
		await sharedWithCamila("Agua", 4_000);
		const incoming = await expense("Gas", 2_000, "participant_alvaro", [
			"participant_camila",
			"participant_alvaro",
		]);
		await expense("Luz", 8_000, "participant_camila", [
			"participant_trinidad",
			"participant_camila",
		]);
		const token = await reviewedToken();
		const keys = await storedObjectKeys();
		const history = () =>
			bindings.database.prepare("SELECT COUNT(*) FROM expense_history").first<number>("COUNT(*)");
		const before = await history();
		const rejected = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				// The incoming expense isn't in the outgoing confirmation or its version check.
				await bindings.database
					.prepare("UPDATE expenses SET currency='USD' WHERE id=?")
					.bind(incoming.id)
					.run();
				return PROOF;
			},
			ALVARO_ACTOR,
		);
		expect(rejected.ok && rejected.val).toEqual({ kind: "unsupported_currency" });
		expect(await paidShareCount()).toBe(1);
		expect(await storedObjectKeys()).toEqual(keys);
		expect(await history()).toBe(before);
		const retry = await payAllActorDebt("participant_camila", original, null, ALVARO_ACTOR);
		expect(retry.ok && retry.val).toMatchObject({
			kind: "paid",
			payment: { replayed: true, proofAttached: true },
		});
		const other = await review(TRINIDAD_ACTOR);
		const paid = await payAllActorDebt(
			"participant_camila",
			other.confirmationToken!,
			null,
			TRINIDAD_ACTOR,
		);
		expect(paid.ok && paid.val).toMatchObject({
			kind: "paid",
			payment: { amountPaidMinor: 4_000 },
		});
	});

	it("keeps an existing proof if the currency changes while reopening a share", async () => {
		const target = await sharedWithCamila("Agua", 6_000);
		const share = target.shares.find((row) => row.participant.id === ALVARO_ACTOR.participantId)!;
		const attached = await attachPaymentProofToShare(
			share.id,
			PROOF,
			ALVARO_ACTOR,
			share.remainingMinor ?? share.shareAmountMinor,
		);
		expect(attached.kind).toBe("attached");
		const keys = await storedObjectKeys();
		expect(keys).toHaveLength(1);
		state.database = interceptNextBatch(bindings.database, async (commit) => {
			await bindings.database
				.prepare("UPDATE expenses SET currency='USD' WHERE id=?")
				.bind(target.id)
				.run();
			return commit();
		});
		const result = await setActorPaymentStatus(target.id, "pending", ALVARO_ACTOR);
		expect(result.ok && result.val).toEqual({ kind: "unsupported_currency" });
		expect(await paidShareCount()).toBe(1);
		expect(await storedObjectKeys()).toEqual(keys);
		expect(
			await bindings.database
				.prepare("SELECT object_key FROM expense_share_payment_proofs WHERE share_id=?")
				.bind(share.id)
				.first("object_key"),
		).toBe(keys[0]);
	});

	it("records concurrent submissions of one confirmation once, with a single proof", async () => {
		await sharedWithCamila("Internet", 6_000);
		await sharedWithCamila("Agua", 10_000);
		const token = await reviewedToken();
		const results = await Promise.all(
			[1, 2, 3].map(() => payAllActorDebt("participant_camila", token, loadProof, ALVARO_ACTOR)),
		);

		const payments = results.map((result) => {
			if (result.err || result.val.kind !== "paid") throw new Error("Expected the payment.");
			return result.val.payment;
		});
		expect(payments.filter(({ replayed }) => !replayed)).toHaveLength(1);
		expect(new Set(payments.map(({ paidAt }) => paidAt)).size).toBe(1);
		expect(payments.every(({ amountPaidMinor }) => amountPaidMinor === 8_000)).toBe(true);
		const history = await bindings.database
			.prepare("SELECT COUNT(*) AS total FROM expense_history WHERE action = 'share_updated'")
			.first<number>("total");
		expect(history).toBe(2);
		const proofKeys = await bindings.database
			.prepare("SELECT DISTINCT object_key FROM expense_share_payment_proofs")
			.all<{ object_key: string }>();
		expect(proofKeys.results).toHaveLength(1);
		expect(await storedObjectKeys()).toEqual(proofKeys.results.map((row) => row.object_key));
	});

	it("does not attach a late duplicate's proof to the payment that won", async () => {
		const expense = await sharedWithCamila("Internet", 6_000);
		const token = await reviewedToken();
		const late = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				await payAllActorDebt("participant_camila", token, null, ALVARO_ACTOR);
				return PROOF;
			},
			ALVARO_ACTOR,
		);
		expect(late.ok && late.val).toMatchObject({
			kind: "paid",
			payment: { proofAttached: false, replayed: true },
		});
		expect(await storedObjectKeys()).toEqual([]);
		// A proof attached to an individual expense later is not part of the original payment.
		const share = expense.shares.find((s) => s.participant.id === ALVARO_ACTOR.participantId)!;
		expect((await attachPaymentProofToShare(share.id, PROOF, ALVARO_ACTOR, 0)).kind).toBe(
			"attached",
		);
		const retry = await payAllActorDebt("participant_camila", token, null, ALVARO_ACTOR);
		expect(retry.ok && retry.val).toMatchObject({
			kind: "paid",
			payment: { proofAttached: false, replayed: true },
		});
	});

	it("replays a retry without touching later debt, even after the payment is fully reopened", async () => {
		const first = await sharedWithCamila("Internet", 6_000);
		const second = await sharedWithCamila("Agua", 10_000);
		const token = await reviewedToken();
		await payAllActorDebt("participant_camila", token, loadProof, ALVARO_ACTOR);
		await sharedWithCamila("Gas", 2_000);
		await setActorPaymentStatus(first.id, "pending", ALVARO_ACTOR);

		const expiredLink = vi.fn(async () => {
			throw new Error("The temporary file link expired.");
		});
		const retried = await payAllActorDebt("participant_camila", token, expiredLink, ALVARO_ACTOR);
		expect(retried.ok && retried.val).toMatchObject({
			kind: "paid",
			payment: { amountPaidMinor: 8_000, paidExpenseCount: 2, proofAttached: true, replayed: true },
		});
		expect(expiredLink).not.toHaveBeenCalled();
		expect(await review()).toMatchObject({ expenseCount: 2, totalAmountMinor: 4_000 });

		await setActorPaymentStatus(second.id, "pending", ALVARO_ACTOR);
		const late = await payAllActorDebt("participant_camila", token, null, ALVARO_ACTOR);
		expect(late.ok && late.val).toMatchObject({
			kind: "paid",
			payment: {
				amountPaidMinor: 8_000,
				paidAt: retried.ok && retried.val.kind === "paid" ? retried.val.payment.paidAt : "",
				paidExpenseCount: 2,
				proofAttached: true,
				replayed: true,
				unappliedMinor: 8_000,
			},
		});
		expect(await review()).toMatchObject({ expenseCount: 3, totalAmountMinor: 9_000 });
		expect(await paidShareCount()).toBe(0);
	});

	it("reports a committed payment when its database response is lost, keeping the proof", async () => {
		await sharedWithCamila("Internet", 6_000);
		const token = await reviewedToken();
		const result = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				state.database = interceptNextBatch(bindings.database, async (commit) => {
					await commit();
					throw new Error("D1 response lost");
				});
				return PROOF;
			},
			ALVARO_ACTOR,
		);
		expect(result.ok && result.val).toMatchObject({
			kind: "paid",
			payment: { amountPaidMinor: 3_000, proofAttached: true },
		});
		expect(await storedObjectKeys()).toHaveLength(1);
	});

	it("keeps a proof for an unanswered write and accepts the same confirmation again", async () => {
		await sharedWithCamila("Internet", 6_000);
		const token = await reviewedToken();
		let finishPayment!: () => Promise<D1Result[]>;
		const failed = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				state.database = interceptNextBatch(bindings.database, async (commit) => {
					finishPayment = commit;
					throw new Error("D1 unavailable");
				});
				return PROOF;
			},
			ALVARO_ACTOR,
		);
		expect(failed.err && failed.val.kind).toBe("database_error");
		expect(await storedObjectKeys()).toHaveLength(1);
		expect(await paidShareCount()).toBe(0);

		const { receipts } = bindings;
		state.receipts = {
			delete: receipts.delete.bind(receipts),
			put: async () => {
				throw new Error("R2 unavailable");
			},
		} as unknown as R2Bucket;
		const unstored = await payAllActorDebt("participant_camila", token, loadProof, ALVARO_ACTOR);
		expect(unstored.err && unstored.val.kind).toBe("storage_error");
		expect(await paidShareCount()).toBe(0);

		state.receipts = receipts;
		await finishPayment();
		const key = await bindings.database
			.prepare("SELECT object_key FROM expense_share_payment_proofs")
			.first<string>("object_key");
		expect(key).toBeTruthy();
		expect(await storedObjectKeys()).toEqual([key]);
		const retried = await payAllActorDebt("participant_camila", token, loadProof, ALVARO_ACTOR);
		expect(retried.ok && retried.val).toMatchObject({
			kind: "paid",
			payment: { proofAttached: true, replayed: true },
		});
	});

	it("binds a confirmation to its payer, household, and active membership", async () => {
		await expense("Internet", 6_000, "participant_camila", [
			"participant_alvaro",
			"participant_camila",
			"participant_trinidad",
		]);
		const token = await reviewedToken();
		const borrowed = () => payAllActorDebt("participant_camila", token, loadProof, TRINIDAD_ACTOR);
		const beforePayment = await borrowed();
		expect(beforePayment.ok && beforePayment.val.kind).toBe("changed");

		await insertTestHousehold(bindings.database, "household_other", "Otra casa", "other-");
		await prepareTestMembership(bindings.database, {
			householdId: "household_other",
			participantId: "participant_alvaro_other",
			userId: "user_alvaro",
		}).run();
		const otherHousehold = await payAllActorDebt("participant_camila", token, loadProof, {
			householdId: "household_other",
			participantId: "participant_alvaro_other",
			userId: "user_alvaro",
		});
		expect(otherHousehold.ok && otherHousehold.val.kind).toBe("not_found");

		const removed = await payAllActorDebt(
			"participant_camila",
			token,
			async () => {
				await setMembershipActive(0);
				return PROOF;
			},
			ALVARO_ACTOR,
		);
		expect(removed.err && removed.val.kind).toBe("database_error");
		expect(await paidShareCount()).toBe(0);
		expect(await storedObjectKeys()).toEqual([]);

		await setMembershipActive(1);
		const paid = await payAllActorDebt("participant_camila", token, null, ALVARO_ACTOR);
		expect(paid.ok && paid.val.kind).toBe("paid");
		const afterPayment = await borrowed();
		expect(afterPayment.ok && afterPayment.val.kind).toBe("changed");
		expect(await paidShareCount()).toBe(1);
	});

	async function setMembershipActive(active: 0 | 1) {
		await bindings.database
			.prepare("UPDATE participants SET active = ? WHERE id = 'participant_alvaro'")
			.bind(active)
			.run();
	}
});

/** Passes everything to the real D1 binding except how the next batch is answered. */
function interceptNextBatch(
	database: D1Database,
	answer: (commit: () => Promise<D1Result[]>) => Promise<D1Result[]>,
): D1Database {
	let intercepted = false;
	return {
		batch: (statements: D1PreparedStatement[]) => {
			if (intercepted) return database.batch(statements);
			intercepted = true;
			return answer(() => database.batch(statements));
		},
		prepare: database.prepare.bind(database),
	} as unknown as D1Database;
}
