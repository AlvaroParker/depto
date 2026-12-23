import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { POST as createExpense } from "@/app/api/expenses/route";
import { DELETE as deleteExpense, PATCH as patchExpense } from "@/app/api/expenses/[id]/route";
import { GET as getReceipt, PUT as putReceipt } from "@/app/api/expenses/[id]/receipt/route";
import { POST as reviewExpense } from "@/app/api/expenses/[id]/review/route";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpenseDraft } from "@/lib/db/expense-drafts";
import { attachSharePaymentProof } from "@/lib/db/expense-shares";
import { findExpenseById } from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { deleteExpenseTool } from "@/lib/mcp/tools";
import { publishDraftForActor } from "@/lib/services/expense-drafts";
import { findPossibleDuplicates } from "@/lib/services/expense-review";
import type { OAuthActor, SessionActor } from "@/lib/types/actor";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import { EMPTY_DRAFT_CONTENT } from "@/lib/types/expense-draft";
import type {
	AcknowledgedDuplicate,
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseDeletionReview,
	PossibleDuplicate,
	PossibleDuplicateApiError,
} from "@/lib/types/expense-review";
import {
	competingChanges,
	correctionChanges,
	describeOutsideChanges,
	expenseFacts,
} from "@/lib/util/expense-review";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import {
	insertTestHousehold,
	prepareTestAccount,
	prepareTestMembership,
} from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { applyTestOffset, reverseTestOffset } from "../fixtures/offset";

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

async function reviewCorrection(
	expense: ExpenseDetail,
	changes: Partial<ExpenseInput>,
	unconfirmed?: ExpenseCorrection,
) {
	const current: ExpenseInput = {
		amountMinor: expense.amountMinor,
		currency: "CLP",
		description: expense.description,
		expenseDate: expense.expenseDate,
		kindId: expense.kind.id,
		name: expense.name,
		paidByParticipantId: expense.payer.id,
		participantIds: expense.shares.map((share) => share.participant.id),
		...(expense.itemization
			? {
					shareAllocations: expense.shares.map(({ participant, shareAmountMinor }) => ({
						participantId: participant.id,
						shareAmountMinor,
					})),
				}
			: {}),
		splitMode: expense.splitMode,
		...(changes.itemization ? { shareAllocations: undefined, splitMode: undefined } : {}),
	};
	const response = await reviewExpense(
		call("POST", {
			action: "correct",
			changes: correctionChanges(expense, { ...current, ...changes }, unconfirmed),
			openedVersion: expense.version,
		}),
		at(expense.id),
	);
	return { body: (await response.json()) as ExpenseCorrectionReview, status: response.status };
}

const save = (id: string, review: ExpenseCorrectionReview) =>
	patchExpense(call("PATCH", { ...review.input, expectedVersion: review.version }), at(id));

const accept = (duplicates: PossibleDuplicate[]): AcknowledgedDuplicate[] =>
	duplicates.map(({ expenseId, reason, version }) => ({ expenseId, reason, version }));

