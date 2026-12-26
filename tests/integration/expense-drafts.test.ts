import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { GET as listDrafts, POST as createDraft } from "@/app/api/expense-drafts/route";
import {
	DELETE as discardDraft,
	GET as getDraft,
	PATCH as saveDraft,
} from "@/app/api/expense-drafts/[id]/route";
import { POST as publishDraft } from "@/app/api/expense-drafts/[id]/publish/route";
import {
	DELETE as removeReceipt,
	GET as getReceipt,
	PUT as attachReceipt,
} from "@/app/api/expense-drafts/[id]/receipt/route";
import { PUT as shareDraft } from "@/app/api/expense-drafts/[id]/visibility/route";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { countExpenseDrafts } from "@/lib/db/expense-drafts";
import { getExpenseReport } from "@/lib/db/expense-reports";
import { findExpenseById, listExpenses } from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { publishDraftForActor, saveDraftForActor } from "@/lib/services/expense-drafts";
import type { SessionActor } from "@/lib/types/actor";
import type {
	ExpenseDraft,
	ExpenseDraftDetailResponse,
	ExpenseDraftPatch,
	PublishDraftResponse,
} from "@/lib/types/expense-draft";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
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
const ALVARO = "participant_alvaro";
const CAMILA = "participant_camila";
const TRINIDAD = "participant_trinidad";

const COMPLETE: ExpenseDraftPatch = {
	amountMinor: 10_000,
	expenseDate: "2026-07-09",
	kindId: "kind-other",
	name: "Feria",
	paidByParticipantId: ALVARO,
	participantIds: [ALVARO, CAMILA, TRINIDAD],
};

type Account = "alvaro" | "camila" | "trinidad";

function signIn(id: Account) {
	(auth as unknown as Mock).mockResolvedValue({
		expires: "2099-01-01T00:00:00.000Z",
		user: { displayName: id, id, username: id },
	});
}

function call(
	method: string,
	body?: unknown,
	options: { household?: string; query?: string } = {},
) {
	return new Request(`https://expenses.example/api/expense-drafts${options.query ?? ""}`, {
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: { cookie: `depto-household=${options.household ?? HOME}` },
		method,
	});
}

const at = (id: string) => ({ params: Promise.resolve({ id }) });

async function create(content: ExpenseDraftPatch, idempotencyKey?: string): Promise<ExpenseDraft> {
	const response = await createDraft(call("POST", { content, idempotencyKey }));
	expect(response.ok).toBe(true);
	return ((await response.json()) as { draft: ExpenseDraft }).draft;
}

async function detail(id: string): Promise<ExpenseDraftDetailResponse> {
	const response = await getDraft(call("GET"), at(id));
	expect(response.status).toBe(200);
	return (await response.json()) as ExpenseDraftDetailResponse;
}

async function share(draft: ExpenseDraft): Promise<ExpenseDraft> {
	const response = await shareDraft(
		call("PUT", { version: draft.version, visibility: "household" }),
		at(draft.id),
	);
	expect(response.status).toBe(200);
	return ((await response.json()) as { draft: ExpenseDraft }).draft;
}

async function attach(draft: ExpenseDraft, version = draft.version) {
	return attachReceipt(
		new Request(`https://expenses.example/receipt?version=${version}`, {
			body: PNG_BYTES,
			headers: {
				"content-type": "image/png",
				cookie: `depto-household=${HOME}`,
				"x-receipt-filename": "boleta.png",
				"x-receipt-size": String(PNG_BYTES.byteLength),
			},
			method: "PUT",
		}),
		at(draft.id),
	);
}

const objectKeys = async () =>
	(await state.receipts!.list()).objects.map((object) => object.key).sort();

const receiptKey = (table: "expense_drafts" | "expenses", id: string) =>
	state
		.database!.prepare(`SELECT receipt_object_key FROM ${table} WHERE id = ?`)
		.bind(id)
		.first<string | null>("receipt_object_key");

