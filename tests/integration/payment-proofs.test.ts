import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paymentReview } from "@/lib/const/payment-proofs";
import {
	createExpense,
	findExpenseById,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { findExpensePaymentProof, recordReimbursement } from "@/lib/db/reimbursements";
import {
	attachSharePaymentProof,
	findSharePaymentProof,
	type ShareMutationActor,
	updateShareStatus,
} from "@/lib/db/expense-shares";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { prepareTestAccount, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-11T14:00:00.000Z");
const HOUSEHOLD = TEST_HOUSEHOLD_ID;
const OWNER: ShareMutationActor = { id: "user_camila", participantId: "participant_camila" };
const OTHER_USER: ShareMutationActor = {
	id: "user_trinidad",
	participantId: "participant_trinidad",
};
const ADMIN: ShareMutationActor = { id: "user_admin", participantId: "participant_admin" };
const reader = {
	householdId: HOUSEHOLD,
	userId: OTHER_USER.id,
	participantId: OTHER_USER.participantId,
};

describe("share payment proofs", () => {
	let bindings: TestBindings;
	let debtorShareId: string;
	let expenseId: string;

	beforeEach(async () => {
		bindings = await createTestBindings();
		const members = [
			["user_alvaro", "Alvaro", "participant_alvaro", "member"],
			["user_camila", "Camila", "participant_camila", "member"],
			["user_trinidad", "Trinidad", "participant_trinidad", "member"],
			["user_admin", "Admin", "participant_admin", "admin"],
		] as const;
		await bindings.database.batch([
			...members.map(([id, displayName]) =>
				prepareTestAccount(bindings.database, { displayName, id }),
			),
			...members.map(([userId, name, participantId, role]) =>
				prepareTestMembership(bindings.database, { name, participantId, role, userId }),
			),
		]);
		const created = await createExpense(
			HOUSEHOLD,
			{
				amountMinor: 9_000,
				currency: "CLP",
				expenseDate: "2026-07-11",
				kindId: "kind-other",
				name: "Internet",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw created.val;
		expenseId = created.val.id;
		debtorShareId = created.val.shares.find(
			(share) => share.participant.id === "participant_camila",
		)!.id;
	});

	afterEach(async () => bindings.dispose());

	/** Follows the expense's proof history the way a reader does: list it, then open each file. */
	async function previousObjectKeys() {
		const expense = await findExpenseById(HOUSEHOLD, expenseId, bindings.database);
		return Promise.all(
			expense.unwrap()!.previousPaymentProofs!.map(async ({ id }) => {
				const proof = await findExpensePaymentProof(reader, expenseId, id, bindings.database);
				return proof.unwrap()?.objectKey;
			}),
		);
	}

	it("allows the owner to mark paid with proof and replace it without changing payment audit", async () => {
		const first = await attachSharePaymentProof(
			HOUSEHOLD,
			debtorShareId,
			{
				contentType: "image/png",
				filename: "primera.png",
				objectKey: "payment-proofs/first.png",
				sizeBytes: 10,
			},
			OWNER,
			bindings.database,
			NOW,
		);
		expect(first.ok && first.val.kind).toBe("updated");
		if (first.err || first.val.kind !== "updated") return;
		expect(first.val.share).toMatchObject({
			markedByUserId: OWNER.id,
			paidAt: NOW.toISOString(),
			paymentProof: {
				filename: "primera.png",
				uploadedAt: NOW.toISOString(),
				uploadedByUserId: OWNER.id,
			},
			status: "paid",
		});

		const replacedAt = new Date(NOW.getTime() + 1_000);
		const replacement = await attachSharePaymentProof(
			HOUSEHOLD,
			debtorShareId,
			{
				contentType: "image/jpeg",
				filename: "segunda.jpg",
				objectKey: "payment-proofs/second.jpg",
				sizeBytes: 20,
			},
			OWNER,
			bindings.database,
			replacedAt,
		);
		expect(replacement.ok && replacement.val.kind).toBe("updated");
		if (replacement.err || replacement.val.kind !== "updated") return;
		expect(replacement.val.share.paidAt).toBe(NOW.toISOString());
		expect(replacement.val.share.markedByUserId).toBe(OWNER.id);
		expect(replacement.val.share.paymentProof?.filename).toBe("segunda.jpg");
		expect(await previousObjectKeys()).toEqual(["payment-proofs/first.png"]);
		const current = async () =>
			(await findSharePaymentProof(reader, debtorShareId, bindings.database)).unwrap();
		expect((await current())?.objectKey).toBe("payment-proofs/second.jpg");
		await bindings.database
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(reader.participantId)
			.run();
		expect(await current()).toBeNull();
		expect(await previousObjectKeys()).toEqual([undefined]);
	});

	it("restricts mutation to the share owner, even for admins, and supports optional proofless payment", async () => {
		for (const actor of [OTHER_USER, ADMIN]) {
			const forbidden = await updateShareStatus(
				HOUSEHOLD,
				debtorShareId,
				"paid",
				actor,
				bindings.database,
				NOW,
			);
			expect(forbidden.ok && forbidden.val.kind).toBe("forbidden");
		}
		const adminProof = await attachSharePaymentProof(
			HOUSEHOLD,
			debtorShareId,
			{
				contentType: "image/png",
				filename: "admin.png",
				objectKey: "payment-proofs/admin.png",
				sizeBytes: 10,
			},
			ADMIN,
			bindings.database,
			NOW,
		);
		expect(adminProof.ok && adminProof.val.kind).toBe("forbidden");

		const paid = await updateShareStatus(
			HOUSEHOLD,
			debtorShareId,
			"paid",
			OWNER,
			bindings.database,
			NOW,
		);
		expect(paid.ok && paid.val.kind).toBe("updated");
		if (paid.err || paid.val.kind !== "updated") return;
		expect(paid.val.share.paymentProof).toBeNull();
		expect(paid.val.share.markedByUserId).toBe(OWNER.id);
	});

	it("stops showing the proof on reversion and keeps it in the expense's history", async () => {
		const attached = await attachSharePaymentProof(
			HOUSEHOLD,
			debtorShareId,
			{
				contentType: "image/webp",
				filename: "pago.webp",
				objectKey: "payment-proofs/current.webp",
				sizeBytes: 12,
			},
			OWNER,
			bindings.database,
			NOW,
		);
		if (attached.err || attached.val.kind !== "updated") throw new Error("fixture failed");

		const pending = await updateShareStatus(
			HOUSEHOLD,
			debtorShareId,
			"pending",
			OWNER,
			bindings.database,
			new Date(NOW.getTime() + 1_000),
			0,
			paymentReview(attached.val.share),
		);
		expect(pending.ok && pending.val.kind).toBe("updated");
		if (pending.err || pending.val.kind !== "updated") return;
		expect(pending.val.share).toMatchObject({
			markedByUserId: null,
			paidAt: null,
			paymentProof: null,
			status: "pending",
		});
		const proof = await findSharePaymentProof(reader, debtorShareId, bindings.database);
		expect(proof.ok && proof.val).toBeNull();
		expect(await previousObjectKeys()).toEqual(["payment-proofs/current.webp"]);
	});

	// The share owed 3,000 or nothing when the upload started, and changed before it finished.
	it.each([
		["reopened", 0, 9_000],
		["recalculated", 3_000, 12_000],
	])("does not pay a share that was %s during the upload", async (_case, reviewed, amountMinor) => {
		const stale = (
			await attachSharePaymentProof(
				HOUSEHOLD,
				debtorShareId,
				{
					contentType: "image/png",
					filename: "tarde.png",
					objectKey: "payment-proofs/late.png",
					sizeBytes: 10,
				},
				OWNER,
				databaseThat(async () => {
					await bindings.database
						.prepare("UPDATE expense_shares SET share_amount_minor = ? WHERE id = ?")
						.bind(amountMinor / 3, debtorShareId)
						.run();
				}),
				NOW,
				reviewed,
			)
		).unwrap();
		expect(stale).toEqual({ kind: "changed" });
		const expense = (await findExpenseById(HOUSEHOLD, expenseId, bindings.database)).unwrap()!;
		expect(expense.shares.find(({ id }) => id === debtorShareId)).toMatchObject({
			paymentProof: null,
			status: "pending",
		});
		expect(expense.reimbursements).toEqual([]);
		expect(expense.previousPaymentProofs).toEqual([]);
	});

	it("never attaches an upload to a payment recorded while it was in progress", async () => {
		const transfer = (amountMinor: number, objectKey: string) =>
			recordReimbursement(
				{ amountMinor, idempotencyKey: objectKey, paidToParticipantId: "participant_alvaro" },
				{ householdId: HOUSEHOLD, participantId: OWNER.participantId, userId: OWNER.id },
				objectKey,
				{ contentType: "image/png", filename: "banco.png", objectKey, sizeBytes: 10 },
				bindings.database,
			);
		const upload = async (objectKey: string, reviewed: number, database = bindings.database) =>
			(
				await attachSharePaymentProof(
					HOUSEHOLD,
					debtorShareId,
					{ contentType: "image/png", filename: "cuota.png", objectKey, sizeBytes: 10 },
					OWNER,
					database,
					undefined,
					reviewed,
				)
			).unwrap();
		const proofs = async () =>
			(
				await bindings.database
					.prepare("SELECT object_key FROM reimbursement_proofs ORDER BY id")
					.all<{ object_key: string }>()
			).results.map(({ object_key }) => object_key);

		await transfer(1_000, "partial");
		const racing = databaseThat(async () => {
			await transfer(2_000, "competing");
		});
		expect(await upload("late", 2_000, racing)).toEqual({ kind: "changed" });
		expect(await proofs()).toEqual(["partial", "competing"]);

		// Adding a file to a payment reviewed as paid is still possible, and so is a first payment.
		const replacement = await upload("replacement", 0);
		if (replacement.kind !== "updated") throw new Error("Expected a proof.");
		const reopened = await updateShareStatus(
			HOUSEHOLD,
			debtorShareId,
			"pending",
			OWNER,
			bindings.database,
			undefined,
			0,
			paymentReview(replacement.share),
		);
		expect(reopened.unwrap()).toMatchObject({ share: { remainingMinor: 3_000 } });
		expect(await upload("first", 3_000)).toMatchObject({ share: { status: "paid" } });
		expect(await proofs()).toEqual(["partial", "competing", "replacement", "first"]);
	});

	/** Runs `change` after the share was read and just before the attachment commits. */
	function databaseThat(change: () => Promise<void>): D1Database {
		const { database } = bindings;
		return {
			batch: async (statements: D1PreparedStatement[]) => {
				await change();
				return database.batch(statements);
			},
			prepare: database.prepare.bind(database),
		} as unknown as D1Database;
	}

	it("keeps the proof after recalculation and after soft delete", async () => {
		const attached = await attachSharePaymentProof(
			HOUSEHOLD,
			debtorShareId,
			{
				contentType: "image/png",
				filename: "recalculo.png",
				objectKey: "payment-proofs/recalculation.png",
				sizeBytes: 14,
			},
			OWNER,
			bindings.database,
			NOW,
		);
		if (attached.err || attached.val.kind !== "updated") throw new Error("fixture failed");

		const recalculated = await updateExpense(
			HOUSEHOLD,
			expenseId,
			{
				amountMinor: 12_000,
				currency: "CLP",
				expenseDate: "2026-07-11",
				kindId: "kind-other",
				name: "Internet",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
				resetPaidReimbursements: true,
			},
			{ householdRole: "member", source: "session", userId: OWNER.id },
			bindings.database,
			NOW,
		);
		expect(recalculated.ok && recalculated.val.kind).toBe("updated");
		if (recalculated.err || recalculated.val.kind !== "updated") return;
		expect(recalculated.val.expense.shares.every((share) => share.paymentProof === null)).toBe(
			true,
		);
		expect(await previousObjectKeys()).toEqual(["payment-proofs/recalculation.png"]);

		const newCamilaShare = recalculated.val.expense.shares.find(
			(share) => share.participant.id === "participant_camila",
		)!;
		const retained = await attachSharePaymentProof(
			HOUSEHOLD,
			newCamilaShare.id,
			{
				contentType: "image/webp",
				filename: "auditoria.webp",
				objectKey: "payment-proofs/audit.webp",
				sizeBytes: 15,
			},
			OWNER,
			bindings.database,
			NOW,
		);
		if (retained.err || retained.val.kind !== "updated") throw new Error("fixture failed");
		expect(
			(
				await softDeleteExpense(
					HOUSEHOLD,
					expenseId,
					OWNER.id,
					bindings.database,
					NOW,
					(await findExpenseById(HOUSEHOLD, expenseId, bindings.database)).unwrap()!.version,
					"cancel",
				)
			).val,
		).toEqual({ kind: "deleted" });
		expect(
			(await findSharePaymentProof(reader, newCamilaShare.id, bindings.database)).val,
		).toBeNull();
		expect(
			await bindings.database
				.prepare("SELECT object_key FROM reimbursement_proofs WHERE share_id = ?")
				.bind(newCamilaShare.id)
				.first<{ object_key: string }>(),
		).toEqual({ object_key: "payment-proofs/audit.webp" });
	});
});
