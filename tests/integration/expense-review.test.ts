import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { POST as createExpense } from "@/app/api/expenses/route";
import { DELETE as deleteExpense, PATCH as patchExpense } from "@/app/api/expenses/[id]/route";
import { POST as reviewExpense } from "@/app/api/expenses/[id]/review/route";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpenseDraft } from "@/lib/db/expense-drafts";
import { findExpenseById } from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { publishDraftForActor } from "@/lib/services/expense-drafts";
import { findPossibleDuplicates } from "@/lib/services/expense-review";
import type { SessionActor } from "@/lib/types/actor";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import { EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import type {
	ExpenseCorrectionReview,
	ExpenseDeletionReview,
	PossibleDuplicateApiError,
} from "@/lib/types/expense-review";
import { correctionChanges } from "@/lib/util/expense-review";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import {
	insertTestHousehold,
	prepareTestAccount,
	prepareTestMembership,
} from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const state = vi.hoisted(() => ({
	database: undefined as D1Database | undefined,
	receipts: undefined as R2Bucket | undefined,
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db/bindings", () => ({
	getDatabase: () => state.database,
	getBindings: () => ({
		APP_BASE_URL: "https://expenses.example",
		DB: state.database,
		RECEIPTS: state.receipts,
		RESEND_API_KEY: "",
		RESEND_FROM_EMAIL: "",
	}),
}));

const CABIN = "household_cabin";
const PEOPLE = {
	alvaro: "participant_alvaro",
	camila: "participant_camila",
	trinidad: "participant_trinidad",
} as const;
type Account = keyof typeof PEOPLE;
const { alvaro: ALVARO, camila: CAMILA, trinidad: TRINIDAD } = PEOPLE;

const FAIR: ExpenseInput = {
	amountMinor: 9000,
	currency: "CLP",
	expenseDate: "2026-07-09",
	kindId: "kind-other",
	name: "Feria",
	paidByParticipantId: ALVARO,
	participantIds: [ALVARO, CAMILA, TRINIDAD],
	splitMode: "equal",
};

function signIn(id: Account) {
	(auth as unknown as Mock).mockResolvedValue({
		expires: "2099-01-01T00:00:00.000Z",
		user: { displayName: id, id, username: id },
	});
}

const actor = (userId: Account): SessionActor => ({
	displayName: userId,
	householdId: HOME,
	householdRole: userId === "alvaro" ? "admin" : "member",
	participantId: PEOPLE[userId],
	source: "session",
	userId,
	username: userId,
});

function call(method: string, body?: unknown, query = "", household = HOME) {
	return new Request(`https://expenses.example/api/expenses${query}`, {
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: { cookie: `depto-household=${household}` },
		method,
	});
}

const at = (id: string) => ({ params: Promise.resolve({ id }) });

/** Creates like the API clients that send no review fields, so fixtures never stop at a duplicate. */
async function record(input: Partial<ExpenseInput> = {}): Promise<ExpenseDetail> {
	const response = await createExpense(call("POST", { ...FAIR, ...input }));
	expect(response.status).toBe(201);
	return response.json();
}

const read = async (id: string) => (await findExpenseById(HOME, id)).unwrap()!;

async function pay(debtor: Account, expenseId: string, amountMinor: number) {
	const result = await recordReimbursement(
		{
			amountMinor,
			expenseIds: [expenseId],
			idempotencyKey: crypto.randomUUID(),
			paidToParticipantId: ALVARO,
		},
		actor(debtor),
		"hash",
		null,
	);
	expect(result.kind).toBe("recorded");
}

/** The balance the dashboard shows, computed apart from the code under test. */
async function dashboardBalance(participantId: string): Promise<number> {
	const summary = (
		await getDashboardSummary({ currentParticipantId: participantId, householdId: HOME })
	).unwrap();
	return summary.amountDueToMeMinor - summary.amountOwedMinor;
}

async function reviewCorrection(expense: ExpenseDetail, changes: Partial<ExpenseInput>) {
	const current: ExpenseInput = {
		amountMinor: expense.amountMinor,
		currency: "CLP",
		description: expense.description,
		expenseDate: expense.expenseDate,
		kindId: expense.kind.id,
		name: expense.name,
		paidByParticipantId: expense.payer.id,
		participantIds: expense.shares.map((share) => share.participant.id),
		splitMode: expense.splitMode,
	};
	const response = await reviewExpense(
		call("POST", {
			action: "correct",
			changes: correctionChanges(expense, { ...current, ...changes }),
		}),
		at(expense.id),
	);
	return { body: (await response.json()) as ExpenseCorrectionReview, status: response.status };
}

const save = (id: string, review: ExpenseCorrectionReview) =>
	patchExpense(call("PATCH", { ...review.input, expectedVersion: review.version }), at(id));

async function activeExpenses(): Promise<number | null> {
	return state
		.database!.prepare("SELECT COUNT(*) AS total FROM expenses WHERE deleted_at IS NULL")
		.first<number>("total");
}

describe("expense reviews", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		await insertTestHousehold(bindings.database, CABIN, "Cabaña", "cabin-");
		await bindings.database.batch([
			...(Object.keys(PEOPLE) as Account[]).flatMap((id) => [
				prepareTestAccount(bindings.database, { id }),
				prepareTestMembership(bindings.database, {
					participantId: PEOPLE[id],
					role: id === "alvaro" ? "admin" : "member",
					userId: id,
				}),
			]),
			prepareTestMembership(bindings.database, {
				householdId: CABIN,
				participantId: "cabin_camila",
				role: "admin",
				userId: "camila",
			}),
		]);
		signIn("camila");
	});

	afterEach(async () => bindings.dispose());

	describe("possible duplicates", () => {
		it("stops a similar purchase until it is reviewed, and answers retries with the same expense", async () => {
			const first = await record();
			const request = { ...FAIR, idempotencyKey: "purchase-2" };
			const post = (body: unknown) => createExpense(call("POST", body));

			const stopped = await post(request);
			expect(stopped.status).toBe(409);
			expect((await stopped.json()) as PossibleDuplicateApiError).toMatchObject({
				code: "POSSIBLE_DUPLICATE",
				duplicates: [
					{
						confidence: "medium",
						expenseId: first.id,
						matched: ["name", "date", "amount"],
						payerName: first.payer.name,
						registeredByName: expect.any(String),
					},
				],
			});
			expect(await activeExpenses()).toBe(1);

			// Someone records the same purchase while the person decides. Only that one is new to them.
			const meanwhile = await record({ name: "Verduras" });
			const reviewed = { ...request, acknowledgedDuplicateIds: [first.id] };
			const again = (await (await post(reviewed)).json()) as PossibleDuplicateApiError;
			expect(again.duplicates?.map(({ expenseId }) => expenseId)).toEqual([meanwhile.id]);

			const confirmed = {
				...request,
				acknowledgedDuplicateIds: [first.id, meanwhile.id],
			};
			const created = await post(confirmed);
			expect(created.status).toBe(201);
			const retried = await post(confirmed);
			expect(retried.status).toBe(200);
			expect(((await retried.json()) as ExpenseDetail).id).toBe(
				((await created.json()) as ExpenseDetail).id,
			);
			expect(await (await post({ ...confirmed, amountMinor: 1 })).json()).toMatchObject({
				code: "IDEMPOTENCY_CONFLICT",
			});
			expect(await activeExpenses()).toBe(3);
		});

		it("lets only one of two simultaneous records of a purchase through unreviewed", async () => {
			const statuses = await Promise.all(
				["from-camila", "from-trinidad"].map(async (idempotencyKey) => {
					const response = await createExpense(call("POST", { ...FAIR, idempotencyKey }));
					return response.status;
				}),
			);
			expect(statuses.sort()).toEqual([201, 409]);
			expect(await activeExpenses()).toBe(1);
		});

		it("explains its confidence only with facts both expenses record", async () => {
			const invoice = {
				folio: "00045",
				merchantName: "Almacén Ficticio",
				merchantRut: "76.123.456-0",
				receiptType: "boleta",
			};
			await record({ ...invoice, name: "Compra del mes" });
			const matches = async (input: Partial<ExpenseInput>) => {
				const [match] = (await findPossibleDuplicates(HOME, { ...FAIR, ...input }))!;
				return match && [match.confidence, match.matched, match.different];
			};
			expect(
				await matches({ ...invoice, amountMinor: 8000, expenseDate: "2026-07-10", folio: "45" }),
			).toEqual(["high", ["merchant", "rut", "documentType", "folio"], ["date", "amount"]]);
			expect(await matches({ merchantName: "ALMACÉN FICTICIO" })).toEqual([
				"medium",
				["merchant", "date", "amount"],
				[],
			]);
			expect(await matches({ name: "Verduras" })).toEqual(["low", ["date", "amount"], []]);
			// A different receipt of the same shop is another purchase.
			expect(await matches({ ...invoice, folio: "46" })).toBeUndefined();
			expect(await findPossibleDuplicates(CABIN, { ...FAIR, ...invoice })).toEqual([]);
		});

		it("keeps a draft open until its similar expense is reviewed, then publishes it once", async () => {
			const existing = await record();
			const content = { ...EMPTY_DRAFT_CONTENT, ...FAIR, itemization: null };
			const created = (await createExpenseDraft(actor("camila"), content, null)).unwrap();
			if (!("draft" in created)) throw new Error("fixture failed");
			const publish = (acknowledged: string[] = []) =>
				publishDraftForActor(
					actor("camila"),
					created.draft.id,
					1,
					{ database: bindings.database, receipts: bindings.receipts },
					acknowledged,
				);
			expect(await publish()).toMatchObject({
				duplicates: [{ expenseId: existing.id }],
				kind: "possible_duplicate",
			});
			expect(await activeExpenses()).toBe(1);
			const published = await publish([existing.id]);
			expect(published).toMatchObject({ kind: "published", replayed: false });
			// The retry carries no review and must not stop at the expense it already created.
			expect(await publish()).toMatchObject({ kind: "published", replayed: true });
			expect(await activeExpenses()).toBe(2);
		});
	});

	describe("corrections", () => {
		it("predicts the parts, balances, and reversed payments that saving produces", async () => {
			await record({ amountMinor: 600, name: "Pan", paidByParticipantId: TRINIDAD });
			const expense = await record();
			await pay("camila", expense.id, 1000);
			const paid = await read(expense.id);
			// Trinidad leaves owing money. Their part and their balance stay in the accounts.
			await endHouseholdMembership(HOME, "trinidad");

			for (const changes of [
				{ amountMinor: 12_000 },
				{ paidByParticipantId: CAMILA },
				{ participantIds: [ALVARO, CAMILA] },
			]) {
				const current = await read(expense.id);
				const { body: review } = await reviewCorrection(current, changes);
				const predicted = new Map(review.people.map((person) => [person.id, person]));
				for (const id of [ALVARO, CAMILA, TRINIDAD]) {
					const person = predicted.get(id);
					if (person) expect(person.balanceBeforeMinor).toBe(await dashboardBalance(id));
				}
				const untouched = new Map<string, number>();
				for (const id of [ALVARO, CAMILA, TRINIDAD])
					if (!predicted.has(id)) untouched.set(id, await dashboardBalance(id));
				if (current.version === paid.version) {
					expect(review.resetsPayments).toBe(true);
					expect(predicted.get(CAMILA)).toMatchObject({ isViewer: true, paymentMinor: 1000 });
					expect(predicted.get(TRINIDAD)).toMatchObject({ active: false, paymentMinor: 0 });
				}
				// Trinidad owes the same, but to someone else, which their net balance cannot show.
				if (changes.paidByParticipantId)
					expect(predicted.get(TRINIDAD)?.creditorChange).toEqual({
						after: review.after.payerName,
						before: review.before.payerName,
					});
				expect((await save(expense.id, review)).status).toBe(200);
				for (const [id, person] of predicted)
					expect(await dashboardBalance(id)).toBe(person.balanceAfterMinor);
				for (const [id, balance] of untouched) expect(await dashboardBalance(id)).toBe(balance);
				const saved = await read(expense.id);
				expect(
					new Map(saved.shares.map((share) => [share.participant.id, share.shareAmountMinor])),
				).toEqual(new Map(review.after.people.map((person) => [person.id, person.shareMinor])));
			}
		});

		it("refuses a review made before a payment and reports that payment in the next one", async () => {
			const expense = await record();
			const { body: stale } = await reviewCorrection(expense, { amountMinor: 12_000 });
			expect(stale.resetsPayments).toBe(false);
			await pay("trinidad", expense.id, 3000);

			const refused = await save(expense.id, stale);
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ code: "VERSION_CONFLICT" });
			expect(await read(expense.id)).toMatchObject({ amountMinor: 9000 });

			const { body: fresh } = await reviewCorrection(expense, { amountMinor: 12_000 });
			expect(fresh.people.find(({ id }) => id === TRINIDAD)).toMatchObject({
				paymentMinor: 3000,
				shareAfterMinor: 4000,
				shareBeforeMinor: 3000,
			});
			expect((await save(expense.id, fresh)).status).toBe(200);
			const saved = await read(expense.id);
			expect(saved.reimbursements?.[0].reversedAt).toEqual(expect.any(String));
			// Repeating a save whose answer was lost finds nothing left to change.
			expect((await reviewCorrection(expense, { amountMinor: 12_000 })).body.unchanged).toBe(true);
		});

		it("keeps what someone else corrected in fields the person never touched", async () => {
			const opened = await record();
			const { body: other } = await reviewCorrection(opened, { amountMinor: 6000 });
			await save(opened.id, other);
			const { body: review } = await reviewCorrection(opened, { name: "Feria del sábado" });
			expect(review.people).toEqual([]);
			expect((await save(opened.id, review)).status).toBe(200);
			expect(await read(opened.id)).toMatchObject({ amountMinor: 6000, name: "Feria del sábado" });
		});

		it("names the rule that blocks a correction instead of failing on save", async () => {
			const expense = await record();
			const open = await record({
				name: "Asado",
				shareAllocations: FAIR.participantIds.map((participantId) => ({
					participantId,
					shareAmountMinor: 3000,
				})),
				splitMode: "open",
			});
			const changes = { amountMinor: 12_000, splitMode: "equal" } as const;
			expect((await reviewCorrection(open, changes)).status).toBe(403);
			signIn("alvaro");
			expect((await reviewCorrection(open, changes)).status).toBe(200);

			const pair = await record({ name: "Café", participantIds: [ALVARO, CAMILA] });
			await endHouseholdMembership(HOME, "trinidad");
			const added = await reviewCorrection(pair, {
				participantIds: [ALVARO, CAMILA, TRINIDAD],
			});
			expect(added).toMatchObject({
				body: { errors: { participantIds: [expect.stringContaining("ya no está en la casa")] } },
				status: 400,
			});

			signIn("camila");
			const foreign = call("POST", { action: "delete" }, "", CABIN);
			expect((await reviewExpense(foreign, at(expense.id))).status).toBe(404);

			await bindings.database
				.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?")
				.bind(expense.id)
				.run();
			const rename = await reviewCorrection(expense, { name: "Feria libre" });
			const deletion = await reviewExpense(call("POST", { action: "delete" }), at(expense.id));
			expect(rename).toMatchObject({ status: 422, body: { code: "UNSUPPORTED_CURRENCY" } });
			expect(deletion.status).toBe(422);
			expect(await deletion.json()).toMatchObject({ code: "UNSUPPORTED_CURRENCY" });
		});
	});

	it("deletes only the reviewed version, once, and leaves balances as the review said", async () => {
		const expense = await record();
		await pay("camila", expense.id, 3000);
		const ask = async () => {
			const response = await reviewExpense(call("POST", { action: "delete" }), at(expense.id));
			return (await response.json()) as ExpenseDeletionReview;
		};
		const remove = async (version: number) =>
			(await deleteExpense(call("DELETE", undefined, `?version=${version}`), at(expense.id)))
				.status;

		const stale = await ask();
		expect(stale.people).toMatchObject([
			{ balanceAfterMinor: 0, balanceBeforeMinor: 3000, id: ALVARO, paymentMinor: 0 },
			{ balanceAfterMinor: 0, balanceBeforeMinor: 0, id: CAMILA, paymentMinor: 3000 },
			{ balanceAfterMinor: 0, balanceBeforeMinor: -3000, id: TRINIDAD, paymentMinor: 0 },
		]);
		await pay("trinidad", expense.id, 3000);
		expect(await remove(stale.version)).toBe(409);
		expect(await read(expense.id)).not.toBeNull();

		const { version } = await ask();
		expect(await remove(version)).toBe(204);
		expect(await remove(version)).toBe(204);
		expect(await remove(version + 1)).toBe(404);
		for (const id of [ALVARO, CAMILA, TRINIDAD]) expect(await dashboardBalance(id)).toBe(0);
		const payments = await state
			.database!.prepare("SELECT COUNT(*) AS total FROM reimbursements")
			.first<number>("total");
		expect(payments).toBe(2);
	});
});
