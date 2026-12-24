import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { auth } from "@/auth";
import { GET as openHousehold } from "@/app/households/open/route";
import { DELETE, GET, POST } from "@/app/mcp/route";
import { createExpense, softDeleteExpense } from "@/lib/db/expenses";
import { endHouseholdMembership } from "@/lib/db/households";
import { getMonthlyStatement } from "@/lib/db/monthly-statement";
import {
	createGrantAndAuthorizationCode,
	createOAuthClient,
	insertAccessAndRefreshTokens,
} from "@/lib/db/oauth";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import { expenseActorBatch } from "@/lib/db/expense-history";
import { getRedirectReview, resolveRedirect } from "@/lib/db/redirect-payment";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { decideAgreement, proposeAgreement } from "@/lib/db/settlement-actions";
import { findAgreement } from "@/lib/db/settlements";
import {
	applyTransfer,
	previewTransferApplication,
	readTransferSnapshot,
	releaseAllocation,
} from "@/lib/db/transfers";
import {
	MonthlyStatementSchema,
	ReimbursementPreviewSchema,
	SettlementPlanSchema,
} from "@/lib/mcp/report-schemas";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import type { MemberActor } from "@/lib/types/actor";
import type { OAuthScope } from "@/lib/types/oauth";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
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

const origin = "https://expenses.example";
const CABIN = "household_cabin";
const member = (name: string): MemberActor => ({
	householdId: HOME,
	participantId: `participant_${name}`,
	userId: name,
});
const ALVARO = member("alvaro");
const CAMILA = member("camila");
const TRINIDAD = member("trinidad");
const CABIN_ALVARO = { ...ALVARO, householdId: CABIN, participantId: "cabin_alvaro" };
const CABIN_OTHER = { householdId: CABIN, participantId: "cabin_other", userId: "other" };

const REPORTS = {
	get_monthly_statement: "statements:read",
	get_settlement_plan: "settlements:read",
	preview_reimbursement: "reimbursements:preview",
} as const satisfies Record<string, OAuthScope>;
const ALL_REPORTS = Object.values(REPORTS);
const EARLIER: OAuthScope[] = [
	"bills:observe",
	"bills:read",
	"drafts:read",
	"drafts:write",
	"expenses:read",
	"expenses:write",
	"reimbursements:write",
];

