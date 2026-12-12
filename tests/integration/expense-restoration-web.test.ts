import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { POST as restoreRoute } from "@/app/api/expenses/[id]/restore/route";
import { getExpenseHistory } from "@/lib/db/expense-history";
import { updateShareStatus } from "@/lib/db/expense-shares";
import {
	createExpense,
	findExpenseById,
	listExpenses,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { restoreExpense } from "@/lib/db/restore-expense";
import {
	getExpenseHistoryView,
	listDeletedExpenses,
	restoreExpenseForActor,
} from "@/lib/services/expense-history";
import { attachPaymentProofToShare } from "@/lib/services/files";
import type { ExpenseDetail } from "@/lib/types/expense";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const state = vi.hoisted(() => ({
	database: undefined as D1Database | undefined,
	receipts: undefined as R2Bucket | undefined,
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database,
}));

const ALVARO = { householdId: HOME, participantId: "participant_alvaro", userId: "alvaro" };
const CAMILA = { householdId: HOME, participantId: "participant_camila", userId: "camila" };
const EVERYONE = ["participant_alvaro", "participant_camila", "participant_trinidad"];
const DETAILS = {
	currency: "CLP" as const,
	expenseDate: "2026-11-05",
	kindId: "kind-groceries",
	name: "Supermercado",
	paidByParticipantId: "participant_alvaro",
	participantIds: EVERYONE,
};

function signIn(id: string | null) {
	(auth as unknown as Mock).mockResolvedValue(
		id && {
			expires: "2099-01-01T00:00:00.000Z",
			user: { displayName: id, id, username: id },
		},
	);
}

async function confirm(id: string, body: unknown, headers: Record<string, string> = {}) {
	const response = await restoreRoute(
		new Request(`https://expenses.example/api/expenses/${id}/restore`, {
			body: JSON.stringify(body),
			headers: { "content-type": "application/json", ...headers },
			method: "POST",
		}),
		{ params: Promise.resolve({ id }) },
	);
	return { body: await response.json(), status: response.status };
}

describe("web expense history and restoration", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		await insertTestUser(database, {
			displayName: "Alvaro",
			id: "alvaro",
			participantId: ALVARO.participantId,
			role: "admin",
		});
		await insertTestUser(database, {
			displayName: "Camila",
			id: "camila",
			participantId: CAMILA.participantId,
		});
		await insertTestHousehold(database, "household_cabin", "Cabaña", "cabin-");
		await insertTestUser(database, {
			displayName: "Carla",
			householdId: "household_cabin",
			id: "carla",
			participantId: "cabin_carla",
			role: "admin",
		});
		signIn("alvaro");
	});
	afterEach(async () => bindings.dispose());

	async function create(amountMinor = 9_000): Promise<ExpenseDetail> {
		return (await createExpense(HOME, { ...DETAILS, amountMinor }, "alvaro", database)).unwrap();
	}

	async function remove(id: string) {
		expect((await softDeleteExpense(HOME, id, "camila", database)).unwrap()).toBe(true);
	}

	async function view(id: string, before?: number) {
		const result = (await getExpenseHistoryView(ALVARO, id, before, database)).unwrap();
		if (!result) throw new Error("Expected the expense history.");
		return result;
	}

	it("restores only the reviewed version and keeps shares, payments, proofs and audit", async () => {
		await create(3_000);
		const expense = await create();
		const share = expense.shares.find(
			({ participant }) => participant.id === CAMILA.participantId,
		)!;
		const paid = await attachPaymentProofToShare(
			share.id,
			{ bytes: PNG_BYTES, contentType: "image/png", filename: "transferencia.png" },
			CAMILA,
		);
		expect(paid).toMatchObject({ paymentProof: { filename: "transferencia.png" }, status: "paid" });
		const original = (await findExpenseById(HOME, expense.id, database)).unwrap()!;
		await remove(expense.id);
		const reviewed = (await view(expense.id)).restoration!;
		// Trinidad already owes 1.000 from the other expense. Camila paid, so nothing returns for her.
		expect(reviewed).toMatchObject({
			debts: [
				{
					addedMinor: 3_000,
					from: { id: "participant_trinidad" },
					resultingMinor: 4_000,
					to: { id: ALVARO.participantId },
				},
			],
			expenseTotalMinor: 9_000,
			inactiveNames: [],
		});

		// Someone restores, corrects and deletes it again while this review stays open.
		(await restoreExpense(HOME, expense.id, "camila", false, database)).unwrap();
		const corrected = await updateExpense(
			HOME,
			expense.id,
			{ ...DETAILS, amountMinor: 9_000, name: "Feria", resetPaidReimbursements: false },
			{ householdRole: "member", source: "session", userId: "camila" },
			database,
		);
		expect(corrected.unwrap().kind).toBe("updated");
		await remove(expense.id);
		const historyBefore = (
			await getExpenseHistory(HOME, { expenseId: expense.id, limit: 100 })
		).unwrap()!.events.length;

		const stale = await confirm(expense.id, { expectedVersion: reviewed.version });
		expect(stale).toMatchObject({ body: { code: "VERSION_CONFLICT" }, status: 409 });
		expect((await findExpenseById(HOME, expense.id, database)).unwrap()).toBeNull();
		expect(
			(await getExpenseHistory(HOME, { expenseId: expense.id, limit: 100 })).unwrap()!.events,
		).toHaveLength(historyBefore);

		const current = (await view(expense.id)).restoration!;
		const restored = await confirm(expense.id, { expectedVersion: current.version });
		expect(restored).toMatchObject({
			body: { debts: [{ resultingMinor: 4_000 }], status: "restored" },
			status: 200,
		});
		const after = (await findExpenseById(HOME, expense.id, database)).unwrap()!;
		expect(after).toMatchObject({ id: expense.id, name: "Feria", shares: original.shares });
		// Retrying after a lost response neither fails nor records a second restoration.
		expect(await confirm(expense.id, { expectedVersion: current.version })).toMatchObject({
			body: { debts: [], status: "already_active" },
			status: 200,
		});
		const { entries, restoration } = await view(expense.id);
		expect(restoration).toBeNull();
		expect(entries.map(({ actorName, kind }) => `${kind} ${actorName}`)).toEqual([
			"restored Alvaro",
			"deleted Camila",
			"corrected Camila",
			"restored Camila",
			"deleted Camila",
			"payment Camila",
			"registered Alvaro",
		]);
	});

	it("keeps other currencies out of the peso review and refuses to reactivate them", async () => {
		const foreign = await create(30_000);
		await database.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(foreign.id).run();
		const purchase = await create(9_000);
		await remove(purchase.id);
		const review = (await view(purchase.id)).restoration!;
		expect(review.debts.map((debt) => debt.resultingMinor)).toEqual([3_000, 3_000]);
		const confirmed = await confirm(purchase.id, { expectedVersion: review.version });
		expect(confirmed).toMatchObject({ status: 200, body: { debts: review.debts } });

		await remove(foreign.id);
		const deleted = await view(foreign.id);
		expect(deleted.restoration).toBeNull();
		expect(await confirm(foreign.id, { expectedVersion: deleted.expense.version })).toMatchObject({
			status: 422,
			body: { code: "UNSUPPORTED_CURRENCY" },
		});
		expect((await view(foreign.id)).entries).toEqual(deleted.entries);
		expect((await findExpenseById(HOME, foreign.id, database)).unwrap()).toBeNull();
	});

	it("rejects anyone without a session and an active membership in the expense's household", async () => {
		const expense = await create();
		await remove(expense.id);
		const { version } = (await view(expense.id)).restoration!;
		const body = { expectedVersion: version };

		expect((await confirm(expense.id, {})).status).toBe(400);
		signIn(null);
		expect((await confirm(expense.id, body)).status).toBe(401);
		signIn("alvaro");
		expect(
			(await confirm(expense.id, body, { authorization: `Bearer ${"a".repeat(43)}` })).status,
		).toBe(401);
		expect((await confirm(expense.id, body, { "x-depto-account": "camila" })).status).toBe(401);
		expect(
			(await confirm(expense.id, body, { "x-depto-household": "household_cabin" })).status,
		).toBe(409);

		signIn("carla");
		expect((await confirm(expense.id, body)).status).toBe(404);
		const carla = { householdId: "household_cabin", participantId: "cabin_carla", userId: "carla" };
		expect((await getExpenseHistoryView(carla, expense.id)).unwrap()).toBeNull();
		expect((await listDeletedExpenses(carla, 1)).unwrap().expenses).toEqual([]);

		// Camila leaves after her request was authenticated but before the write.
		expect((await endHouseholdMembership(HOME, "camila", database)).unwrap().kind).toBe("updated");
		expect(await restoreExpenseForActor(CAMILA, expense.id, version)).toEqual({
			kind: "forbidden",
		});
		signIn("camila");
		expect((await confirm(expense.id, body)).status).toBe(403);
		expect((await findExpenseById(HOME, expense.id, database)).unwrap()).toBeNull();

		// Her debt still returns, so the person restoring is told that she left.
		expect((await view(expense.id)).restoration).toMatchObject({ inactiveNames: ["Camila"] });
	});

	it("shows each correction whole, with old and new allocations and reverted payments", async () => {
		const expense = await create();
		const share = expense.shares.find(
			({ participant }) => participant.id === CAMILA.participantId,
		)!;
		await updateShareStatus(
			HOME,
			share.id,
			"paid",
			{ id: "camila", participantId: CAMILA.participantId },
			database,
		);
		const corrections = 12;
		for (let index = 1; index <= corrections; index++) {
			const result = await updateExpense(
				HOME,
				expense.id,
				{ ...DETAILS, amountMinor: 9_000 + index * 300, resetPaidReimbursements: true },
				{ householdRole: "admin", source: "session", userId: "alvaro" },
				database,
				new Date(Date.UTC(2027, 0, index)),
			);
			expect(result.unwrap().kind).toBe("updated");
		}

		const pages = [];
		let cursor: number | undefined;
		do {
			const page = await view(expense.id, cursor);
			pages.push(page.entries);
			cursor = page.nextBeforeEventId ?? undefined;
		} while (cursor);
		expect(pages.length).toBeGreaterThan(1);
		const entries = pages.flat();
		expect(entries.map(({ kind }) => kind)).toEqual([
			...Array(corrections).fill("corrected"),
			"payment",
			"registered",
		]);
		// Every correction replaces the three shares. None may look like someone joining or leaving.
		for (const entry of entries.slice(0, corrections)) {
			expect(entry.changes.map(({ label }) => label)).toEqual([
				"Monto",
				"Parte de Alvaro",
				"Parte de Camila",
				"Parte de Trinidad",
			]);
		}
		expect(entries[corrections - 1].changes[2]).toEqual({
			after: "$3.100, por pagar a Alvaro",
			before: "$3.000, reembolsada a Alvaro",
			label: "Parte de Camila",
			note: "Se revirtieron $3.000 ya pagados.",
		});
	});

	it("distinguishes two payers with the same name outside the split, even after one leaves", async () => {
		await database
			.prepare("UPDATE participants SET name='Alex' WHERE id IN (?, ?)")
			.bind(ALVARO.participantId, CAMILA.participantId)
			.run();
		const details = { ...DETAILS, amountMinor: 900, participantIds: ["participant_trinidad"] };
		const expense = (await createExpense(HOME, details, "alvaro", database)).unwrap();
		const result = await updateExpense(
			HOME,
			expense.id,
			{ ...details, paidByParticipantId: CAMILA.participantId, resetPaidReimbursements: false },
			{ householdRole: "admin", source: "session", userId: "alvaro" },
			database,
		);
		expect(result.unwrap().kind).toBe("updated");
		await remove(expense.id);
		expect((await endHouseholdMembership(HOME, "camila", database)).unwrap().kind).toBe("updated");

		const history = await view(expense.id);
		expect(history.deletedBy).toBe("Alex (2)");
		expect(history.expense.payerName).toBe("Alex (2)");
		expect(history.entries[1].actorName).toBe("Alex (1)");
		expect(history.entries[1].changes).toContainEqual({
			label: "Quién pagó",
			before: "Alex (1)",
			after: "Alex (2)",
		});
		expect(history.restoration).toMatchObject({
			debts: [{ to: { name: "Alex (2)" } }],
			inactiveNames: ["Alex (2)"],
		});
	});

	it("shows the previous label, price and offer even when the final shares stay the same", async () => {
		const receipt = (label: string, price: number) => ({
			...DETAILS,
			amountMinor: 900,
			itemization: {
				items: [
					{
						id: "cafe",
						label,
						originalAmountMinor: price,
						lineDiscountMinor: price - 900,
						netAmountMinor: 900,
					},
				],
			},
		});
		const expense = (
			await createExpense(HOME, receipt("Café", 1_000), "alvaro", database)
		).unwrap();
		const result = await updateExpense(
			HOME,
			expense.id,
			{ ...receipt("Café molido", 1_200), resetPaidReimbursements: false },
			{ householdRole: "admin", source: "session", userId: "alvaro" },
			database,
		);
		expect(result.unwrap().kind).toBe("updated");
		const [change] = (await view(expense.id)).entries;
		expect(change.items).toEqual([
			expect.objectContaining({
				before: expect.stringMatching(/Café.*\$1\.000.*\$100/s),
				after: expect.stringMatching(/Café molido.*\$1\.200.*\$300/s),
			}),
		]);
	});

	it("says when tracking started instead of inventing earlier events", async () => {
		const expense = await create();
		await remove(expense.id);
		await database.batch([
			database.prepare("DELETE FROM expense_history"),
			database
				.prepare(
					"INSERT INTO expense_history(expense_id, actor_user_id, occurred_at, action) VALUES (?, 'alvaro', ?, 'created_before_tracking')",
				)
				.bind(expense.id, expense.createdAt),
		]);
		const { deletedBy, entries } = await view(expense.id);
		expect(deletedBy).toBeNull();
		expect(entries).toEqual([
			expect.objectContaining({
				actorName: "Alvaro",
				changes: [],
				kind: "registered",
				note: expect.stringContaining("empezó después"),
			}),
		]);
	});

	it("lists the latest deletion first without changing the order MCP clients page through", async () => {
		const older = await create();
		const newer = (
			await createExpense(
				HOME,
				{ ...DETAILS, amountMinor: 500, expenseDate: "2026-12-01" },
				"alvaro",
				database,
			)
		).unwrap();
		await softDeleteExpense(HOME, newer.id, "alvaro", database, new Date("2026-12-02T00:00:00Z"));
		await softDeleteExpense(HOME, older.id, "camila", database, new Date("2026-12-03T00:00:00Z"));
		const web = (await listDeletedExpenses(ALVARO, 1)).unwrap();
		expect(web.expenses.map(({ id }) => id)).toEqual([older.id, newer.id]);
		expect(Object.fromEntries(web.deletedBy)).toEqual({
			[newer.id]: "Alvaro",
			[older.id]: "Camila",
		});
		const mcp = await listExpenses({ state: "deleted" }, { database, householdId: HOME });
		expect(mcp.unwrap().expenses.map(({ id }) => id)).toEqual([newer.id, older.id]);
	});
});
