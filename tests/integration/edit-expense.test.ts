import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createExpense,
	findExpenseById,
	listExpenses,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { findAvailablePayersForExpense, findParticipantsForExpense } from "@/lib/db/participants";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const NOW = new Date("2026-07-09T20:00:00.000Z");
const EDITOR = { householdRole: "member", source: "session", userId: "user_trinidad" } as const;

describe("expense corrections", () => {
	let bindings: TestBindings;
	beforeEach(async () => {
		bindings = await createTestBindings();
		await insertTestUser(bindings.database, {
			id: EDITOR.userId,
			participantId: "participant_trinidad",
		});
		await insertTestUser(bindings.database, {
			displayName: "Alvaro",
			id: "user_alvaro",
			participantId: "participant_alvaro",
			username: "alvaro",
		});
		await insertTestUser(bindings.database, {
			displayName: "Camila",
			id: "user_camila",
			participantId: "participant_camila",
			username: "camila",
		});
	});
	afterEach(async () => bindings.dispose());

	it("preserves paid state for descriptive edits and requires confirmation for financial edits", async () => {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 9_000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-09",
				name: "Gas",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw new Error("fixture failed");
		const paid = await updateShareStatus(
			TEST_HOUSEHOLD_ID,
			created.val.shares[1].id,
			"paid",
			{ id: "user_camila", participantId: "participant_camila" },
			bindings.database,
			NOW,
		);
		expect(paid.ok && paid.val.kind).toBe("updated");
		const descriptive = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 9_000,
				currency: "CLP",
				kindId: "kind-gas",
				description: "Julio",
				expenseDate: "2026-07-08",
				name: "Gas de casa",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
				resetPaidReimbursements: false,
			},
			EDITOR,
			bindings.database,
			NOW,
		);
		expect(descriptive.ok && descriptive.val.kind).toBe("updated");
		if (descriptive.err || descriptive.val.kind !== "updated") return;
		expect(descriptive.val.expense.shares[1].status).toBe("paid");
		expect(descriptive.val.expense.kind.name).toBe("Gas");

		const conflict = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 10_000,
				currency: "CLP",
				kindId: "kind-other",
				description: "Julio",
				expenseDate: "2026-07-08",
				name: "Gas de casa",
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
				resetPaidReimbursements: false,
			},
			EDITOR,
			bindings.database,
			NOW,
		);
		expect(conflict.ok && conflict.val.kind).toBe("paid_reset_required");
		const unchanged = await findExpenseById(TEST_HOUSEHOLD_ID, created.val.id, bindings.database);
		expect(unchanged.ok && unchanged.val?.amountMinor).toBe(9_000);

		const confirmed = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 10_000,
				currency: "CLP",
				kindId: "kind-other",
				description: "Julio",
				expenseDate: "2026-07-08",
				name: "Gas de casa",
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
				resetPaidReimbursements: true,
			},
			EDITOR,
			bindings.database,
			NOW,
		);
		expect(confirmed.ok && confirmed.val.kind).toBe("updated");
		if (confirmed.err || confirmed.val.kind !== "updated") return;
		expect(confirmed.val.expense.shares.map((share) => share.shareAmountMinor)).toEqual([
			3334, 3333, 3333,
		]);
		expect(confirmed.val.expense.shares.map((share) => share.status)).toEqual([
			"pending",
			"settled",
			"pending",
		]);
	});

	it("renames and details a product of an older receipt without moving its odd peso or its payment", async () => {
		const people = ["participant_alvaro", "participant_camila"];
		const purchase = {
			amountMinor: 1_001,
			currency: "CLP" as const,
			expenseDate: "2026-07-09",
			itemization: { items: [{ id: "pan", label: "Pan", netAmountMinor: 1_001 }] },
			kindId: "kind-other",
			name: "Feria",
			paidByParticipantId: "participant_alvaro",
			participantIds: people,
		};
		const { database } = bindings;
		const created = (
			await createExpense(TEST_HOUSEHOLD_ID, purchase, "user_alvaro", database, NOW)
		).unwrap();
		const amounts = created.shares.map((share) => share.shareAmountMinor);
		// An earlier rounding gave the last peso to the other person, and only the products say how.
		const older = [...amounts].reverse();
		await database.batch([
			database
				.prepare(
					`UPDATE expenses SET itemization = json_remove(json_set(itemization,
					 '$.items[0].shareAllocations[0].shareAmountMinor', ?,
					 '$.items[0].shareAllocations[1].shareAmountMinor', ?), '$.discountMinor') WHERE id = ?`,
				)
				.bind(...older, created.id),
			...created.shares.map((share, index) =>
				database
					.prepare("UPDATE expense_shares SET share_amount_minor = ? WHERE id = ?")
					.bind(older[index], share.id),
			),
		]);
		const paid = (
			await updateShareStatus(
				TEST_HOUSEHOLD_ID,
				created.shares[1].id,
				"paid",
				{ id: "user_camila", participantId: "participant_camila" },
				database,
				NOW,
				older[1],
			)
		).unwrap();
		expect(paid.kind).toBe("updated");

		const product = { quantityMilli: 345, quantityUnit: "kg" as const };
		async function correct(label: string, netAmountMinor: number, defaults = people) {
			const result = await updateExpense(
				TEST_HOUSEHOLD_ID,
				created.id,
				{
					...purchase,
					amountMinor: netAmountMinor,
					participantIds: defaults,
					itemization: {
						items: [{ id: "pan", label, netAmountMinor, product, participantIds: people }],
					},
					resetPaidReimbursements: false,
				},
				EDITOR,
				database,
				NOW,
			);
			return result.unwrap();
		}
		expect(await correct("Pan amasado", 1_001)).toMatchObject({
			expense: {
				itemization: {
					items: [
						{
							label: "Pan amasado",
							product,
							shareAllocations: older.map((shareAmountMinor) => ({ shareAmountMinor })),
						},
					],
				},
				shares: [
					{ shareAmountMinor: older[0] },
					{ shareAmountMinor: older[1], id: created.shares[1].id, status: "paid" },
				],
			},
			kind: "updated",
		});
		// Unused defaults change the zero shares on the ledger, never the historical allocation.
		expect(await correct("Pan amasado", 1_001, [...people, "participant_trinidad"])).toMatchObject({
			kind: "updated",
			expense: {
				shares: [
					{ shareAmountMinor: older[0] },
					{ id: created.shares[1].id, shareAmountMinor: older[1], status: "paid" },
					{ participant: { id: "participant_trinidad" }, shareAmountMinor: 0 },
				],
			},
		});
		expect(await correct("Pan amasado", 1_001, [people[0]])).toMatchObject({
			kind: "updated",
			expense: {
				itemization: { defaultParticipantIds: [people[0]] },
				shares: [
					{ shareAmountMinor: older[0] },
					{ id: created.shares[1].id, shareAmountMinor: older[1], status: "paid" },
				],
			},
		});
		// Another price is another division, so the payment needs a decision again.
		expect(await correct("Pan amasado", 1_200)).toEqual({ kind: "paid_reset_required" });
	});

	it("changes product details without moving a share, and keeps them for clients that omit them", async () => {
		const common = {
			amountMinor: 2_899,
			currency: "CLP" as const,
			expenseDate: "2026-07-09",
			kindId: "kind-other",
			name: "Supermercado",
			paidByParticipantId: "participant_alvaro",
			participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
		};
		const bread = { id: "pan", label: "Pan", netAmountMinor: 1_000 };
		const milk = { id: "leche", label: "Leche", netAmountMinor: 2_000 };
		const product = { quantityMilli: 2_000, quantityUnit: "un" as const };
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{ ...common, itemization: { discountMinor: 101, items: [bread, milk] } },
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw new Error("fixture failed");
		const paid = await updateShareStatus(
			TEST_HOUSEHOLD_ID,
			created.val.shares[1].id,
			"paid",
			{ id: "user_camila", participantId: "participant_camila" },
			bindings.database,
			NOW,
		);
		expect(paid.ok && paid.val.kind).toBe("updated");
		const { shares } = (
			await findExpenseById(TEST_HOUSEHOLD_ID, created.val.id, bindings.database)
		).unwrap()!;

		const save = async (
			items: NonNullable<Parameters<typeof updateExpense>[2]["itemization"]>["items"],
		) => {
			const result = await updateExpense(
				TEST_HOUSEHOLD_ID,
				created.val.id,
				{ ...common, itemization: { discountMinor: 101, items }, resetPaidReimbursements: false },
				EDITOR,
				bindings.database,
				NOW,
			);
			if (result.err || result.val.kind !== "updated") throw new Error("expected an update");
			// The payment would be lost if anything about the division had been recorded again.
			expect(result.val.expense.shares).toEqual(shares);
			return result.val.expense.itemization!.items.map((item) => item.product);
		};
		expect(await save([bread, { ...milk, product }])).toEqual([undefined, product]);
		// A page opened before the update sends its lines without the field.
		expect(await save([bread, { ...milk, label: "Leche entera" }])).toEqual([undefined, product]);
		expect(await save([bread, { ...milk, product: null }])).toEqual([undefined, undefined]);
	});

	it("soft deletes without removing the row or receipt metadata", async () => {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 3_000,
				currency: "CLP",
				kindId: "kind-other",
				expenseDate: "2026-07-09",
				name: "Pan",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw new Error("fixture failed");
		await bindings.database
			.prepare(
				"UPDATE expenses SET receipt_object_key = ?, receipt_filename = ?, receipt_content_type = ?, receipt_size_bytes = ? WHERE id = ?",
			)
			.bind("receipts/a.pdf", "a.pdf", "application/pdf", 10, created.val.id)
			.run();
		expect(
			(
				await softDeleteExpense(
					TEST_HOUSEHOLD_ID,
					created.val.id,
					EDITOR.userId,
					bindings.database,
					NOW,
				)
			).val,
		).toEqual({ kind: "deleted" });
		const page = await listExpenses(
			{},
			{ database: bindings.database, householdId: TEST_HOUSEHOLD_ID },
		);
		expect(page.ok).toBe(true);
		if (page.err) return;
		expect(page.val.total).toBe(0);
		expect(
			(await findExpenseById(TEST_HOUSEHOLD_ID, created.val.id, bindings.database)).val,
		).toBeNull();
		const retained = await bindings.database
			.prepare("SELECT deleted_at, receipt_object_key FROM expenses WHERE id = ?")
			.bind(created.val.id)
			.first<{ deleted_at: string; receipt_object_key: string }>();
		expect(retained).toMatchObject({
			deleted_at: NOW.toISOString(),
			receipt_object_key: "receipts/a.pdf",
		});
	});

	it("moves an equal expense to an active payer outside the share recipients", async () => {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-09",
				kindId: "kind-other",
				name: "Compra original",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw new Error("fixture failed");

		const updated = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-09",
				kindId: "kind-other",
				name: "Compra corregida",
				paidByParticipantId: "participant_trinidad",
				participantIds: ["participant_alvaro", "participant_camila"],
				resetPaidReimbursements: false,
				splitMode: "equal",
			},
			EDITOR,
			bindings.database,
			NOW,
		);

		expect(updated.ok && updated.val.kind).toBe("updated");
		if (updated.err || updated.val.kind !== "updated") return;
		expect(updated.val.expense.payer.id).toBe("participant_trinidad");
		expect(updated.val.expense.shares.map((share) => share.participant.id)).toEqual([
			"participant_alvaro",
			"participant_camila",
		]);
		expect(updated.val.expense.shares.map((share) => share.status)).toEqual(["pending", "pending"]);
		expect(updated.val.expense.shares.map((share) => share.paidToParticipantId)).toEqual([
			"participant_trinidad",
			"participant_trinidad",
		]);
	});

	it("keeps an inactive current external payer editable but excludes inactive former recipients as payers", async () => {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-09",
				kindId: "kind-other",
				name: "Compra histórica",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila", "participant_trinidad"],
			},
			"user_alvaro",
			bindings.database,
			NOW,
		);
		if (created.err) throw new Error("fixture failed");
		await bindings.database
			.prepare("UPDATE participants SET active = 0 WHERE id IN (?, ?)")
			.bind("participant_alvaro", "participant_camila")
			.run();

		const recipients = await findParticipantsForExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			bindings.database,
		);
		const payers = await findAvailablePayersForExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			bindings.database,
		);
		expect(recipients.unwrap()).toMatchObject([
			{ id: "participant_camila", active: false },
			{ id: "participant_trinidad", active: true },
		]);
		expect(payers.unwrap()).toMatchObject([
			{ id: "participant_alvaro", active: false },
			{ id: "participant_trinidad", active: true },
		]);

		const descriptive = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 10_000,
				currency: "CLP",
				description: "Conserva el pagador histórico",
				expenseDate: "2026-07-09",
				kindId: "kind-other",
				name: "Compra histórica corregida",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila", "participant_trinidad"],
				resetPaidReimbursements: false,
				splitMode: "equal",
			},
			EDITOR,
			bindings.database,
			NOW,
		);
		expect(descriptive.ok && descriptive.val.kind).toBe("updated");

		const invalidPayer = await updateExpense(
			TEST_HOUSEHOLD_ID,
			created.val.id,
			{
				amountMinor: 10_000,
				currency: "CLP",
				expenseDate: "2026-07-09",
				kindId: "kind-other",
				name: "Pagador inactivo inválido",
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_camila", "participant_trinidad"],
				resetPaidReimbursements: false,
				splitMode: "equal",
			},
			EDITOR,
			bindings.database,
			NOW,
		);
		expect(invalidPayer.err).toBe(true);
	});
});