/** Everything a draft must never touch, as each entry point reports it. */
async function ledger() {
	const [counts, history, balance, expenses, report] = await Promise.all([
		state
			.database!.prepare(
				`SELECT (SELECT COUNT(*) FROM expenses) AS expenses,
				        (SELECT COUNT(*) FROM expense_shares) AS shares,
				        (SELECT COUNT(*) FROM reimbursements) AS reimbursements,
				        (SELECT COUNT(*) FROM mcp_idempotency_records) AS retries`,
			)
			.first(),
		state.database!.prepare("SELECT * FROM expense_history ORDER BY id").all(),
		getDashboardSummary({ currentParticipantId: CAMILA, householdId: HOME }),
		listExpenses({}, { currentParticipantId: CAMILA, householdId: HOME }),
		getExpenseReport(HOME, { dateFrom: "2026-01-01", dateTo: "2026-12-31" }),
	]);
	return {
		balance: balance.unwrap(),
		counts,
		expenses: expenses.unwrap().expenses,
		history: history.results,
		report: report.unwrap(),
	};
}

/** Runs `interfere` after a publisher has read the draft but before its transaction commits. */
function interruptBeforeCommit(interfere: () => Promise<unknown>): D1Database {
	let pending = true;
	return new Proxy(state.database!, {
		get(target, property) {
			if (property === "batch") {
				return async (statements: D1PreparedStatement[]) => {
					if (pending) {
						pending = false;
						await interfere();
					}
					return target.batch(statements);
				};
			}
			const value = Reflect.get(target, property) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Runs `interfere` as soon as the first draft update commits, before anything else is read. */
function interruptAfterCommit(interfere: () => Promise<unknown>): D1Database {
	let pending = true;
	let updated = false;
	async function finish<T>(write: Promise<T>): Promise<T> {
		const result = await write;
		if (pending && updated) {
			pending = false;
			await interfere();
		}
		return result;
	}
	return new Proxy(state.database!, {
		get(target, property) {
			if (property === "prepare")
				return (sql: string) => {
					const statement = target.prepare(sql);
					if (!sql.includes("UPDATE expense_drafts")) return statement;
					updated = true;
					return {
						bind: (...values: unknown[]) => {
							const bound = statement.bind(...values);
							const run = bound.run.bind(bound);
							bound.run = (<T>() => finish(run<T>())) as typeof bound.run;
							return bound;
						},
					};
				};
			if (property === "batch")
				return (statements: D1PreparedStatement[]) => finish(target.batch(statements));
			const value = Reflect.get(target, property) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

const actor = (userId: Account, participantId: string): SessionActor => ({
	displayName: userId,
	householdId: HOME,
	householdRole: userId === "alvaro" ? "admin" : "member",
	participantId,
	source: "session",
	userId,
	username: userId,
});

describe("expense drafts", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		await insertTestHousehold(bindings.database, CABIN, "Cabaña", "cabin-");
		await bindings.database.batch([
			prepareTestAccount(bindings.database, { id: "alvaro", email: "alvaro@example.com" }),
			prepareTestAccount(bindings.database, { id: "camila", email: "camila@example.com" }),
			prepareTestAccount(bindings.database, { id: "trinidad" }),
			prepareTestMembership(bindings.database, {
				participantId: ALVARO,
				role: "admin",
				userId: "alvaro",
			}),
			prepareTestMembership(bindings.database, { participantId: CAMILA, userId: "camila" }),
			prepareTestMembership(bindings.database, { participantId: TRINIDAD, userId: "trinidad" }),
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

	it("resumes unfinished work and publishes the previewed split, lines, and file at once", async () => {
		const before = await ledger();
		const started = await create({ name: "Supermercado" });
		expect((await detail(started.id)).review).toMatchObject({
			errors: {
				amountMinor: expect.any(Array),
				kindId: expect.any(Array),
				paidByParticipantId: expect.any(Array),
				participantIds: expect.any(Array),
			},
			ready: false,
		});

		const attached = await attach(started);
		expect(attached.status).toBe(200);
		const [uploadedKey] = await objectKeys();
		// The receipt still has a line without an amount.
		const partial = await saveDraft(
			call("PATCH", {
				content: {
					itemization: { items: [{ label: "Pan", netAmountMinor: 3001 }, { label: "Café" }] },
					merchantRut: "pendiente",
				},
				version: 2,
			}),
			at(started.id),
		);
		expect(partial.status).toBe(200);
		const saved = ((await partial.json()) as { draft: ExpenseDraft }).draft;
		expect(saved.content).toMatchObject({ merchantRut: "pendiente", name: "Supermercado" });
		const [bread, coffee] = saved.content.itemization!.items;

		await saveDraft(
			call("PATCH", {
				content: {
					...COMPLETE,
					amountMinor: 7001,
					initialPaidParticipantIds: [TRINIDAD],
					itemization: {
						discountMinor: 1000,
						items: [bread, { ...coffee, netAmountMinor: 5000, participantIds: [CAMILA] }],
					},
					merchantRut: "76.123.456-0",
					name: "Supermercado",
				},
				version: 3,
			}),
			at(started.id),
		);
		const ready = await detail(started.id);
		expect(ready.review.ready).toBe(true);
		expect(await ledger()).toEqual(before);

		const published = await publishDraft(call("POST", { version: 4 }), at(started.id));
		expect(published.status).toBe(201);
		const { expense, expenseId } = (await published.json()) as PublishDraftResponse;
		expect(expense).toMatchObject({
			amountMinor: 7001,
			hasReceipt: true,
			itemization: { items: [{ id: bread.id }, { id: coffee.id, label: "Café" }] },
			merchantRut: "76.123.456-0",
			receiptFilename: "boleta.png",
			version: expect.any(Number),
		});
		if (!ready.review.ready) throw new Error("unreachable");
		expect(
			expense!.shares.map(({ participant, shareAmountMinor, status }) => ({
				participant,
				shareAmountMinor,
				status,
			})),
		).toEqual(ready.review.shares);

		// The expense took over the file that was uploaded to the draft. No copy, no leftover.
		expect(await objectKeys()).toEqual([uploadedKey]);
		expect(await receiptKey("expenses", expenseId)).toBe(uploadedKey);
		expect(await receiptKey("expense_drafts", started.id)).toBeNull();
		expect((await detail(started.id)).draft).toMatchObject({
			publishedExpenseId: expenseId,
			status: "published",
		});
		expect((await countExpenseDrafts(actor("camila", CAMILA))).unwrap()).toBe(0);
		const after = await ledger();
		expect(after.counts).toMatchObject({ expenses: 1, shares: 3 });
		expect(after.history[0]).toMatchObject({ action: "created", actor_user_id: "camila" });
	});

	it("keeps drafts private until shared, and within the household afterwards", async () => {
		const draft = await create(COMPLETE);
		await attach(draft);
		const attempts = () => [
			getDraft(call("GET"), at(draft.id)),
			getReceipt(call("GET"), at(draft.id)),
			saveDraft(call("PATCH", { content: { name: "Ajeno" }, version: 2 }), at(draft.id)),
			shareDraft(call("PUT", { version: 2, visibility: "household" }), at(draft.id)),
			publishDraft(call("POST", { version: 2 }), at(draft.id)),
			discardDraft(call("DELETE", undefined, { query: "?version=2" }), at(draft.id)),
			removeReceipt(call("DELETE", undefined, { query: "?version=2" }), at(draft.id)),
			attach(draft, 2),
		];
		const statuses = async () =>
			Promise.all(attempts().map(async (attempt) => (await attempt).status));
		const hidden = Array.from({ length: 8 }, () => 404);

		// Not even an admin of the household can see someone else's private draft.
		signIn("alvaro");
		expect(await statuses()).toEqual(hidden);
		expect(await (await listDrafts(call("GET"))).json()).toEqual({ drafts: [] });

		// The creator's own membership in another household does not reach it either.
		signIn("camila");
		const elsewhere = await getDraft(call("GET", undefined, { household: CABIN }), at(draft.id));
		expect(elsewhere.status).toBe(404);

		// Connected applications reach drafts only through MCP, never through the web routes.
		const bearer = call("GET");
		bearer.headers.set("authorization", `Bearer ${"a".repeat(43)}`);
		expect((await getDraft(bearer, at(draft.id))).status).toBe(401);

		const shared = await share((await detail(draft.id)).draft);
		signIn("trinidad");
		expect(await (await listDrafts(call("GET"))).json()).toMatchObject({
			drafts: [{ creatorName: "Camila", id: draft.id, isCreator: false, visibility: "household" }],
		});
		expect((await getReceipt(call("GET"), at(draft.id))).status).toBe(200);
		const editId = crypto.randomUUID();
		const edited = await saveDraft(
			call("PATCH", { content: { name: "Feria libre" }, editId, version: shared.version }),
			at(draft.id),
		);
		expect(edited.status).toBe(200);
		expect((await detail(draft.id)).draft.lastEditId).toBe(editId);
		signIn("camila");
		expect((await detail(draft.id)).draft.lastEditId).toBeUndefined();
		signIn("trinidad");
		const version = shared.version + 1;
		// Reach over a shared draft is not ownership.
		const unshare = call("PUT", { version, visibility: "private" });
		expect((await shareDraft(unshare, at(draft.id))).status).toBe(403);
		const discard = call("DELETE", undefined, { query: `?version=${version}` });
		expect((await discardDraft(discard, at(draft.id))).status).toBe(403);

		// Leaving the household ends access on the next request, even to one's own drafts.
		await endHouseholdMembership(HOME, "camila");
		signIn("camila");
		expect((await getDraft(call("GET"), at(draft.id))).status).toBe(404);
		const left = await publishDraftForActor(actor("camila", CAMILA), draft.id, version);
		expect(left).toEqual({ kind: "not_found" });
		// The shared draft stays with the household, where an admin can clear it.
		signIn("alvaro");
		const cleared = call("DELETE", undefined, { query: `?version=${version}` });
		expect((await discardDraft(cleared, at(draft.id))).status).toBe(204);
		expect(await objectKeys()).toEqual([]);
	});

	it("ends a disabled account's access and leaves its private drafts unreachable", async () => {
		const draft = await create(COMPLETE);
		await bindings.database
			.prepare("UPDATE app_users SET disabled_at = '2026-07-10' WHERE id = 'camila'")
			.run();
		const outcome = await publishDraftForActor(actor("camila", CAMILA), draft.id, 1);
		expect(outcome).toEqual({ kind: "not_found" });
		signIn("alvaro");
		expect((await getDraft(call("GET"), at(draft.id))).status).toBe(404);
	});

	it("creates one expense for concurrent publishers and for every later retry", async () => {
		const draft = await share(await create(COMPLETE));
		const { version } = draft;
		const outcomes = await Promise.all([
			publishDraftForActor(actor("camila", CAMILA), draft.id, version),
			publishDraftForActor(actor("camila", CAMILA), draft.id, version),
			publishDraftForActor(actor("trinidad", TRINIDAD), draft.id, version),
			publishDraftForActor(actor("alvaro", ALVARO), draft.id, version),
		]);
		expect(outcomes.map(({ kind }) => kind)).toEqual(Array(4).fill("published"));
		const results = outcomes.flatMap((outcome) => (outcome.kind === "published" ? [outcome] : []));
		expect(results.filter(({ replayed }) => !replayed)).toHaveLength(1);
		expect(new Set(results.map(({ expenseId }) => expenseId)).size).toBe(1);

		const retry = await publishDraft(call("POST", { version }), at(draft.id));
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({
			expenseId: results[0].expenseId,
			replayed: true,
		});
		// Someone who reviewed an older version is told, rather than shown a success they never saw.
		const older = await publishDraft(call("POST", { version: version - 1 }), at(draft.id));
		expect(older.status).toBe(409);
		expect(await older.json()).toMatchObject({
			code: "DRAFT_ALREADY_PUBLISHED",
			expenseId: results[0].expenseId,
		});
		expect((await ledger()).counts).toEqual({
			expenses: 1,
			reimbursements: 0,
			retries: 1,
			shares: 3,
		});
	});

	it("publishes nothing when the draft changes, closes, or leaves reach before the commit", async () => {
		const cases: Array<[string, (draft: ExpenseDraft) => Promise<unknown>, string]> = [
			[
				"edited",
				({ id, version }) =>
					saveDraft(call("PATCH", { content: { amountMinor: 99_000 }, version }), at(id)),
				"version_conflict",
			],
			[
				"discarded",
				({ id, version }) =>
					discardDraft(call("DELETE", undefined, { query: `?version=${version}` }), at(id)),
				"closed",
			],
			[
				"made private",
				({ id, version }) => shareDraft(call("PUT", { version, visibility: "private" }), at(id)),
				"not_found",
			],
		];
		for (const [name, interfere, expected] of cases) {
			const draft = await share(await create(COMPLETE));
			const outcome = await publishDraftForActor(
				actor("trinidad", TRINIDAD),
				draft.id,
				draft.version,
				{ database: interruptBeforeCommit(() => interfere(draft)), receipts: bindings.receipts },
			);
			expect(outcome.kind, name).toBe(expected);
		}
		expect((await ledger()).counts).toEqual({
			expenses: 0,
			reimbursements: 0,
			retries: 0,
			shares: 0,
		});
	});

	it("refuses every save on an older version, even when its values are already there", async () => {
		const draft = await create(COMPLETE);
		const editId = crypto.randomUUID();
		const save = (content: ExpenseDraftPatch, id: string) =>
			saveDraft(call("PATCH", { content, editId: id, version: 1 }), at(draft.id));
		// Two tabs of one account. The second one knows nothing about the new amount.
		expect((await save({ amountMinor: 45_000, name: "Feria del sábado" }, editId)).status).toBe(
			200,
		);
		const stale = await save({ name: "Feria del sábado" }, crypto.randomUUID());
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			code: "DRAFT_VERSION_CONFLICT",
			draft: { amountMinor: 45_000, lastEditId: editId, name: "Feria del sábado", version: 2 },
		});
		expect((await share((await detail(draft.id)).draft)).lastEditId).toBeUndefined();
	});

	it("answers with the version a save wrote, even if another one lands right after", async () => {
		const draft = await create(COMPLETE);
		const database = interruptAfterCommit(() =>
			saveDraft(call("PATCH", { content: { amountMinor: 99_000 }, version: 2 }), at(draft.id)),
		);
		const saved = await saveDraftForActor(
			actor("camila", CAMILA),
			draft.id,
			{ name: "Feria del sábado" },
			1,
			{ database },
		);
		expect(saved).toMatchObject({
			draft: { amountMinor: 10_000, name: "Feria del sábado", version: 2 },
			kind: "updated",
		});
		expect((await detail(draft.id)).draft).toMatchObject({ amountMinor: 99_000, version: 3 });
	});

	it("keeps the identity of receipt lines that are sent again without their IDs", async () => {
		const draft = await create(COMPLETE);
		const bread = { label: "Pan", netAmountMinor: 3000 };
		const coffee = { label: "Café", netAmountMinor: 4000, participantIds: [CAMILA] };
		const send = async (items: object[], version: number) =>
			saveDraft(call("PATCH", { content: { itemization: { items } }, version }), at(draft.id));
		const lines = async () => (await detail(draft.id)).draft.content.itemization!.items;

		expect((await send([bread, bread, coffee], 1)).status).toBe(200);
		const stored = await lines();
		// A lost answer, then the same lines again on the version that answer would have named.
		expect((await send([bread, bread, coffee], 1)).status).toBe(409);
		expect((await send([bread, bread, coffee], 2)).status).toBe(200);
		expect(await lines()).toEqual(stored);

		const changed = await send([coffee, { ...bread, netAmountMinor: 3500 }], 3);
		expect(changed.status).toBe(200);
		const [sameCoffee, newBread] = await lines();
		expect(sameCoffee.id).toBe(stored[2].id);
		expect(stored.map((line) => line.id)).not.toContain(newBread.id);
		expect((await send([sameCoffee, sameCoffee], 4)).status).toBe(400);
	});

	it("keeps product details on the right line when an older editor reorders the receipt", async () => {
		const bread = { id: "pan", label: "Pan", netAmountMinor: 3000 };
		const milk = { id: "leche", label: "Leche", netAmountMinor: 7000 };
		const draft = await create({ ...COMPLETE, itemization: { items: [bread, milk] } });
		// A draft saved with product details may have passed through the compatibility release.
		await state
			.database!.prepare(
				"UPDATE expense_drafts SET content=json_set(content,'$.itemization.items[1].product',json_object('brand','Campo')) WHERE id=?",
			)
			.bind(draft.id)
			.run();
		const content = { itemization: { items: [{ ...milk, label: "Leche entera" }, bread] } };
		const saved = await saveDraft(call("PATCH", { content, version: draft.version }), at(draft.id));
		expect(saved.status).toBe(200);
		const version = draft.version + 1;
		const { draft: open } = await detail(draft.id);
		expect(open.status).toBe("open");
		expect(open.version).toBe(version);
		expect(open.content.itemization!.items).toEqual([
			{ ...milk, label: "Leche entera", product: { brand: "Campo" } },
			bread,
		]);
		const published = await publishDraft(call("POST", { version }), at(draft.id));
		expect(published.status).toBe(201);
		const { expense } = (await published.json()) as PublishDraftResponse;
		expect(expense?.itemization?.items[0]).toMatchObject({
			id: milk.id,
			product: { brand: "Campo" },
		});
		expect(expense?.itemization?.items[1].product).toBeUndefined();
	});

	it("asks the web API's callers to confirm a payment whose receipt part changes", async () => {
		const lines = (netAmountMinor: number) => ({
			items: [
				{ id: "pan", label: "Pan", netAmountMinor, participantIds: [CAMILA] },
				{ id: "té", label: "Té", netAmountMinor: 10_000 - netAmountMinor },
			],
		});
		const marked = { initialPaidParticipantIds: [CAMILA] };
		const draft = await create({
			...COMPLETE,
			...marked,
			itemization: lines(4_000),
			participantIds: [ALVARO],
		});
		const send = (content: Record<string, unknown>) =>
			saveDraft(call("PATCH", { content, version: 1 }), at(draft.id));
		const refused = await send({ itemization: lines(8_000) });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			code: "PAYMENT_CONFIRMATION_REQUIRED",
			draft: { version: 1 },
			errors: { initialPaidParticipantIds: [expect.stringContaining("Camila")] },
		});
		expect((await send({ ...marked, itemization: lines(8_000) })).status).toBe(200);
	});

	it("never picks a previously paid amount by the order of contradictory manual entries", async () => {
		const draft = await create({
			...COMPLETE,
			participantIds: [ALVARO, CAMILA],
			splitMode: "custom",
			initialPaidParticipantIds: [CAMILA],
		});
		// Older clients could supply several amounts for the same participant.
		for (const amounts of [[0, 5_000], [5_000, 0], [], [5_000]]) {
			const shareAllocations = [
				{ participantId: ALVARO, shareAmountMinor: 5_000 },
				...amounts.map((shareAmountMinor) => ({ participantId: CAMILA, shareAmountMinor })),
			];
			await bindings.database
				.prepare("UPDATE expense_drafts SET content = ? WHERE id = ?")
				.bind(JSON.stringify({ ...draft.content, shareAllocations }), draft.id)
				.run();
			const content = { itemization: { items: [{ label: "Pan", netAmountMinor: 10_000 }] } };
			const result = await saveDraft(call("PATCH", { content, version: 1 }), at(draft.id));
			if (amounts.length === 1) expect(result.status).toBe(200);
			else
				expect(await result.json()).toMatchObject({
					code: "PAYMENT_CONFIRMATION_REQUIRED",
					draft: { version: 1 },
					errors: { initialPaidParticipantIds: [expect.stringContaining("Camila")] },
				});
		}
	});

	it("names who would start as paid with nothing to pay, instead of failing", async () => {
		await bindings.database
			.prepare("UPDATE participants SET name = 'Camila' WHERE id = ?")
			.bind(TRINIDAD)
			.run();
		const draft = await create({
			...COMPLETE,
			amountMinor: 2,
			initialPaidParticipantIds: [CAMILA, TRINIDAD],
		});
		const errors = {
			initialPaidParticipantIds: [expect.stringMatching(/^Camila \(2\) tiene \$0/)],
		};
		expect((await detail(draft.id)).review).toEqual({ errors, ready: false });
		const refused = await publishDraft(call("POST", { version: 1 }), at(draft.id));
		expect(refused.status).toBe(400);
		expect(await refused.json()).toMatchObject({ errors });
		expect((await ledger()).counts).toMatchObject({ expenses: 0 });
	});

	it("keeps product details an older page omits, and publishes them once they are complete", async () => {
		const items = (product?: object | null) => [
			{
				id: "pan",
				label: "Pan",
				netAmountMinor: 10_000,
				...(product === undefined ? {} : { product }),
			},
		];
		const save = async (draft: ExpenseDraft, product?: object | null) => {
			const body = { content: { itemization: { items: items(product) } }, version: draft.version };
			const response = await saveDraft(call("PATCH", body), at(draft.id));
			expect(response.status).toBe(200);
			return ((await response.json()) as { draft: ExpenseDraft }).draft;
		};
		const unfinished = { quantityMilli: 1_500, quantityUnit: "un" };
		let draft = await create(COMPLETE);
		draft = await save(draft, unfinished);
		draft = await save(draft);
		expect(draft.content.itemization!.items[0].product).toEqual(unfinished);
		expect((await detail(draft.id)).review).toMatchObject({ ready: false });

		const product = { quantityMilli: 1_500, quantityUnit: "kg" };
		draft = await save(draft, product);
		const response = await publishDraft(call("POST", { version: draft.version }), at(draft.id));
		expect(response.status).toBe(201);
		const { expense } = (await response.json()) as PublishDraftResponse;
		expect(expense?.itemization?.items[0].product).toEqual(product);
	});

	it("names former members instead of dropping them, and asks to replace them", async () => {
		const draft = await create({
			...COMPLETE,
			paidByParticipantId: TRINIDAD,
			itemization: {
				items: [{ label: "Café", netAmountMinor: 10_000, participantIds: [TRINIDAD] }],
			},
		});
		await endHouseholdMembership(HOME, "trinidad");
		const { draft: resumed, review } = await detail(draft.id);
		expect(resumed.participants).toContainEqual(
			expect.objectContaining({ active: false, id: TRINIDAD, name: "Trinidad" }),
		);
		expect(review).toMatchObject({
			errors: {
				paidByParticipantId: [expect.stringContaining("Trinidad ya no está")],
				participantIds: [expect.stringContaining("Trinidad ya no está")],
				itemization: [expect.stringContaining("Línea 1 (Café): Trinidad ya no está")],
			},
		});
		const refused = await publishDraft(call("POST", { version: 1 }), at(draft.id));
		expect(refused.status).toBe(400);
		expect((await ledger()).counts).toMatchObject({ expenses: 0 });
	});

	it("rejects people and categories of another household", async () => {
		for (const content of [
			{ participantIds: ["cabin_camila"] },
			{ paidByParticipantId: "cabin_camila" },
			{ itemization: { items: [{ label: "Pan", participantIds: ["cabin_camila"] }] } },
			{ kindId: "cabin-kind-other" },
		]) {
			const response = await createDraft(call("POST", { content }));
			expect(response.status, JSON.stringify(content)).toBe(400);
		}
	});

	it("rejects a second amount for the same person without replacing the stored division", async () => {
		const draft = await create(COMPLETE);
		const share = { participantId: CAMILA, shareAmountMinor: 0 };
		const response = await saveDraft(
			call("PATCH", {
				content: {
					splitMode: "custom",
					shareAllocations: [share, { ...share, shareAmountMinor: 3_000 }],
				},
				version: draft.version,
			}),
			at(draft.id),
		);
		expect(response.status).toBe(400);
		expect(await (await getDraft(call("GET"), at(draft.id))).json()).toMatchObject({
			draft: { version: draft.version, content: { splitMode: "equal", shareAllocations: [] } },
		});
	});

	it("keeps a draft upload readable if the database commits after a timeout", async () => {
		const draft = await create(COMPLETE);
		let pending: D1PreparedStatement[] = [];
		state.database = new Proxy(bindings.database, {
			get(target, property) {
				if (property === "batch")
					return async (statements: D1PreparedStatement[]) => {
						pending = statements;
						throw new Error("Timed out before the write completed");
					};
				const value = Reflect.get(target, property) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		expect((await attach(draft)).status).toBe(503);
		state.database = bindings.database;
		expect(pending.length).toBeGreaterThan(0);
		await bindings.database.batch(pending);
		const file = await getReceipt(call("GET"), at(draft.id));
		expect(file.status).toBe(200);
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG_BYTES);
	});

	it("deletes only the file a draft stops using", async () => {
		await bindings.receipts.put("receipts/unrelated.png", PNG_BYTES);
		const draft = await create(COMPLETE);
		await attach(draft);
		const firstKey = await receiptKey("expense_drafts", draft.id);
		const first = (await detail(draft.id)).draft.receipt;
		// A stale upload leaves neither a change nor its own file behind.
		expect((await attach(draft, 1)).status).toBe(409);
		expect(await objectKeys()).toEqual([firstKey, "receipts/unrelated.png"].sort());

		expect((await attach(draft, 2)).status).toBe(200);
		const secondKey = await receiptKey("expense_drafts", draft.id);
		expect(secondKey).not.toBe(firstKey);
		const second = (await detail(draft.id)).draft.receipt;
		expect(second).toMatchObject({ filename: first?.filename, sizeBytes: first?.sizeBytes });
		expect(second).toHaveProperty("uploadId", expect.any(String));
		expect(second).not.toEqual(first);
		expect(await objectKeys()).toEqual([secondKey, "receipts/unrelated.png"].sort());

		const discard = () =>
			discardDraft(call("DELETE", undefined, { query: "?version=3" }), at(draft.id));
		expect((await discard()).status).toBe(204);
		expect((await discard()).status).toBe(204);
		expect(await objectKeys()).toEqual(["receipts/unrelated.png"]);
		// Discarding erases what was written, not just the link to it.
		const row = await bindings.database
			.prepare("SELECT content, status FROM expense_drafts WHERE id = ?")
			.bind(draft.id)
			.first();
		expect(row).toEqual({ content: "{}", status: "discarded" });
		expect((await publishDraft(call("POST", { version: 4 }), at(draft.id))).status).toBe(409);
	});

	it("returns the first draft when its creation is retried", async () => {
		const first = await create(COMPLETE, "key-1");
		expect((await create(COMPLETE, "key-1")).id).toBe(first.id);
		const changed = await createDraft(
			call("POST", { content: { name: "Otro" }, idempotencyKey: "key-1" }),
		);
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({
			code: "IDEMPOTENCY_CONFLICT",
			draft: { id: first.id },
		});
		expect((await countExpenseDrafts(actor("camila", CAMILA))).unwrap()).toBe(1);
	});

	it("keeps publishing idempotent after the expense is deleted", async () => {
		const draft = await create(COMPLETE);
		const published = await publishDraftForActor(actor("camila", CAMILA), draft.id, 1);
		if (published.kind !== "published") throw new Error("fixture failed");
		await bindings.database
			.prepare("UPDATE expenses SET deleted_at = '2026-07-10' WHERE id = ?")
			.bind(published.expenseId)
			.run();
		expect(await publishDraftForActor(actor("camila", CAMILA), draft.id, 1)).toEqual({
			expense: null,
			expenseId: published.expenseId,
			kind: "published",
			replayed: true,
		});
		expect((await findExpenseById(HOME, published.expenseId)).unwrap()).toBeNull();
	});
});
