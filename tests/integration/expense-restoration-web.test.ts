import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { POST as restoreRoute } from "@/app/api/expenses/[id]/restore/route";
import * as audit from "@/lib/db/expense-audit";
import { expenseActorBatch, getExpenseHistory } from "@/lib/db/expense-history";
import { updateShareStatus } from "@/lib/db/expense-shares";
import {
	createExpense,
	findExpenseById,
	listExpenses,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { recordReimbursement } from "@/lib/db/reimbursements";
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
		// A pre-0031 deletion left paid shares and their proofs in place.
		const now = new Date().toISOString();
		await expenseActorBatch(database, HOME, "camila", now, [
			database.prepare("UPDATE expenses SET deleted_at=? WHERE id=?").bind(now, id),
		]);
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
			share.remainingMinor ?? share.shareAmountMinor,
		);
		expect(paid).toMatchObject({
			kind: "attached",
			share: { paymentProof: { filename: "transferencia.png" }, status: "paid" },
		});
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
			inactiveParticipants: [],
			payer: { name: "Alvaro", shareMinor: 3_000 },
			payments: [{ from: { name: "Camila" }, amountMinor: 3_000, fullyPaid: true }],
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

	it.each(["payer", "paid participant"])(
		"requires a new review when the %s leaves even though nobody owes money",
		async (role) => {
			const payer = role === "payer" ? CAMILA : ALVARO;
			const debtor = role === "payer" ? ALVARO : CAMILA;
			const expense = (
				await createExpense(
					HOME,
					{
						...DETAILS,
						amountMinor: 900,
						paidByParticipantId: payer.participantId,
						participantIds: [debtor.participantId],
						initialPaidParticipantIds: [debtor.participantId],
					},
					"alvaro",
					database,
				)
			).unwrap();
			await remove(expense.id);
			const before = await view(expense.id);
			const expectedVersion = before.expense.version;
			expect(before.restoration).toMatchObject({
				debts: [],
				inactiveParticipants: [],
				payer: { id: payer.participantId, shareMinor: null },
				payments: [{ from: { id: debtor.participantId }, amountMinor: 900, fullyPaid: true }],
			});
			expect((await endHouseholdMembership(HOME, "camila", database)).unwrap().kind).toBe(
				"updated",
			);
			// Leaving changes the displayed name. Refused confirmations must add no events.
			const afterDeparture = await view(expense.id);
			expect(afterDeparture.entries).toHaveLength(before.entries.length);
			// Missing IDs mean the member reviewed an empty set. An unrelated ID cannot stand in.
			for (const expectedInactiveParticipantIds of [undefined, ["cabin_carla"]]) {
				expect(
					await confirm(expense.id, { expectedVersion, expectedInactiveParticipantIds }),
				).toMatchObject({
					body: { code: "VERSION_CONFLICT", message: expect.stringContaining("quién participa") },
					status: 409,
				});
			}
			const fresh = await view(expense.id);
			expect(fresh.entries).toEqual(afterDeparture.entries);
			expect(fresh.restoration).toMatchObject({
				version: expectedVersion,
				inactiveParticipants: [{ name: "Camila (ya no está en la casa)" }],
			});
			const reviewed = { expectedVersion, expectedInactiveParticipantIds: [CAMILA.participantId] };
			await database
				.prepare("UPDATE participants SET active=1, left_at=NULL WHERE id=?")
				.bind(CAMILA.participantId)
				.run();
			expect((await confirm(expense.id, reviewed)).status).toBe(409);
			expect((await endHouseholdMembership(HOME, "camila", database)).unwrap().kind).toBe(
				"updated",
			);
			expect(await confirm(expense.id, reviewed)).toMatchObject({ body: { status: "restored" } });
			expect(await confirm(expense.id, { expectedVersion })).toMatchObject({
				body: { status: "already_active" },
			});
			expect(
				(await view(expense.id)).entries.filter(({ kind }) => kind === "restored"),
			).toHaveLength(1);
		},
	);

	it.each(["leaves", "rejoins"])(
		"names and flags the same Alex when the one who paid part %s during the review",
		async (change) => {
			const payerId = "participant_trinidad";
			await database
				.prepare("UPDATE participants SET name='Alex' WHERE id IN (?, ?)")
				.bind(CAMILA.participantId, payerId)
				.run();
			const details = {
				...DETAILS,
				amountMinor: 6_000,
				paidByParticipantId: payerId,
				participantIds: [ALVARO.participantId, CAMILA.participantId],
			};
			const expense = (await createExpense(HOME, details, "alvaro", database)).unwrap();
			const payment = await recordReimbursement(
				{ paidToParticipantId: payerId, amountMinor: 750, idempotencyKey: "part" },
				CAMILA,
				"hash",
				null,
				database,
			);
			expect(payment.kind).toBe("recorded");
			await remove(expense.id);

			const leave = async () =>
				expect((await endHouseholdMembership(HOME, "camila", database)).unwrap().kind).toBe(
					"updated",
				);
			const rejoin = () =>
				database
					.prepare("UPDATE participants SET active=1, left_at=NULL WHERE id=?")
					.bind(CAMILA.participantId)
					.run();
			const review = (debtorName: string, payerName: string, former: boolean) => {
				const debtor = { id: CAMILA.participantId, name: debtorName };
				return {
					debts: expect.arrayContaining([
						expect.objectContaining({
							addedMinor: 2_250,
							from: debtor,
							to: { id: payerId, name: payerName },
						}),
					]),
					inactiveParticipants: former ? [debtor] : [],
					payer: { id: payerId, name: payerName, shareMinor: null },
					payments: [{ amountMinor: 750, from: debtor, fullyPaid: false }],
				};
			};
			const asMember = review("Alex (1)", "Alex (2)", false);
			const asFormer = review("Alex (ya no está en la casa)", "Alex", true);
			const [seen, current] = change === "leaves" ? [asMember, asFormer] : [asFormer, asMember];
			if (change === "rejoins") await leave();

			const readNames = audit.readHistoryNames;
			const read = vi.spyOn(audit, "readHistoryNames").mockImplementationOnce(async (...input) => {
				const names = await readNames(...input);
				await (change === "leaves" ? leave() : rejoin());
				return names;
			});
			const reviewed = await view(expense.id).finally(() => read.mockRestore());
			expect(reviewed.restoration).toMatchObject(seen);

			const confirmReview = ({ restoration }: typeof reviewed) =>
				confirm(expense.id, {
					expectedVersion: restoration!.version,
					expectedInactiveParticipantIds: restoration!.inactiveParticipants.map(({ id }) => id),
				});
			// The people no longer match what was on screen, so nothing is restored yet.
			expect((await confirmReview(reviewed)).status).toBe(409);
			const fresh = await view(expense.id);
			expect(fresh.restoration).toMatchObject(current);
			expect(await confirmReview(fresh)).toMatchObject({ body: { status: "restored" } });
		},
	);

	it("reports a committed restore even when the new balances cannot be read", async () => {
		const expense = await create();
		await remove(expense.id);
		const expectedVersion = (await view(expense.id)).expense.version;
		const read = vi
			.spyOn(audit, "readOutstandingDebts")
			.mockRejectedValueOnce(new Error("timeout"));
		try {
			expect(await confirm(expense.id, { expectedVersion })).toEqual({
				body: { debts: [], status: "restored" },
				status: 200,
			});
		} finally {
			read.mockRestore();
		}
		expect((await view(expense.id)).expense.deletedAt).toBeNull();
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

		// An already deleted legacy expense, independent of today's deletion policy.
		await database
			.prepare("UPDATE expenses SET deleted_at = ? WHERE id = ?")
			.bind("2026-11-06T12:00:00.000Z", foreign.id)
			.run();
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
		const body = { expectedVersion: version, expectedInactiveParticipantIds: [] };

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
		expect(await restoreExpenseForActor(CAMILA, expense.id, body)).toEqual({
			kind: "forbidden",
		});
		signIn("camila");
		expect((await confirm(expense.id, body)).status).toBe(403);
		expect((await findExpenseById(HOME, expense.id, database)).unwrap()).toBeNull();

		// Her debt still returns, so the person restoring is told that she left.
		expect((await view(expense.id)).restoration).toMatchObject({
			inactiveParticipants: [{ name: "Camila (ya no está en la casa)" }],
		});
	});

	it("shows each correction whole without reporting the same payment again", async () => {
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
			expect(entry.changes.slice(0, 4).map(({ label }) => label)).toEqual([
				"Monto",
				"Parte de Alvaro",
				"Parte de Camila",
				"Parte de Trinidad",
			]);
		}
		const firstCorrection = entries[corrections - 1];
		expect(firstCorrection.changes[2]).toEqual({
			after: "$3.100, quedan $100 por pagar a Alvaro",
			before: "$3.000, reembolsada a Alvaro",
			label: "Parte de Camila",
		});
		for (const edit of entries.slice(0, corrections)) expect(edit.changes).toHaveLength(4);
		await remove(expense.id);
		expect((await view(expense.id)).restoration?.payments).toMatchObject([
			{ amountMinor: 3000, fullyPaid: false },
		]);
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
		const former = "Alex (ya no está en la casa)";
		expect(history.deletedBy).toBe(former);
		expect(history.expense.payerName).toBe(former);
		expect(history.entries[1].actorName).toBe("Alex");
		expect(history.entries[1].changes).toContainEqual({
			label: "Quién pagó",
			before: "Alex",
			after: former,
		});
		expect(history.restoration).toMatchObject({
			debts: [{ to: { name: former } }],
			inactiveParticipants: [{ name: former }],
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

	it("shows partial payments on old shares without inventing earlier events", async () => {
		const expense = await create();
		const payment = await recordReimbursement(
			{ paidToParticipantId: ALVARO.participantId, amountMinor: 750, idempotencyKey: "old" },
			CAMILA,
			"hash",
			null,
			database,
		);
		expect(payment.kind).toBe("recorded");
		await remove(expense.id);
		await database.batch([
			database.prepare("DELETE FROM expense_history"),
			database
				.prepare(
					"INSERT INTO expense_history(expense_id, actor_user_id, occurred_at, action) VALUES (?, 'alvaro', ?, 'created_before_tracking')",
				)
				.bind(expense.id, expense.createdAt),
		]);
		const { deletedBy, entries, restoration } = await view(expense.id);
		expect(restoration?.payments).toMatchObject([
			{ from: { name: "Camila" }, amountMinor: 750, fullyPaid: false },
		]);
		expect(
			restoration?.debts.find(({ from }) => from.id === CAMILA.participantId)?.addedMinor,
		).toBe(2_250);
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
		expect(mcp.unwrap().expenses[1].shares).toEqual(older.shares);
	});
});