describe("MCP payment previews, settlement plans and statements", () => {
	let bindings: TestBindings;
	let db: D1Database;
	const clients: Client[] = [];

	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		state.database = db;
		state.receipts = bindings.receipts;
		await insertTestHousehold(db, CABIN, "Cabaña", "cabin-");
		for (const [actor, displayName] of [
			[ALVARO, "Álvaro"],
			[CAMILA, "Camila"],
			[TRINIDAD, "Trinidad"],
			[CABIN_OTHER, "Vecina"],
		] as const)
			await insertTestUser(db, { displayName, id: actor.userId, ...actor });
		await prepareTestMembership(db, { ...CABIN_ALVARO, role: "admin" }).run();
	});
	afterEach(async () => {
		vi.useRealTimers();
		await Promise.all(clients.splice(0).map((client) => client.close()));
		await bindings.dispose();
	});

	async function connect(actor: MemberActor, scopes: OAuthScope[] = ALL_REPORTS) {
		const registered = (
			await createOAuthClient({
				clientSecretHash: null,
				grantTypes: ["authorization_code"],
				name: "SDK",
				redirectUris: ["https://client.example/callback"],
				responseTypes: ["code"],
				scopes,
				tokenEndpointAuthMethod: "none",
			})
		).unwrap();
		const grant = (
			await createGrantAndAuthorizationCode({
				clientId: registered.id,
				codeChallenge: "a".repeat(43),
				codeHash: await sha256Base64Url(crypto.randomUUID()),
				householdId: actor.householdId,
				redirectUri: registered.redirectUris[0],
				resource: origin,
				scopes,
				userId: actor.userId,
			})
		).unwrap()!;
		const token = createOAuthCredential();
		(
			await insertAccessAndRefreshTokens({
				accessTokenHash: await sha256Base64Url(token),
				clientId: registered.id,
				grantId: grant.grantId,
				resource: origin,
				scopes,
				userId: actor.userId,
			})
		).unwrap();
		const client = new Client({ name: "reports-sdk", version: "1" });
		clients.push(client);
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
				fetch: async (input, init) => {
					const request = new Request(input, init);
					request.headers.set("host", "expenses.example");
					if (request.method === "POST") return POST(request);
					return request.method === "GET" ? GET() : DELETE();
				},
				requestInit: { headers: { authorization: `Bearer ${token}` } },
			}),
		);
		await client.listTools(); // Enables SDK output-schema validation on subsequent calls.
		return client;
	}

	const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
		client.callTool({ arguments: args, name });
	/** Parses a success. The strict client-side schema already rejected any extra field. */
	async function read<T extends z.ZodRawShape>(
		client: Client,
		name: string,
		args: Record<string, unknown>,
		shape: T,
	) {
		const result = await call(client, name, args);
		expect(result.isError, JSON.stringify(result)).not.toBe(true);
		return z
			.object({
				household: z.object({ id: z.string(), name: z.string() }),
				reviewUrl: z.string(),
				...shape,
			})
			.parse(result.structuredContent);
	}
	const preview = async (client: Client, args: Record<string, unknown>) =>
		(await read(client, "preview_reimbursement", args, { preview: ReimbursementPreviewSchema }))
			.preview;
	const plan = async (client: Client) =>
		(await read(client, "get_settlement_plan", {}, { plan: SettlementPlanSchema })).plan;
	const statement = async (client: Client, month: string) =>
		(await read(client, "get_monthly_statement", { month }, { statement: MonthlyStatementSchema }))
			.statement;
	const error = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
		const result = await call(client, name, args);
		expect(result.isError).toBe(true);
		return result.structuredContent as { availableMinor?: number; code: string } | undefined;
	};

	/** Everything stored except OAuth, where reading may note when a connection was last used. */
	async function stored() {
		const tables = await db
			.prepare(
				`SELECT name FROM sqlite_master WHERE type = 'table'
				 AND name NOT LIKE 'oauth_%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
			)
			.all<{ name: string }>();
		const snapshot = await db.batch(
			tables.results.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`)),
		);
		return tables.results.map(({ name }, index) => [name, snapshot[index].results]);
	}

	const owe = async (
		debtor: MemberActor,
		creditor: MemberActor,
		amountMinor: number,
		expenseDate = "2025-11-30",
		name = "Supermercado",
	) =>
		(
			await createExpense(
				debtor.householdId,
				{
					amountMinor,
					currency: "CLP",
					expenseDate,
					kindId: debtor.householdId === HOME ? "kind-other" : "cabin-kind-other",
					name,
					paidByParticipantId: creditor.participantId,
					participantIds: [debtor.participantId],
				},
				creditor.userId,
				db,
			)
		).unwrap().id;
	async function pay(
		debtor: MemberActor,
		creditor: MemberActor,
		amountMinor: number,
		paidOn?: string,
	) {
		const result = await recordReimbursement(
			{
				amountMinor,
				idempotencyKey: crypto.randomUUID(),
				paidOn,
				paidToParticipantId: creditor.participantId,
			},
			debtor,
			"hash",
			null,
			db,
		);
		if (result.kind !== "recorded") throw new Error(result.kind);
		return result.payment.id;
	}
	async function release(actor: MemberActor, transferId: string, at?: Date) {
		const { transfer, shares } = (await readTransferSnapshot(db, actor.householdId, transferId))!;
		for (const { id: allocationId, shareId } of transfer.allocations) {
			const { remainingMinor } = shares[shareId];
			const result = await releaseAllocation(
				actor,
				{ allocationId, remainingMinor, transferId },
				db,
				at,
			);
			expect(result.unwrap().kind).toBe("done");
		}
	}
	/** Álvaro owes Camila 10.000, Camila owes Trinidad 8.000 and Trinidad owes Álvaro 3.000. */
	async function triangle() {
		await owe(ALVARO, CAMILA, 10_000, undefined, "Arriendo");
		await owe(CAMILA, TRINIDAD, 8_000, undefined, "Luz");
		await owe(TRINIDAD, ALVARO, 3_000, undefined, "Feria");
	}
	async function propose(kind: "offset" | "redirect") {
		const { plan } = (await getSettlementSimulation(ALVARO, db)).unwrap()!;
		const path =
			kind === "offset"
				? plan!.offsets[0]
				: plan!.transfers.flatMap((t) => t.paths).find((p) => p.token)!;
		const result = (
			await proposeAgreement(
				ALVARO,
				{ kind, token: path.token!, idempotencyKey: crypto.randomUUID() },
				db,
			)
		).unwrap();
		if (result.kind !== "saved") throw new Error(result.kind);
		return { id: result.id, termsToken: path.token! };
	}
	it("previews a payment exactly as recording it applies it, and writes nothing", async () => {
		const oldest = await owe(ALVARO, CAMILA, 4_000, "2025-11-01", "Agua");
		const middle = await owe(ALVARO, CAMILA, 3_000, "2025-11-02", "Gas");
		const newest = await owe(ALVARO, CAMILA, 2_000, "2025-11-03", "Feria");
		await owe(CAMILA, ALVARO, 500);
		const client = await connect(ALVARO);
		const to = { paidToParticipantId: CAMILA.participantId };
		const before = await stored();

		const byAge = await preview(client, { ...to, amountMinor: 5_000 });
		expect(byAge).toEqual({
			allocations: [
				{
					amountMinor: 4_000,
					expenseDate: "2025-11-01",
					expenseId: oldest,
					name: "Agua",
					owedMinor: 4_000,
					remainingMinor: 0,
				},
				{
					amountMinor: 1_000,
					expenseDate: "2025-11-02",
					expenseId: middle,
					name: "Gas",
					owedMinor: 3_000,
					remainingMinor: 2_000,
				},
			],
			amountDueToMeMinor: 500,
			amountMinor: 5_000,
			paidToParticipant: { id: CAMILA.participantId, name: "Camila" },
			remainingDebtMinor: 4_000,
			similarTransfers: [],
			unappliedMinor: 0,
		});
		const chosen = {
			...to,
			amountMinor: 2_500,
			expenseIds: [newest, middle],
			paidOn: "2025-12-01",
		};
		const inOrder = await preview(client, chosen);
		expect(inOrder.allocations).toMatchObject([
			{ amountMinor: 2_000, expenseId: newest, remainingMinor: 0 },
			{ amountMinor: 500, expenseId: middle, remainingMinor: 2_500 },
		]);
		expect(await stored()).toEqual(before);

		const writer = await connect(ALVARO, ["reimbursements:write"]);
		const recorded = await call(writer, "record_reimbursement", {
			...chosen,
			idempotencyKey: "external",
		});
		const { payment } = z
			.object({
				payment: z.object({
					allocations: z.array(
						z.object({
							amountMinor: z.number(),
							expenseId: z.string(),
							remainingMinor: z.number(),
						}),
					),
					id: z.string(),
				}),
			})
			.parse(recorded.structuredContent);
		expect(payment.allocations).toEqual(
			inOrder.allocations.map(({ amountMinor, expenseId, remainingMinor }) => ({
				amountMinor,
				expenseId,
				remainingMinor,
			})),
		);

		// Releasing it leaves money that covers nothing. Entering the same payment again is suspicious.
		await release(ALVARO, payment.id);
		expect(await preview(client, chosen)).toMatchObject({
			allocations: inOrder.allocations,
			remainingDebtMinor: 6_500,
			similarTransfers: [{ id: payment.id, paidOn: "2025-12-01" }],
			unappliedMinor: 2_500,
		});
	});

	it("tells apart each reason a payment cannot be previewed", async () => {
		const expenseId = await owe(ALVARO, CAMILA, 4_000);
		const second = await owe(ALVARO, CAMILA, 1_000);
		const foreign = await owe(CABIN_ALVARO, CABIN_OTHER, 900);
		const client = await connect(ALVARO);
		const name = "preview_reimbursement";
		const input = { amountMinor: 1_000, paidToParticipantId: CAMILA.participantId };
		const before = await stored();

		expect(await preview(client, { ...input, expenseIds: [second] })).toMatchObject({
			allocations: [{ expenseId: second, purchaseNumber: 2 }],
		});
		expect(await error(client, name, { ...input, amountMinor: 5_001 })).toMatchObject({
			availableMinor: 5_000,
			code: "INSUFFICIENT_BALANCE",
		});
		expect(
			await error(client, name, { ...input, amountMinor: 1_001, expenseIds: [second] }),
		).toMatchObject({ availableMinor: 1_000, code: "INSUFFICIENT_BALANCE" });
		expect(
			await error(client, name, { ...input, paidToParticipantId: TRINIDAD.participantId }),
		).toMatchObject({ availableMinor: 0, code: "INSUFFICIENT_BALANCE" });
		for (const id of [foreign, "missing"])
			expect(await error(client, name, { ...input, expenseIds: [expenseId, id] })).toMatchObject({
				code: "SELECTION_UNAVAILABLE",
			});
		for (const paidToParticipantId of [ALVARO.participantId, CABIN_OTHER.participantId, "missing"])
			expect(await error(client, name, { ...input, paidToParticipantId })).toMatchObject({
				code: "INVALID_TARGET",
			});
		for (const invalid of [
			{ amountMinor: 1_000.5 },
			{ amountMinor: "1000" },
			{ amountMinor: 0 },
			{ amountMinor: -1 },
			{ amountMinor: Number.MAX_SAFE_INTEGER + 1 },
			{ expenseIds: [] },
			{ expenseIds: [expenseId, expenseId] },
			{ paidOn: "2999-01-01" },
			{ householdId: CABIN },
			{ participantId: CAMILA.participantId },
		])
			// Rejected before any code runs, so there is no business code.
			expect(await error(client, name, { ...input, ...invalid }), JSON.stringify(invalid)).toBe(
				undefined,
			);
		expect(await stored()).toEqual(before);

		await db
			.prepare("UPDATE expense_shares SET paid_to_participant_id = ? WHERE expense_id = ?")
			.bind(TRINIDAD.participantId, expenseId)
			.run();
		// The plan, statement and preview all refuse to invent a disputed recipient.
		for (const paidToParticipantId of [CAMILA.participantId, TRINIDAD.participantId])
			expect(await error(client, name, { ...input, paidToParticipantId })).toMatchObject({
				code: "CREDITOR_CONFLICT",
			});
		for (const report of ["get_settlement_plan", "get_monthly_statement"])
			expect(
				await error(client, report, report === "get_monthly_statement" ? { month: "2025-11" } : {}),
			).toMatchObject({ code: "CREDITOR_CONFLICT" });
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(second).run();
		expect(await error(client, name, { ...input, expenseIds: [expenseId] })).toMatchObject({
			code: "UNSUPPORTED_CURRENCY",
		});
	});

	it("explains suggestions from the original debts without changing or revealing anything else", async () => {
		await triangle();
		// Trinidad paid Camila once, for an expense that no longer uses the money.
		await owe(TRINIDAD, CAMILA, 700);
		await release(TRINIDAD, await pay(TRINIDAD, CAMILA, 700));
		const client = await connect(ALVARO);
		const before = await stored();
		const found = await plan(client);
		const [alvaro, camila, trinidad] = [ALVARO, CAMILA, TRINIDAD].map((a) => a.participantId);
		const sorted = (debts: { amountMinor: number; creditorId: string; debtorId: string }[]) =>
			debts
				.map(({ amountMinor, creditorId, debtorId }) => [debtorId, creditorId, amountMinor])
				.sort();
		expect(sorted(found.obligations)).toEqual(
			[
				[alvaro, camila, 10_000],
				[camila, trinidad, 8_000],
				[trinidad, alvaro, 3_000],
				[trinidad, camila, 700],
			].sort(),
		);
		expect(found.excluded).toEqual([]);
		expect(found.people.map(({ name }) => name).sort()).toEqual(["Alvaro", "Camila", "Trinidad"]);
		const payment = found.suggestions.find(({ kind }) => kind === "payment")!;
		expect(payment).toMatchObject({
			involvesCaller: true,
			payerId: alvaro,
			recipientId: trinidad,
			unusedTransferNotice: null,
		});
		expect(payment.routes[0]).toMatchObject({
			agreementStatus: null,
			explanation: "Debes a Camila. Camila le debe a Trinidad.",
			obligations: [
				{ creditorId: camila, debtorId: alvaro, expenseName: "Arriendo" },
				{ creditorId: trinidad, debtorId: camila, expenseName: "Luz" },
			],
			people: [alvaro, camila, trinidad],
			requiresAgreementFrom: [alvaro, camila, trinidad],
		});
		expect(
			found.suggestions.some(({ kind, paymentMinor }) => kind === "offset" && !paymentMinor),
		).toBe(true);
		// What the suggestions would take, plus what is left, is exactly what people owe today.
		const total = new Map<string, number>();
		for (const { amountMinor, creditorId, debtorId } of [
			...found.directAfterSuggestions,
			...found.excluded,
			...found.suggestions.flatMap(({ routes }) => routes.flatMap((r) => r.obligations)),
		]) {
			const pair = `${debtorId}>${creditorId}`;
			total.set(pair, (total.get(pair) ?? 0) + amountMinor);
		}
		expect(Object.fromEntries(total)).toEqual(
			Object.fromEntries(
				found.obligations.map((debt) => [`${debt.debtorId}>${debt.creditorId}`, debt.amountMinor]),
			),
		);
		// Other people's unused transfer is theirs. Trinidad sees it, Álvaro does not.
		expect(found.callerUnapplied).toEqual([]);
		expect((await plan(await connect(TRINIDAD))).callerUnapplied).toEqual([
			{ amountMinor: 700, creditorId: camila, debtorId: trinidad },
		]);
		expect(await stored()).toEqual(before);

		// A proposal changes no debt.
		await propose("redirect");
		expect((await plan(client)).obligations).toEqual(found.obligations);
	});

	it("shows an exact redirect to every signer but keeps agreement details out of the report", async () => {
		await triangle();
		const bystander = member("vecina");
		await insertTestUser(db, { id: bystander.userId, ...bystander });
		const viewers = await Promise.all(
			[ALVARO, CAMILA, TRINIDAD, bystander].map(async (actor) => ({
				actor,
				client: await connect(actor, ["settlements:read"]),
			})),
		);
		const { id, termsToken } = await propose("redirect");
		expect((await decideAgreement(bystander, id, "agree", db)).unwrap().kind).toBe("not_found");

		async function checkReports(status: "awaiting_agreement" | "awaiting_payment" | null) {
			const review = await getRedirectReview(ALVARO, id, db);
			if (status === "awaiting_payment") expect(review).not.toBeNull();
			for (const { actor, client } of viewers) {
				const signer = actor !== bystander;
				const result = await call(client, "get_settlement_plan");
				const raw = JSON.stringify(result);
				expect(raw).not.toMatch(/token|s1\.|version|object|requestHash|idempotencyKey/i);
				expect(raw).not.toContain(id);
				expect(raw).not.toContain(termsToken);
				if (review) expect(raw).not.toContain(review.token);
				const { suggestions } = z
					.object({ plan: SettlementPlanSchema })
					.parse(result.structuredContent).plan;
				expect(
					suggestions.find((s) => s.kind === "payment"),
					actor.userId,
				).toMatchObject({
					involvesCaller: signer,
					routes: [{ agreementStatus: signer ? status : null, overlapsOpenAgreement: false }],
				});
				// The offset shares expenses with the redirect, but has different terms.
				expect(suggestions.find((s) => s.kind === "offset")).toMatchObject({
					routes: [{ agreementStatus: null, overlapsOpenAgreement: signer && status !== null }],
				});
			}
		}

		await checkReports("awaiting_agreement");
		for (const actor of [CAMILA, TRINIDAD])
			expect((await decideAgreement(actor, id, "agree", db)).unwrap().kind).toBe("saved");
		await checkReports("awaiting_payment");
		// The old agreement still needs review, but no longer matches the current debts.
		await pay(CAMILA, TRINIDAD, 500);
		expect((await getRedirectReview(ALVARO, id, db))?.blocker).toBe("expense_changed");
		await checkReports(null);
	});

	it("preserves debts involving a former member and pauses suggestions just like the web", async () => {
		await triangle();
		const former = member("former");
		await insertTestUser(db, { displayName: "Pedro", id: former.userId, ...former });
		await owe(former, ALVARO, 400);
		(await endHouseholdMembership(HOME, former.userId, db)).unwrap();
		const found = await plan(await connect(ALVARO));
		const formerDebt = {
			amountMinor: 400,
			creditorId: ALVARO.participantId,
			debtorId: former.participantId,
		};
		expect(found.excluded).toEqual([formerDebt]);
		expect(found.obligations).toContainEqual(formerDebt);
		expect(found.people.map((p) => p.name)).toContain("Pedro (ya no está en la casa)");
		expect(found.suggestions).toEqual([]);
		expect(found.directAfterSuggestions).toEqual(
			found.obligations.filter((d) => d.debtorId !== former.participantId),
		);
	});

	it("warns the payer about money already sent, and refuses to mix currencies", async () => {
		// Álvaro paid Trinidad 5.000 for an expense that was reopened and then deleted.
		const expenseId = await owe(ALVARO, TRINIDAD, 5_000);
		await release(ALVARO, await pay(ALVARO, TRINIDAD, 5_000));
		(await softDeleteExpense(HOME, expenseId, TRINIDAD.userId, db)).unwrap();
		await triangle();
		const client = await connect(ALVARO);
		const found = await plan(client);
		expect(found.suggestions.find(({ kind }) => kind === "payment")).toMatchObject({
			paymentMinor: 5_000,
			unusedTransferNotice: expect.stringContaining("Ya le transferiste a Trinidad $5.000"),
		});
		// Camila takes part in the suggestion but not in that transfer.
		expect((await plan(await connect(CAMILA))).suggestions).toContainEqual(
			expect.objectContaining({
				involvesCaller: true,
				kind: "payment",
				unusedTransferNotice: null,
			}),
		);

		const foreign = await owe(CAMILA, ALVARO, 1);
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(foreign).run();
		expect(await error(client, "get_settlement_plan")).toMatchObject({
			code: "UNSUPPORTED_CURRENCY",
		});
		expect(await error(client, "get_monthly_statement", { month: "2025-12" })).toMatchObject({
			code: "UNSUPPORTED_CURRENCY",
		});
	});

	it("keeps agreements and reapplied money apart in the caller's statement", async () => {
		await triangle();
		vi.useFakeTimers({ now: new Date("2025-12-05T15:00Z"), toFake: ["Date"] });
		const offset = await propose("offset");
		for (const actor of [CAMILA, TRINIDAD])
			expect((await decideAgreement(actor, offset.id, "agree", db)).unwrap().kind).toBe("saved");
		vi.setSystemTime(new Date("2025-12-11T15:00Z"));
		const redirect = await propose("redirect");
		for (const actor of [CAMILA, TRINIDAD])
			expect((await decideAgreement(actor, redirect.id, "agree", db)).unwrap().kind).toBe("saved");
		vi.useRealTimers();
		const previewOnly = await connect(ALVARO, ["reimbursements:preview"]);
		const pending = await call(previewOnly, "preview_reimbursement", {
			amountMinor: 1_200,
			paidToParticipantId: CAMILA.participantId,
		});
		expect(pending.structuredContent).toMatchObject({
			preview: { hasPendingAgreementPayment: true },
		});
		expect(JSON.stringify(pending)).not.toContain(redirect.id);
		const confirmed = await getRedirectReview(ALVARO, redirect.id, db);
		vi.useFakeTimers({ now: new Date("2025-12-13T15:00Z"), toFake: ["Date"] });
		expect(
			(
				await resolveRedirect(
					ALVARO,
					redirect.id,
					{ resolution: "applied", paidOn: "2025-12-13", token: confirmed!.token },
					db,
				)
			).unwrap().kind,
		).toBe("saved");
		vi.useRealTimers();
		const reimbursementId = (await findAgreement(ALVARO, redirect.id, db)).unwrap()!.agreement
			.paymentId!;
		expect(reimbursementId).toBeTruthy();
		// An ordinary payment in December that was released and applied again in January.
		const transferId = await pay(ALVARO, CAMILA, 1_200, "2025-12-20");
		await release(ALVARO, transferId, new Date("2026-01-03T15:00Z"));
		const again = (await previewTransferApplication(ALVARO, { transferId }, db)).unwrap();
		if (again.kind !== "preview") throw new Error(again.kind);
		(
			await applyTransfer(
				ALVARO,
				{ confirmationToken: again.confirmationToken!, transferId },
				db,
				new Date("2026-01-04T15:00Z"),
			)
		).unwrap();

		const client = await connect(ALVARO);
		const before = await stored();
		const december = await statement(client, "2025-12");
		const january = await statement(client, "2026-01");
		expect(december).toMatchObject({
			due: {
				closing: { amountMinor: 0 },
				opening: { amountMinor: 3_000 },
				offsetMinor: 3_000,
				redirectedMinor: 0,
			},
			owed: {
				appliedMinor: 0,
				closing: { amountMinor: 2_000, maximumMinor: 2_000, minimumMinor: 2_000 },
				opening: { amountMinor: 10_000 },
				offsetMinor: 3_000,
				redirectedMinor: 5_000,
			},
			participantId: ALVARO.participantId,
			sent: { datedMinor: 6_200, unappliedMinor: 0 },
		});
		expect(december.agreements).toHaveLength(2);
		expect(december.agreements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					settlementId: redirect.id,
					redirectRole: "payer",
					reversedAt: null,
					lines: [expect.objectContaining({ expenseName: "Arriendo", amountMinor: 5_000 })],
				}),
				expect.objectContaining({
					settlementId: offset.id,
					redirectRole: null,
					lines: [expect.any(Object), expect.any(Object)],
				}),
			]),
		);
		// The payment of the agreement is cash, once, and pays no expense of its recipient.
		expect(december.transfers.filter(({ id }) => id === reimbursementId)).toMatchObject([
			{
				allocations: [],
				appliedMinor: 5_000,
				redirectedMinor: 5_000,
				settlementId: redirect.id,
				shownBecause: ["paid_in_month"],
			},
		]);
		expect(january).toMatchObject({
			owed: {
				appliedMinor: 1_200,
				closing: { amountMinor: 800 },
				opening: december.owed.closing,
				offsetMinor: 0,
				redirectedMinor: 0,
			},
			sent: { datedMinor: 0 },
			transfers: [
				{
					allocations: [{ releaseReason: "released" }, { releasedAt: null }],
					id: transferId,
					shownBecause: ["changed_in_month"],
				},
			],
		});
		const line = january.counterparties[0].lines[0];
		expect(line).toMatchObject({
			direction: "owed_by_caller",
			payments: [
				{ amountMinor: 1_200, effectiveOn: "2026-01-04", paidOn: "2025-12-20", transferId },
			],
			remainingMinor: 800,
			agreements: expect.arrayContaining([
				expect.objectContaining({ amountMinor: 5_000, counted: "before_month" }),
				expect.objectContaining({ amountMinor: 3_000, counted: "before_month" }),
			]),
		});
		// The figures are the web statement's own.
		const source = (await getMonthlyStatement(ALVARO, "2026-01", db)).unwrap()!;
		expect(january.sent).toEqual(source.sent);
		expect(january.consumptionMinor).toBe(source.consumptionMinor);
		expect(await stored()).toEqual(before);

		// The person in the middle never sees the transfer between the other two.
		const middle = await connect(CAMILA);
		const theirs = await statement(middle, "2025-12");
		expect(theirs.participantId).toBe(CAMILA.participantId);
		expect(theirs.transfers.map(({ id }) => id)).toEqual([transferId]);
		expect(JSON.stringify(theirs)).not.toContain(reimbursementId!);
	});

	it("lists undated payments in the Santiago recording month and preserves earlier uncertainty", async () => {
		await owe(ALVARO, CAMILA, 800);
		const client = await connect(ALVARO, ["statements:read"]);
		const undatedId = await pay(ALVARO, CAMILA, 300);
		// Already March in UTC, still February in Santiago.
		await db
			.prepare(
				"UPDATE reimbursements SET evidence='reconstructed_unverified', created_at='2026-03-01T01:00:00.000Z' WHERE id=?",
			)
			.bind(undatedId)
			.run();
		const uncertain = await statement(client, "2026-01");
		expect(uncertain.owed.closing).toEqual({
			amountMinor: null,
			maximumMinor: 800,
			minimumMinor: 500,
		});
		expect(uncertain.sent.undatedMinor).toBe(0);
		expect(uncertain.transfers).toEqual([]);
		const february = await statement(client, "2026-02");
		expect(february.owed.closing.amountMinor).toBe(500);
		expect(february.transfers).toMatchObject([
			{ id: undatedId, paidOn: null, shownBecause: ["undated"] },
		]);
		expect(february.sent).toMatchObject({
			datedMinor: 0,
			undatedAmountIncomplete: true,
			undatedMinor: 300,
		});
	});

	it("shows money held by a deleted expense and where it goes when the expense returns", async () => {
		const expenseId = await owe(ALVARO, CAMILA, 5_000);
		const transferId = await pay(ALVARO, CAMILA, 2_000, "2025-12-02");
		// Numbering follows the household even when only one purchase belongs to the caller.
		const other = await owe(TRINIDAD, CAMILA, 5_000);
		const client = await connect(ALVARO);
		// Before 0031 a deleted expense could still hold a paid allocation.
		const removed = "2026-01-05T15:00:00.000Z";
		await expenseActorBatch(db, HOME, CAMILA.userId, removed, [
			db.prepare("UPDATE expenses SET deleted_at=? WHERE id=?").bind(removed, expenseId),
		]);
		expect(await statement(client, "2025-12")).toMatchObject({
			owed: { closing: { amountMinor: 0 } },
			sent: { datedMinor: 2_000, heldMinor: 2_000, unappliedMinor: 0 },
			// One transfer with two reasons to be listed is still one transfer.
			transfers: [
				{
					allocations: [
						{ deletedAt: "2026-01-05T15:00:00.000Z", releasedAt: null, purchaseNumber: 1 },
					],
					id: transferId,
					shownBecause: ["paid_in_month", "held_or_unapplied"],
				},
			],
		});
		expect((await statement(client, "2026-01")).changes).toMatchObject([
			{ action: "deleted", expenseId, revertedMinor: 0 },
		]);
		(await restoreExpense(HOME, expenseId, CAMILA.userId, false, db)).unwrap();
		const restored = await statement(client, "2025-11");
		expect(restored.purchases).toMatchObject([{ expenseId, purchaseNumber: 1 }]);
		expect(restored.counterparties[0].lines).toMatchObject([{ expenseId, purchaseNumber: 1 }]);
		expect(JSON.stringify(restored)).not.toContain(other);
		expect(await statement(client, "2025-12")).toMatchObject({
			owed: { appliedMinor: 2_000, closing: { amountMinor: 3_000 } },
			sent: { heldMinor: 0 },
		});
	});

	it.each(Object.entries(REPORTS))("requires separate consent for %s", async (name, scope) => {
		await owe(ALVARO, CAMILA, 4_000);
		const target = { amountMinor: 1_000, paidToParticipantId: CAMILA.participantId };
		const args: Record<string, Record<string, unknown>> = { preview_reimbursement: target };
		const earlier = await connect(ALVARO, EARLIER);
		const result = await call(earlier, name, args[name]);
		expect(result, name).toMatchObject({
			isError: true,
			structuredContent: { code: "INSUFFICIENT_SCOPE" },
		});
		expect(result._meta?.["mcp/www_authenticate"]).toEqual([
			expect.stringContaining(`scope="${[...EARLIER, scope].sort().join(" ")}"`),
		]);
		const only = await connect(ALVARO, [scope]);
		expect((await call(only, name, args[name])).isError, name).not.toBe(true);
		for (const other of Object.keys(REPORTS).filter((tool) => tool !== name))
			expect(await error(only, other, args[other])).toMatchObject({ code: "INSUFFICIENT_SCOPE" });
	});

	it("does not grant existing reads or writes through any combination of reports", async () => {
		const expenseId = await owe(ALVARO, CAMILA, 4_000);
		const target = { amountMinor: 1_000, paidToParticipantId: CAMILA.participantId };
		const reader = await connect(ALVARO);
		const before = await stored();
		for (const [name, input] of [
			["list_expenses", {}],
			["get_my_balance", {}],
			["preview_pay_all_my_debt", { paidToParticipantId: CAMILA.participantId }],
			["record_reimbursement", { ...target, idempotencyKey: "denied" }],
			["set_my_payment_status", { expenseId, status: "paid" }],
			["delete_expense", { expenseId }],
			["list_household_bills", {}],
			["list_expense_drafts", {}],
		] as const)
			expect(await error(reader, name, input), name).toMatchObject({ code: "INSUFFICIENT_SCOPE" });
		expect(await stored()).toEqual(before);
	});

	it("stays in the consented house and links to it from a browser in another one", async () => {
		await owe(ALVARO, CAMILA, 4_000);
		await owe(CABIN_ALVARO, CABIN_OTHER, 900, "2025-12-01", "Leña");
		const client = await connect(CABIN_ALVARO);
		const month = "2025-12";
		const results = [
			await read(
				client,
				"preview_reimbursement",
				{ amountMinor: 100, paidToParticipantId: CABIN_OTHER.participantId },
				{ preview: ReimbursementPreviewSchema },
			),
			await read(client, "get_settlement_plan", {}, { plan: SettlementPlanSchema }),
			await read(client, "get_monthly_statement", { month }, { statement: MonthlyStatementSchema }),
		];
		// Nothing from the other house, in any report.
		expect(JSON.stringify(results)).not.toMatch(/Camila|Supermercado|participant_/);
		expect(results[1]).toMatchObject({
			plan: { obligations: [{ amountMinor: 900, debtorId: CABIN_ALVARO.participantId }] },
		});

		(auth as Mock).mockResolvedValue({ user: { id: ALVARO.userId } });
		for (const [{ household, reviewUrl }, path] of results.map(
			(result, index) =>
				[
					result,
					[
						`/transfers/new?to=${CABIN_OTHER.participantId}`,
						"/settlements",
						`/statements?month=${month}`,
					][index],
				] as const,
		)) {
			expect(household).toEqual({ id: CABIN, name: "Cabaña" });
			const opened = await openHousehold(
				new Request(reviewUrl, { headers: { cookie: `household=${HOME}` } }),
			);
			expect(opened.headers.get("location")).toBe(origin + path);
			expect(opened.headers.get("set-cookie")).toContain(CABIN);
		}

		for (const name of ["get_settlement_plan", "get_monthly_statement"])
			for (const extra of [{ householdId: HOME }, { participantId: CAMILA.participantId }])
				expect((await call(client, name, extra)).isError).toBe(true);
		expect((await call(client, "get_monthly_statement", { month: "2025-13" })).isError).toBe(true);
		expect((await call(client, "get_monthly_statement")).isError).not.toBe(true);

		await db
			.prepare("UPDATE households SET archived_at = '2026-01-01' WHERE id = ?")
			.bind(CABIN)
			.run();
		await expect(call(client, "get_monthly_statement", { month })).rejects.toThrow();
	});
});