/** No client can record another currency, but older expenses may have one. */
const useDollars = (id: string) =>
	state.database!.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(id).run();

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

	function leaveDuringWrite() {
		state.database = new Proxy(bindings.database, {
			get(target, key) {
				if (key === "batch")
					return async (statements: D1PreparedStatement[]) => {
						await endHouseholdMembership(HOME, "trinidad", target);
						return target.batch(statements);
					};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	describe("possible duplicates", () => {
		it("explains a departure during a save and on the unchanged retry without recording a purchase", async () => {
			leaveDuringWrite();
			const post = () => createExpense(call("POST", { ...FAIR, idempotencyKey: "member-left" }));
			const raced = await post();
			state.database = bindings.database;
			for (const result of [raced, await post()]) {
				expect(result.status).toBe(400);
				expect(await result.json()).toMatchObject({
					code: "VALIDATION_ERROR",
					errors: { participantIds: [expect.stringContaining("Trinidad ya no está")] },
					unavailable: { participantIds: [TRINIDAD] },
				});
			}
			expect(await activeExpenses()).toBe(0);
		});

		it("recovers a committed purchase after a failed read without reporting it as its own duplicate", async () => {
			let committed = false;
			let lostRead = false;
			state.database = new Proxy(bindings.database, {
				get(target, key) {
					if (key === "batch")
						return async (statements: D1PreparedStatement[]) => {
							const result = await target.batch(statements);
							committed = true;
							return result;
						};
					if (key === "prepare")
						return (sql: string) => {
							if (committed && !lostRead) {
								lostRead = true;
								throw new Error("lost detail read");
							}
							return target.prepare(sql);
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const post = () => createExpense(call("POST", { ...FAIR, idempotencyKey: "answered-late" }));
			const recovered = await post();
			state.database = bindings.database;
			expect(lostRead).toBe(true);
			expect(recovered.status).toBe(200);
			const { id } = (await recovered.json()) as ExpenseDetail;
			expect(await (await post()).json()).toMatchObject({ id });
			expect(await activeExpenses()).toBe(1);

			// An unanswered save can also be deleted before the person gets to try again.
			expect((await deleteExpense(call("DELETE"), at(id))).ok).toBe(true);
			const deleted = await post();
			expect(deleted.status).toBe(409);
			expect(await deleted.json()).toMatchObject({ code: "EXPENSE_DELETED" });
			expect(await activeExpenses()).toBe(0);
		});

		it("distinguishes the payer from the registrar even when they have the same name", async () => {
			await record();
			await bindings.database
				.prepare("UPDATE participants SET name = 'Alex' WHERE household_id = ?")
				.bind(HOME)
				.run();
			const match = async () => (await findPossibleDuplicates(HOME, FAIR))?.[0];
			expect(await match()).toMatchObject({ payerName: "Alex (1)", registeredByName: "Alex (2)" });
			await endHouseholdMembership(HOME, "camila");
			expect(await match()).toMatchObject({
				payerName: "Alex (1)",
				registeredByName: "Alex (ya no está en la casa)",
			});
		});

		it("stops a similar purchase until it is reviewed, and answers retries with the same expense", async () => {
			const first = await record();
			const request = { ...FAIR, idempotencyKey: "purchase-2" };
			const post = (body: unknown) => createExpense(call("POST", body));

			const stopped = await post(request);
			expect(stopped.status).toBe(409);
			const { code, duplicates } = (await stopped.json()) as PossibleDuplicateApiError;
			expect({ code, duplicates }).toMatchObject({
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
			const seen = accept(duplicates!);
			const reviewed = { ...request, acknowledgedDuplicates: seen };
			const again = (await (await post(reviewed)).json()) as PossibleDuplicateApiError;
			expect(again.duplicates?.map(({ expenseId }) => expenseId)).toEqual([meanwhile.id]);

			const confirmed = {
				...request,
				acknowledgedDuplicates: [...seen, ...accept(again.duplicates!)],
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
			const publish = (acknowledged: AcknowledgedDuplicate[] = []) =>
				publishDraftForActor(
					actor("camila"),
					created.draft.id,
					1,
					{ database: bindings.database, receipts: bindings.receipts },
					acknowledged,
				);
			const stopped = await publish();
			if (stopped.kind !== "possible_duplicate") throw new Error("expected a similar expense");
			expect(stopped.duplicates.map(({ expenseId }) => expenseId)).toEqual([existing.id]);
			expect(await activeExpenses()).toBe(1);
			const published = await publish(accept(stopped.duplicates));
			expect(published).toMatchObject({ kind: "published", replayed: false });
			// The retry carries no review and must not stop at the expense it already created.
			expect(await publish()).toMatchObject({ kind: "published", replayed: true });
			expect(await activeExpenses()).toBe(2);
		});

		it("asks again when a weak match someone accepted turns out to be the same receipt", async () => {
			const invoice = { folio: "45", merchantRut: "76.123.456-0", receiptType: "boleta" };
			const existing = await record({ name: "Verduras" });
			const purchase = { ...FAIR, ...invoice };
			const weak = (await findPossibleDuplicates(HOME, purchase))!;
			expect(weak).toMatchObject([{ confidence: "low", expenseId: existing.id }]);
			const accepted = accept(weak);

			const { amountMinor, expenseDate, kindId, name, participantIds, splitMode } = FAIR;
			const content = { ...EMPTY_DRAFT_CONTENT, ...purchase, itemization: null };
			const draft = (await createExpenseDraft(actor("camila"), content, null)).unwrap();
			if (!("draft" in draft)) throw new Error("fixture failed");
			const identified = await patchExpense(
				call("PATCH", {
					amountMinor,
					expenseDate,
					kindId,
					name: `${name} completa`,
					paidByParticipantId: ALVARO,
					participantIds,
					splitMode,
					...invoice,
				}),
				at(existing.id),
			);
			expect(identified.status).toBe(200);

			const again = { duplicates: [{ confidence: "high", expenseId: existing.id }] };
			const created = await createExpense(
				call("POST", { ...purchase, acknowledgedDuplicates: accepted, idempotencyKey: "weak" }),
			);
			expect(created.status).toBe(409);
			expect(await created.json()).toMatchObject(again);
			const published = await publishDraftForActor(
				actor("camila"),
				draft.draft.id,
				1,
				{ database: bindings.database, receipts: bindings.receipts },
				accepted,
			);
			expect(published).toMatchObject({ ...again, kind: "possible_duplicate" });
			expect(await activeExpenses()).toBe(1);
		});

		it("never takes the same number in another currency for the same total", async () => {
			const invoice = { folio: "45", merchantRut: "76.123.456-0", receiptType: "boleta" };
			const dollars = await record(invoice);
			await useDollars(dollars.id);
			expect(await findPossibleDuplicates(HOME, FAIR)).toEqual([]);
			expect(await findPossibleDuplicates(HOME, { ...FAIR, ...invoice })).toMatchObject([
				{ confidence: "high", currency: "USD", different: ["amount"], expenseId: dollars.id },
			]);
		});
	});

	describe("expenses with a non-cash offset", () => {
		async function offsetFair(expense: ExpenseDetail) {
			const share = expense.shares.find(({ participant }) => participant.id === CAMILA)!;
			const water = await record({
				name: "Agua",
				amountMinor: 1000,
				paidByParticipantId: TRINIDAD,
				participantIds: [ALVARO],
			});
			const gas = await record({
				name: "Gas",
				amountMinor: 2500,
				paidByParticipantId: CAMILA,
				participantIds: [TRINIDAD],
			});
			return applyTestOffset(
				bindings.database,
				[share.id, water.shares[0].id, gas.shares[0].id],
				1000,
				new Date().toISOString(),
			);
		}

		it("blocks incompatible reviews and direct writes until the offset is reversed", async () => {
			const expense = await record();
			const offset = await offsetFair(expense);
			const linked = await read(expense.id);
			const refused = {
				code: "SETTLEMENT_LINKED",
				message: expect.stringContaining("Simplificar deudas"),
			};
			const newDate = { expenseDate: "2026-07-10" };
			const changes: Partial<ExpenseInput>[] = [
				newDate,
				{ amountMinor: 12_000 },
				{ paidByParticipantId: CAMILA },
				{ participantIds: [ALVARO, CAMILA] },
				{
					splitMode: "custom",
					shareAllocations: [
						{ participantId: ALVARO, shareAmountMinor: 2000 },
						{ participantId: CAMILA, shareAmountMinor: 3000 },
						{ participantId: TRINIDAD, shareAmountMinor: 4000 },
					],
				},
			];
			for (const change of changes)
				expect(await reviewCorrection(linked, change)).toMatchObject({
					status: 409,
					body: refused,
				});

			const ask = () => reviewExpense(call("POST", { action: "delete" }), at(expense.id));
			const remove = (version: number) =>
				deleteExpense(
					call("DELETE", undefined, `?version=${version}&payments=credit`),
					at(expense.id),
				);
			for (const response of [
				await ask(),
				await remove(linked.version!),
				await patchExpense(call("PATCH", { ...FAIR, ...newDate }), at(expense.id)),
			]) {
				expect(response.status).toBe(409);
				expect(await response.json()).toMatchObject(refused);
			}
			expect((await read(expense.id)).version).toBe(linked.version);

			await reverseTestOffset(bindings.database, offset, new Date().toISOString());
			const correction = await reviewCorrection(linked, newDate);
			expect(correction.status).toBe(200);
			expect((await save(expense.id, correction.body)).status).toBe(200);
			const reviewed = await ask();
			expect(reviewed.status).toBe(200);
			const { version } = (await reviewed.json()) as ExpenseDeletionReview;
			expect((await remove(version)).status).toBe(204);
			expect((await remove(version)).status).toBe(204);
		});

		it("keeps the offset distinct from a payment through a safe edit and a lost response", async () => {
			const expense = await record();
			await pay("camila", expense.id, 500);
			const opened = await read(expense.id);
			await offsetFair(opened);
			const rename = { name: "Feria del sábado" };
			const { status, body: review } = await reviewCorrection(opened, rename);
			expect(status).toBe(200);
			expect(review.people).toEqual([]);
			expect(review.resetsPayments).toBe(false);
			for (const facts of [review.before, review.after])
				expect(facts.people.find(({ id }) => id === CAMILA)).toMatchObject({
					paidMinor: 500,
					settledMinor: 1000,
				});
			expect(describeOutsideChanges(expenseFacts(opened), review.before)).toMatchObject([
				{ key: `settled:${CAMILA}`, before: "$0", after: "$1.000" },
			]);
			expect((await save(expense.id, review)).status).toBe(200);
			const retry = await reviewCorrection(opened, rename);
			expect(retry.body.unchanged).toBe(true);
			expect(retry.body.before.people.find(({ id }) => id === CAMILA)).toMatchObject({
				paidMinor: 500,
				settledMinor: 1000,
			});
		});
	});

	describe("corrections", () => {
		it("does not assign a previous creditor to someone added while changing the payer", async () => {
			const expense = await record({ participantIds: [ALVARO, CAMILA] });
			const { body: review } = await reviewCorrection(expense, {
				paidByParticipantId: CAMILA,
				participantIds: [ALVARO, CAMILA, TRINIDAD],
			});
			expect(review.people.find(({ id }) => id === TRINIDAD)).toMatchObject({
				shareBeforeMinor: null,
				shareAfterMinor: 3000,
				creditorChange: { before: null, after: review.after.payerName },
			});
		});

		it("predicts the parts, balances, and reversed payments that saving produces", async () => {
			await record({ amountMinor: 600, name: "Pan", paidByParticipantId: TRINIDAD });
			const expense = await record();
			await pay("camila", expense.id, 1000);
			const paid = await read(expense.id);
			// Trinidad leaves owing money. Their part and their balance stay in the accounts.
			await endHouseholdMembership(HOME, "trinidad");
			await state
				.database!.prepare("UPDATE participants SET name = 'Camila' WHERE id = ?")
				.bind(TRINIDAD)
				.run();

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
					expect(predicted.get(CAMILA)).toMatchObject({
						name: "Camila",
						isViewer: true,
						paymentMinor: 0,
					});
					expect(predicted.get(TRINIDAD)).toMatchObject({
						name: "Camila (ya no está en la casa)",
						active: false,
						paymentMinor: 0,
					});
					for (const facts of [review.before, review.after]) {
						for (const { id, name } of facts.people) expect(name).toBe(predicted.get(id)?.name);
					}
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
				paymentMinor: 0,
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
			const originalReview = await reviewCorrection(pair, { participantIds: FAIR.participantIds });
			expect(originalReview.status).toBe(200);
			leaveDuringWrite();
			const raced = await save(pair.id, originalReview.body);
			state.database = bindings.database;
			for (const refused of [raced, await save(pair.id, originalReview.body)]) {
				expect(refused.status).toBe(400);
				expect(await refused.json()).toMatchObject({ code: "PARTICIPANT_UNAVAILABLE" });
			}
			expect((await read(pair.id)).version).toBe(pair.version);
			const added = await reviewCorrection(pair, {
				participantIds: [ALVARO, CAMILA, TRINIDAD],
			});
			expect(added).toMatchObject({
				body: {
					errors: { participantIds: [expect.stringContaining("ya no está en la casa")] },
					unavailable: { participantIds: [TRINIDAD] },
				},
				status: 400,
			});

			signIn("camila");
			const foreign = call("POST", { action: "delete" }, "", CABIN);
			expect((await reviewExpense(foreign, at(expense.id))).status).toBe(404);

			await useDollars(expense.id);
			const rename = await reviewCorrection(expense, { name: "Feria libre" });
			const deletion = await reviewExpense(call("POST", { action: "delete" }), at(expense.id));
			expect(rename).toMatchObject({ status: 422, body: { code: "UNSUPPORTED_CURRENCY" } });
			expect(deletion.status).toBe(422);
			expect(await deletion.json()).toMatchObject({ code: "UNSUPPORTED_CURRENCY" });
		});
	});

	describe("receipt lines changed by two people", () => {
		type Line = NonNullable<ExpenseInput["itemization"]>["items"][number];
		const line = (id: string, label: string, person: string): Line => ({
			id,
			label,
			netAmountMinor: 3000,
			participantIds: [person],
		});
		const bought = [
			line("pan", "Pan", ALVARO),
			line("leche", "Leche", CAMILA),
			line("queso", "Queso", TRINIDAD),
		];
		const withLines = (items: Line[]): Partial<ExpenseInput> => ({
			amountMinor: items.reduce((sum, item) => sum + item.netAmountMinor, 0),
			itemization: { discountMinor: 0, items },
			participantIds: FAIR.participantIds,
			splitMode: undefined,
		});
		async function openThenCorrect(theirs: Partial<ExpenseInput>) {
			const opened = await read((await record(withLines(bought))).id);
			const { body } = await reviewCorrection(opened, theirs);
			expect((await save(opened.id, body)).status).toBe(200);
			return opened;
		}
		const storedLines = async (id: string) =>
			(await read(id)).itemization?.items.map(({ id, label, participantIds }) => [
				id,
				label,
				participantIds,
			]);

		it("keeps equally priced lines that someone else reassigned while a product was renamed", async () => {
			await bindings.database
				.prepare("UPDATE participants SET name = 'Camila' WHERE id = ?")
				.bind(TRINIDAD)
				.run();
			// Every total stays the same, so only the lines themselves show the difference.
			const opened = await openThenCorrect(
				withLines([
					line("pan", "Pan", ALVARO),
					line("leche", "Leche", TRINIDAD),
					line("queso", "Queso", CAMILA),
				]),
			);
			const [pan, ...others] = bought;
			const { body: review } = await reviewCorrection(
				opened,
				withLines([{ ...pan, label: "Pan integral" }, ...others]),
			);
			const outside = describeOutsideChanges(expenseFacts(opened), review.before);
			expect(outside).toMatchObject([
				{ key: "line:leche", before: "Camila (1)", after: "Camila (2)" },
				{ key: "line:queso", before: "Camila (2)", after: "Camila (1)" },
			]);
			expect((await save(opened.id, review)).status).toBe(200);
			expect(await storedLines(opened.id)).toEqual([
				["pan", "Pan integral", [ALVARO]],
				["leche", "Leche", [TRINIDAD]],
				["queso", "Queso", [CAMILA]],
			]);
		});

		it("can undo a correction whose answer was lost without reverting someone else's lines", async () => {
			const [pan, milk, cheese] = bought;
			const attempted = {
				...FAIR,
				...withLines([line("pan", "Marraqueta", CAMILA), milk, cheese]),
				name: "Compras",
			};
			const opened = await openThenCorrect(attempted);
			const uncertain = correctionChanges(opened, attempted);
			const current = await read(opened.id);
			const other = await reviewCorrection(
				current,
				withLines([line("pan", "Marraqueta", CAMILA), { ...milk, label: "Leche entera" }, cheese]),
			);
			expect((await save(opened.id, other.body)).status).toBe(200);

			// The form is back to exactly what the person opened. Both the name and Pan are deliberate.
			const retry = await reviewCorrection(opened, {}, uncertain);
			expect(retry.body.unchanged).toBe(false);
			expect(retry.body.after.name).toBe("Feria");
			expect((await save(opened.id, retry.body)).status).toBe(200);
			expect(await storedLines(opened.id)).toEqual([
				[pan.id, "Pan", [ALVARO]],
				[milk.id, "Leche entera", [CAMILA]],
				[cheese.id, "Queso", [TRINIDAD]],
			]);
		});

		it.each(["first receipt", "payer only"])(
			"keeps a collaborator's new price after a lost answer (%s)",
			async (change) => {
				const [pan, milk, cheese] = bought;
				const adding = change === "first receipt";
				const opened = await read((await record(adding ? {} : withLines(bought))).id);
				const attempted = adding ? withLines(bought) : { paidByParticipantId: CAMILA };
				const first = await reviewCorrection(opened, attempted);
				expect((await save(opened.id, first.body)).status).toBe(200);
				const lost = correctionChanges(opened, {
					...FAIR,
					splitMode: opened.splitMode,
					...attempted,
				});
				const other = await reviewCorrection(
					await read(opened.id),
					withLines([pan, { ...milk, label: "Leche entera", netAmountMinor: 4000 }, cheese]),
				);
				expect((await save(opened.id, other.body)).status).toBe(200);

				// Amend another product or put the original payer back. Neither should restore the old price.
				const retry = await reviewCorrection(
					opened,
					adding ? withLines([{ ...pan, label: "Pan de molde" }, milk, cheese]) : {},
					lost,
				);
				expect(retry.status).toBe(200);
				expect(retry.body.after.amountMinor).toBe(10_000);
				expect(retry.body.after.payerId).toBe(ALVARO);
				expect((await save(opened.id, retry.body)).status).toBe(200);
				expect(
					(await read(opened.id)).itemization?.items.map(({ label, netAmountMinor }) => [
						label,
						netAmountMinor,
					]),
				).toEqual([
					[adding ? "Pan de molde" : "Pan", 3000],
					["Leche entera", 4000],
					["Queso", 3000],
				]);
			},
		);

		it("recognizes a later unanswered conversion even after every original line was replaced", async () => {
			const opened = await read((await record({})).id);
			const lost = correctionChanges(opened, { ...FAIR, ...withLines(bought) });
			const replacement = [line("new", "Manzanas", ALVARO), line("fresh", "Piñas", CAMILA)];
			const changed = withLines(replacement);
			const proposed = await reviewCorrection(opened, changed, lost);
			expect((await save(opened.id, proposed.body)).status).toBe(200);
			const second = correctionChanges(opened, { ...FAIR, ...changed }, lost);
			expect(await reviewCorrection(opened, changed, second)).toMatchObject({
				status: 200,
				body: { unchanged: true },
			});
			const [apple, pineapple] = replacement;
			const next = await reviewCorrection(
				opened,
				withLines([{ ...apple, netAmountMinor: 3500 }, pineapple]),
				second,
			);
			expect(next).toMatchObject({
				status: 200,
				body: { unchanged: false, after: { amountMinor: 6500 } },
			});
		});

		it("cannot mistake another editor's first receipt for an unanswered conversion", async () => {
			const opened = await read((await record({})).id);
			const lost = correctionChanges(opened, { ...FAIR, ...withLines(bought) });
			// The first response never came back. The editor then tried a plain split and lost
			// that response too. Neither request reached storage before the other editor's save.
			const plain = {
				splitMode: "custom" as const,
				shareAllocations: FAIR.participantIds.map((participantId) => ({
					participantId,
					shareAmountMinor: 3000,
				})),
			};
			expect(await reviewCorrection(opened, plain, lost)).toMatchObject({
				status: 200,
				body: { unchanged: false },
			});
			const afterPlain = correctionChanges(opened, { ...FAIR, ...plain }, lost);
			const other = await reviewCorrection(
				opened,
				withLines(
					bought.map((item) => ({
						...item,
						id: `other-${item.id}`,
					})),
				),
			);
			expect((await save(opened.id, other.body)).status).toBe(200);
			// Even identical names, prices and shares cannot identify which line we have edited.
			const [pan, ...rest] = bought;
			const edited = withLines([{ ...pan, label: "Pan integral" }, ...rest]);
			for (const attempt of [lost, afterPlain]) {
				expect(await reviewCorrection(opened, edited, attempt)).toMatchObject({
					status: 409,
					body: {
						code: "VERSION_CONFLICT",
						message: expect.stringContaining("ninguna de las líneas"),
					},
				});
			}
			expect(await reviewCorrection(opened, plain, afterPlain)).toMatchObject({
				status: 409,
				body: { code: "VERSION_CONFLICT" },
			});
		});

		it("restores an edited product in its original position when a discount peso depends on it", async () => {
			const [pan, ...others] = bought;
			const opened = await openThenCorrect(withLines(others));
			const { body: review } = await reviewCorrection(opened, {
				...withLines(bought),
				amountMinor: 8_999,
				itemization: { discountMinor: 1, items: [{ ...pan, label: "Pan integral" }, ...others] },
			});
			expect(review.after.people.find(({ id }) => id === ALVARO)?.shareMinor).toBe(2_999);
			expect((await save(opened.id, review)).status).toBe(200);
			expect((await storedLines(opened.id))?.map(([id]) => id)).toEqual(["pan", "leche", "queso"]);
		});

		it("names the line it would put back when both changed it, and only that one", async () => {
			const [pan, leche, queso] = bought;
			const opened = await openThenCorrect(
				withLines([
					{ ...pan, participantIds: [CAMILA] },
					{ ...leche, participantIds: [ALVARO] },
					{ ...queso, lineDiscountMinor: 500, originalAmountMinor: 3500, type: "charge" },
				]),
			);
			const { body: review } = await reviewCorrection(
				opened,
				withLines([{ ...pan, label: "Pan integral" }, leche, queso]),
			);
			const outside = describeOutsideChanges(expenseFacts(opened), review.before);
			expect(outside).toMatchObject([
				{ after: "Camila", before: "Alvaro", key: "line:pan" },
				{ after: "Alvaro", before: "Camila", key: "line:leche" },
				{
					after: "$3.500 · Oferta de $500 · Cargo",
					before: "$3.000 · Sin oferta · Producto",
					key: "line:queso",
				},
			]);
			expect(competingChanges(outside, review)).toMatchObject([
				{ after: "Pan integral · Alvaro", before: "Pan · Camila", key: "line:pan" },
			]);
		});

		it("reports a conflict when a new payer no longer fits the corrected lines", async () => {
			const payer = { paidByParticipantId: CAMILA };
			const opened = await openThenCorrect(withLines([...bought, line("té", "Té", CAMILA)]));
			const { body, status } = await reviewCorrection(opened, payer);
			const current = await read(opened.id);
			expect(status).toBe(409);
			expect(body).toMatchObject({
				before: { amountMinor: 12_000 },
				code: "VERSION_CONFLICT",
				version: current.version,
			});
			expect((await reviewCorrection(current, payer)).status).toBe(200);
		});
	});

	describe("the attached file", () => {
		const upload = (id: string, filename: string, replaces = "none") =>
			putReceipt(
				new Request(`https://expenses.example/api/expenses/${id}/receipt`, {
					body: PNG_BYTES,
					headers: {
						"content-type": "image/png",
						cookie: `depto-household=${HOME}`,
						"x-receipt-filename": filename,
						"x-receipt-replaces": replaces,
						"x-receipt-size": String(PNG_BYTES.byteLength),
					},
					method: "PUT",
				}),
				at(id),
			);
		const attached = async (id: string) =>
			(await reviewCorrection(await read(id), {})).body.attachment;
		const files = async () => (await bindings.receipts.list()).objects.length;

		it("identifies replaced receipts and share proofs even if filenames and sizes match", async () => {
			const expense = await record();
			const share = expense.shares.find(({ participant }) => participant.id === CAMILA)!;
			const attachProof = async (objectKey: string) => {
				const result = await attachSharePaymentProof(
					HOME,
					share.id,
					{
						contentType: "image/png",
						filename: "pago.png",
						objectKey,
						sizeBytes: PNG_BYTES.byteLength,
					},
					{ id: "camila", participantId: CAMILA },
				);
				expect(result.unwrap().kind).toBe("updated");
			};
			await attachProof("fixture/first-payment");
			expect((await upload(expense.id, "feria.png")).ok).toBe(true);
			const correction = { amountMinor: 10500 };
			const { body: first } = await reviewCorrection(expense, correction);
			await attachProof("fixture/new-payment");
			expect((await upload(expense.id, "feria.png", first.attachment!.id)).ok).toBe(true);
			expect((await save(expense.id, first)).status).toBe(409);

			const { body: next } = await reviewCorrection(expense, correction);
			expect(JSON.stringify(next)).not.toContain("fixture/");
			expect(describeOutsideChanges(first.before, next.before)).toMatchObject([
				{ key: "attachment", after: expect.stringContaining("feria.png") },
				{ key: `proof:${CAMILA}`, after: expect.stringContaining("pago.png") },
			]);
			expect(next.people.find(({ id }) => id === CAMILA)).toMatchObject({
				proofRemoved: true,
				proofFilename: "pago.png",
			});
		});

		it("lets only one of two simultaneous replacements through and keeps its file", async () => {
			const { id } = await record();
			expect((await upload(id, "original.png")).status).toBe(200);
			const reviewed = (await attached(id))!;
			const names = ["camila.png", "trinidad.png"];
			const responses = await Promise.all(names.map((name) => upload(id, name, reviewed.id)));
			expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
			const refused = responses.find(({ status }) => status === 409)!;
			const stored = (await attached(id))!;
			expect(names).toContain(stored.filename);
			expect(await refused.json()).toMatchObject({ code: "RECEIPT_CHANGED", receipt: stored });
			expect(await files()).toBe(1);
			const file = await getReceipt(call("GET"), at(id));
			expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG_BYTES);
			// A first file is just as careful: it never replaces one that arrived before it.
			expect((await upload(id, "tarde.png")).status).toBe(409);
			expect(await attached(id)).toEqual(stored);
		});

		it("never deletes a file that a lost answer may have attached", async () => {
			const { id } = await record();
			await upload(id, "original.png");
			const reviewed = (await attached(id))!;
			const loseAnswer = (commits: boolean) => {
				state.database = new Proxy(bindings.database, {
					get(target, key) {
						const value = Reflect.get(target, key);
						if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value;
						return (sql: string) => {
							const statement = target.prepare(sql);
							if (!/UPDATE expenses SET receipt_object_key = \?/.test(sql)) return statement;
							return {
								bind: (...values: unknown[]) => ({
									run: async () => {
										if (commits) await statement.bind(...values).run();
										throw new Error("response lost");
									},
								}),
							};
						};
					},
				});
			};
			loseAnswer(false);
			const unconfirmed = await upload(id, "perdido.png", reviewed.id);
			state.database = bindings.database;
			expect(unconfirmed.status).toBe(503);
			expect(await attached(id)).toEqual(reviewed);
			expect(await files()).toBe(2);

			loseAnswer(true);
			expect((await upload(id, "guardado.png", reviewed.id)).status).toBe(200);
			state.database = bindings.database;
			expect(await attached(id)).toMatchObject({ filename: "guardado.png" });
			expect((await getReceipt(call("GET"), at(id))).status).toBe(200);
		});
	});

	it("refuses to delete an expense in another currency from every interface", async () => {
		const expense = await record();
		await useDollars(expense.id);
		const { version } = await read(expense.id);
		for (const query of ["", `?version=${version}`, "?version=1"]) {
			const response = await deleteExpense(call("DELETE", undefined, query), at(expense.id));
			expect(response.status).toBe(422);
			expect(await response.json()).toMatchObject({ code: "UNSUPPORTED_CURRENCY" });
		}
		const oauth: OAuthActor = {
			...actor("camila"),
			clientId: "client",
			consentedScopes: new Set(["expenses:write"]),
			grantId: "grant",
			householdName: "Casa",
			scopes: new Set(["expenses:write"]),
			source: "oauth",
		};
		expect((await deleteExpenseTool(expense.id, oauth)).structuredContent).toMatchObject({
			code: "UNSUPPORTED_CURRENCY",
		});
		expect(await read(expense.id)).toMatchObject({ currency: "USD", version });
	});

	it("deletes only the reviewed version, once, and leaves balances as the review said", async () => {
		const expense = await record();
		await pay("camila", expense.id, 3000);
		const ask = async () => {
			const response = await reviewExpense(call("POST", { action: "delete" }), at(expense.id));
			return (await response.json()) as ExpenseDeletionReview;
		};
		const remove = async (version: number) =>
			(
				await deleteExpense(
					call("DELETE", undefined, `?version=${version}&payments=credit`),
					at(expense.id),
				)
			).status;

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
