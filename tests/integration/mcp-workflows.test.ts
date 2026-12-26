import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { PNG_BASE64 } from "../fixtures/files";
import {
	BulkPaymentPreviewSchema,
	ExpenseSchema,
	ReportSchema,
	DebtSchema,
} from "@/lib/mcp/schemas";
import { ProductHistory } from "@/lib/types/product-history";
import {
	ExpenseComparisonSchema,
	ExpenseTrendsSchema,
	MySpendingSchema,
} from "@/lib/types/spending-insights";
import {
	createOAuthClient,
	createGrantAndAuthorizationCode,
	insertAccessAndRefreshTokens,
} from "@/lib/db/oauth";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { createHouseholdInformation } from "@/lib/db/household-information";
import { changeMonthlyBudget } from "@/lib/db/monthly-budgets";
import type { OAuthScope } from "@/lib/types/oauth";
import { POST, GET, DELETE } from "@/app/mcp/route";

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
const proofInline = { base64: PNG_BASE64, filename: "proof.png", mimeType: "image/png" };
const expenseInput = () => ({
	amountMinor: 3000,
	expenseDate: "2026-09-30",
	idempotencyKey: crypto.randomUUID(),
	kindId: "kind-other",
	name: "SDK expense",
	paidByParticipantId: "participant_camila",
	participantIds: ["participant_alvaro", "participant_camila"],
	sendEmailNotifications: false,
});

describe("Authenticated MCP SDK workflows", () => {
	let bindings: TestBindings;
	const clients: Client[] = [];
	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		await insertTestUser(bindings.database, {
			displayName: "SDK User",
			id: "sdk-user",
			participantId: "participant_alvaro",
			username: "sdk-user",
		});
	});
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.close()));
		await bindings.dispose();
	});
	async function connect(
		scopes: OAuthScope[] = ["expenses:read", "expenses:write", "reimbursements:write"],
		userId = "sdk-user",
		householdId = TEST_HOUSEHOLD_ID,
	) {
		const registered = await createOAuthClient({
			name: "SDK",
			scopes,
			clientSecretHash: null,
			grantTypes: ["authorization_code"],
			redirectUris: ["https://client.example/callback"],
			responseTypes: ["code"],
			tokenEndpointAuthMethod: "none",
		});
		if (registered.err) throw registered.val;
		const grant = await createGrantAndAuthorizationCode({
			clientId: registered.val.id,
			userId,
			codeChallenge: "a".repeat(43),
			codeHash: await sha256Base64Url(crypto.randomUUID()),
			householdId,
			redirectUri: registered.val.redirectUris[0],
			resource: origin,
			scopes,
		});
		if (grant.err) throw grant.val;
		if (!grant.val) throw new Error("Expected an OAuth grant for an active member.");
		const token = createOAuthCredential();
		const issued = await insertAccessAndRefreshTokens({
			accessTokenHash: await sha256Base64Url(token),
			clientId: registered.val.id,
			grantId: grant.val.grantId,
			userId,
			scopes,
			resource: origin,
		});
		if (issued.err) throw issued.val;
		const client = new Client({ name: "regression-sdk", version: "1" });
		clients.push(client);
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
				requestInit: { headers: { authorization: `Bearer ${token}` } },
				fetch: async (input, init) => {
					const request = new Request(input, init);
					request.headers.set("host", "expenses.example");
					return request.method === "POST"
						? POST(request)
						: request.method === "GET"
							? GET()
							: DELETE();
				},
			}),
		);
		await client.listTools(); // Enables SDK output-schema validation on subsequent calls.
		return client;
	}
	async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
		const result = await client.callTool({ name, arguments: args });
		expect(result.isError, JSON.stringify(result)).not.toBe(true);
		return result;
	}
	async function reviewedShare(client: Client, expenseId: string) {
		const detail = await call(client, "get_expense", { expenseId });
		const { expense } = z.object({ expense: ExpenseSchema }).parse(detail.structuredContent);
		return expense.shares.find(({ participant }) => participant.id === "participant_alvaro")!;
	}
	async function reopenWithProof(client: Client, expenseId: string) {
		const share = await reviewedShare(client, expenseId);
		await call(client, "set_my_payment_status", {
			expenseId,
			status: "pending",
			shareId: share.id,
			expectedRemainingMinor: share.remainingMinor,
			paymentReview: share.paymentReview,
		});
	}
	async function previewPayAll(client: Client) {
		const reviewed = await call(client, "preview_pay_all_my_debt", {
			paidToParticipantId: "participant_camila",
		});
		expect(reviewed.structuredContent).toMatchObject({
			household: { id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
		});
		return z.object({ preview: BulkPaymentPreviewSchema }).parse(reviewed.structuredContent)
			.preview;
	}
	it("requires explicit budget access and reads only the active participant in the granted home", async () => {
		const db = bindings.database;
		const actor = { userId: "sdk-user", participantId: "other-person", householdId: "second" };
		await insertTestHousehold(db, actor.householdId, "Otra", "other-");
		await prepareTestMembership(db, actor).run();
		const args = { month: "2026-12", scope: "personal" as const };
		expect(
			(
				await changeMonthlyBudget(
					actor,
					{ ...args, revision: null, amountMinor: 4567, kindId: "other-kind-water" },
					db,
				)
			).unwrap(),
		).toBe(true);
		const name = "get_monthly_budget";
		const previouslyApproved: OAuthScope[] = [
			"expenses:read",
			"expenses:write",
			"reimbursements:write",
			"drafts:read",
			"drafts:write",
			"bills:read",
			"bills:observe",
		];
		const unrelated = await connect(previouslyApproved);
		const denied = await unrelated.callTool({ name, arguments: args });
		expect(denied.isError).toBe(true);
		expect(denied._meta?.["mcp/www_authenticate"]).toEqual([
			expect.stringContaining(
				`scope="${[...previouslyApproved, "budgets:read"].sort().join(" ")}"`,
			),
		]);
		const first = await connect(["budgets:read"]);
		const second = await connect(["budgets:read"], actor.userId, actor.householdId);
		expect(JSON.stringify((await call(first, name, args)).structuredContent)).not.toContain(
			"other-kind-water",
		);
		const result = await call(second, name, args);
		expect(result.structuredContent).toMatchObject({
			household: { id: actor.householdId, name: "Otra" },
			report: {
				categories: expect.arrayContaining([
					expect.objectContaining({ kindId: "other-kind-water", limitMinor: 4567 }),
				]),
			},
		});
		expect(JSON.stringify(result.structuredContent)).not.toContain("revision");
		expect(
			JSON.stringify((await call(second, name, { ...args, scope: "household" })).structuredContent),
		).not.toContain("4567");
		for (const other of ["list_expenses", "list_household_bills"])
			expect((await second.callTool({ name: other, arguments: {} })).isError, other).toBe(true);
		await db.prepare("UPDATE participants SET active=0 WHERE id=?").bind(actor.participantId).run();
		await expect(second.callTool({ name, arguments: args })).rejects.toThrow();
		await call(first, name, args);
	});
	it("rejects a paid $0 share in household order and accepts a correction with the same key", async () => {
		const client = await connect();
		const input = {
			...expenseInput(),
			amountMinor: 1,
			paidByParticipantId: "participant_alvaro",
			participantIds: ["participant_camila", "participant_alvaro"],
			initialPaidParticipantIds: ["participant_camila"],
		};
		const rejected = await client.callTool({ name: "create_expense", arguments: input });
		expect(rejected.structuredContent).toMatchObject({
			code: "VALIDATION_ERROR",
			issues: [{ path: "initialPaidParticipantIds", message: expect.stringContaining("Camila") }],
		});
		const corrected = await call(client, "create_expense", { ...input, amountMinor: 2 });
		expect(corrected.structuredContent).toMatchObject({ replayed: false });
	});

	it("accepts only scoped, idempotent bill notices without exposing household data", async () => {
		const client = await connect(["bills:observe"]);
		const name = "record_bill_observation";
		const tool = (await client.listTools()).tools.find((t) => t.name === name)!;
		expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["bills:observe"] }]);
		expect(tool.annotations).toMatchObject({
			readOnlyHint: false,
			idempotentHint: true,
			destructiveHint: false,
		});
		const input = { idempotencyKey: "water/001", providerName: "Agua", amountMinor: 9000 };
		const denied = await (await connect()).callTool({ name, arguments: input });
		expect(denied).toMatchObject({
			isError: true,
			structuredContent: { code: "INSUFFICIENT_SCOPE" },
		});
		expect(denied._meta?.["mcp/www_authenticate"]).toEqual([
			expect.stringContaining(
				'scope="bills:observe expenses:read expenses:write reimbursements:write"',
			),
		]);
		for (const request of [
			{ name: "list_expenses", arguments: {} },
			{ name: "create_expense", arguments: expenseInput() },
			{ name: "set_my_payment_status", arguments: { expenseId: "a", status: "paid" } },
			{ name: "list_household_bills", arguments: {} },
		])
			expect(await client.callTool(request)).toMatchObject({
				isError: true,
				structuredContent: { code: "INSUFFICIENT_SCOPE" },
			});
		expect(
			await client.callTool({
				name,
				arguments: { ...input, householdId: "other", download_url: "https://example.com" },
			}),
		).toMatchObject({ isError: true });
		const attempts = await Promise.all([call(client, name, input), call(client, name, input)]);
		const first = z
			.strictObject({
				observationId: z.uuid(),
				version: z.literal(1),
				replayed: z.boolean(),
				reviewUrl: z.literal(
					`${origin}/households/open?household=${TEST_HOUSEHOLD_ID}&next=%2Fhousehold%2Fbills%23avisos`,
				),
			})
			.parse(attempts[0].structuredContent);
		expect(attempts[1].structuredContent).toEqual({ ...first, replayed: !first.replayed });
		const correction = { ...input, amountMinor: 0 };
		expect(await client.callTool({ name, arguments: correction })).toMatchObject({
			isError: true,
			structuredContent: { code: "OBSERVATION_CONFLICT" },
		});
		// Two corrections racing for the same version: one is kept and the other must be reported.
		const corrections = await Promise.all(
			[0, 8500].map((amountMinor) =>
				client.callTool({ name, arguments: { ...correction, amountMinor, version: 2 } }),
			),
		);
		expect(corrections.filter((result) => !result.isError)).toMatchObject([
			{ structuredContent: { version: 2, replayed: false } },
		]);
		expect(corrections.find((result) => result.isError)?.structuredContent).toMatchObject({
			code: "OBSERVATION_CONFLICT",
		});
		const db = bindings.database;
		expect(
			await db.prepare("SELECT count(*) FROM pending_bill_observations").first("count(*)"),
		).toBe(1);
		expect(await db.prepare("SELECT count(*) FROM household_bills").first("count(*)")).toBe(0);
		expect(await db.prepare("SELECT count(*) FROM expenses").first("count(*)")).toBe(0);
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
	});

	it("lists only bill references from the consented household, with its own permission", async () => {
		const db = bindings.database;
		const name = "list_household_bills";
		const month = "2026-12";
		await insertTestHousehold(db, "cabin", "Cabaña", "cabin-");
		await prepareTestMembership(db, {
			householdId: "cabin",
			participantId: "cabin-p",
			userId: "sdk-user",
			role: "admin",
		}).run();
		const provider = (
			await createHouseholdInformation(
				"cabin",
				{
					title: "Agua cabaña",
					providerName: "Aguas del Sur",
					customerReference: "CLIENTE-PRIVADO",
					paymentUrl: "https://example.com/pago-privado",
					notes: undefined,
					iconKey: "water",
					fields: [],
				},
				"sdk-user",
				db,
			)
		).unwrap()!;
		const rule = {
			id: "agua",
			startMonth: month,
			intervalMonths: 1,
			dueDay: 31,
			merchantName: "Comercio privado",
			enabled: true,
		};
		const cabinRule = {
			...rule,
			label: "Agua",
			providerId: provider.id,
			expectedAmountMinor: 8000,
			participantIds: ["cabin-p"],
			updatedAt: null,
		};
		for (const [householdId, input] of [
			["cabin", cabinRule],
			["cabin", { ...cabinRule, id: "luz", label: "Luz", dueDay: undefined }],
			["cabin", { ...cabinRule, id: "gas", label: "Gas", enabled: false }],
			[TEST_HOUSEHOLD_ID, { ...rule, label: "Cuenta de otra casa" }],
		] as const)
			expect((await configureExpectation(householdId, input, "sdk-user", db)).unwrap()).toBe(
				input.id,
			);

		const client = await connect(["bills:read"], "sdk-user", "cabin");
		const tool = (await client.listTools()).tools.find((t) => t.name === name)!;
		expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["bills:read"] }]);
		expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
		// Neither earlier finance grants nor the permission to send notices include this one.
		for (const scopes of [
			["expenses:read", "expenses:write", "reimbursements:write"],
			["bills:observe"],
		] as OAuthScope[][]) {
			const earlier = await connect(scopes, "sdk-user", "cabin");
			const denied = await earlier.callTool({ name, arguments: { month } });
			expect(denied).toMatchObject({
				isError: true,
				structuredContent: { code: "INSUFFICIENT_SCOPE" },
			});
			expect(denied._meta?.["mcp/www_authenticate"]).toEqual([
				// New consent replaces the old grant. Keep exactly its scopes plus the missing read.
				expect.stringContaining(`scope="${[...scopes, "bills:read"].sort().join(" ")}"`),
			]);
		}
		for (const request of [
			{
				name: "record_bill_observation",
				arguments: { idempotencyKey: "a", providerName: "Agua", amountMinor: 1 },
			},
			{ name: "list_expected_expenses", arguments: { month } },
			{ name: "get_expense_reference_data", arguments: {} },
			{ name: "configure_expense_expectation", arguments: { ...rule, label: "Agua" } },
			{ name: "delete_expense", arguments: { expenseId: "a" } },
			{
				name: "record_reimbursement",
				arguments: {
					paidToParticipantId: "participant_camila",
					amountMinor: 1,
					idempotencyKey: "a",
				},
			},
		])
			expect(await client.callTool(request)).toMatchObject({
				isError: true,
				structuredContent: { code: "INSUFFICIENT_SCOPE" },
			});
		expect(
			await client.callTool({ name, arguments: { month, householdId: TEST_HOUSEHOLD_ID } }),
		).toMatchObject({ isError: true });

		const bill = (await listHouseholdBills("cabin", month, db)).unwrap().bills[0];
		const cabin = { householdId: "cabin", userId: "sdk-user", participantId: "cabin-p" };
		expect(
			(
				await changeHouseholdBill(
					cabin,
					{ ...bill, action: "invoice", actualAmountMinor: 0, dueDate: "2027-01-04" },
					db,
				)
			).unwrap(),
		).toBe(true);
		const listed = await call(client, name, { month });
		expect(listed.structuredContent).toEqual({
			household: { id: "cabin", name: "Cabaña" },
			month,
			bills: [
				{
					ruleId: "agua",
					label: "Agua",
					providerName: "Aguas del Sur",
					dueDate: "2027-01-04",
					expectedAmountMinor: 8000,
					actualAmountMinor: 0,
					status: "received",
				},
				{
					ruleId: "luz",
					label: "Luz",
					providerName: "Aguas del Sur",
					dueDate: null,
					expectedAmountMinor: 8000,
					actualAmountMinor: null,
					status: "expected",
				},
			],
			page: 1,
			pageSize: 25,
			total: 2,
			reviewUrl: `${origin}/households/open?household=cabin&next=%2Fhousehold%2Fbills%3Fmonth%3D2026-12`,
		});
		expect(
			(await call(client, name, { month, page: 2, pageSize: 1 })).structuredContent,
		).toMatchObject({ bills: [{ ruleId: "luz" }], page: 2, total: 2 });
		// Reading never saves a month that nobody has touched.
		expect(await db.prepare("SELECT count(*) FROM household_bills").first("count(*)")).toBe(1);

		await db.prepare("UPDATE households SET archived_at='2026-12-12' WHERE id='cabin'").run();
		await expect(client.callTool({ name, arguments: { month } })).rejects.toThrow();
	});

	it("previews, persists and corrects discounted itemized receipts", async () => {
		const client = await connect();
		const input = {
			...expenseInput(),
			amountMinor: 198,
			participantIds: ["participant_alvaro", "participant_camila"],
			itemization: {
				discountMinor: 3,
				items: [
					{ label: "Pan", netAmountMinor: 101 },
					{
						id: "leche",
						label: "Leche",
						netAmountMinor: 100,
						participantIds: ["participant_trinidad"],
					},
				],
			},
		};
		const preview = await call(client, "preview_expense_split", input);
		expect(preview.structuredContent).toMatchObject({
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 50 },
				{ participantId: "participant_camila", shareAmountMinor: 49 },
				{ participantId: "participant_trinidad", shareAmountMinor: 99 },
			],
		});
		const create = await call(client, "create_expense", input);
		const { expense } = z.object({ expense: ExpenseSchema }).parse(create.structuredContent);
		const items = expense.itemization!.items;
		expect(items.map((i) => i.discountMinor)).toEqual([2, 1]);
		expect(expense.shares.map((s) => s.shareAmountMinor)).toEqual([50, 49, 99]);
		const replay = await call(client, "create_expense", input);
		expect(replay.structuredContent).toMatchObject({
			replayed: true,
			expense: { id: expense.id, itemization: expense.itemization },
		});
		await call(client, "update_expense", {
			...input,
			expenseId: expense.id,
			itemization: { discountMinor: 3, items: [{ ...items[0], label: "Pan integral" }, items[1]] },
		});
		const detail = await call(client, "get_expense", { expenseId: expense.id });
		expect(detail.structuredContent).toMatchObject({
			expense: {
				itemization: { items: [{ id: items[0].id, label: "Pan integral" }, { id: "leche" }] },
			},
		});
		// A change that leaves the lines alone must not log item edits.
		await call(client, "update_expense", { expenseId: expense.id, name: "Compra panadería" });
		const history = await call(client, "get_expense_history", { expenseId: expense.id });
		const itemEvents = z
			.object({ events: z.array(z.object({ action: z.string() })) })
			.parse(history.structuredContent)
			.events.filter((event) => event.action === "item_updated");
		expect(itemEvents).toHaveLength(1);
		expect(history.structuredContent).toMatchObject({
			events: expect.arrayContaining([
				expect.objectContaining({
					action: "item_updated",
					actorUserId: "sdk-user",
					before: expect.objectContaining({ id: items[0].id, label: "Pan" }),
					after: expect.objectContaining({ id: items[0].id, label: "Pan integral" }),
				}),
			]),
		});
		const invalid = await client.callTool({
			name: "create_expense",
			arguments: { ...input, amountMinor: 200 },
		});
		expect(invalid.structuredContent).toMatchObject({ code: "VALIDATION_ERROR" });
	});

	it("stores the printed price and charges, and records edits that leave the amounts alone", async () => {
		const client = await connect();
		const created = await call(client, "create_expense", {
			...expenseInput(),
			amountMinor: 1_800,
			itemization: {
				discountMinor: 100,
				items: [
					{
						id: "cafe",
						label: "Café",
						netAmountMinor: 900,
						originalAmountMinor: 1_000,
						lineDiscountMinor: 100,
					},
					{ id: "despacho", label: "Despacho", netAmountMinor: 1_000 },
				],
			},
		});
		const { expense } = z.object({ expense: ExpenseSchema }).parse(created.structuredContent);
		expect(expense.itemization!.items[0]).toMatchObject({
			lineDiscountMinor: 100,
			originalAmountMinor: 1_000,
		});

		// A new net amount cannot silently contradict the stored price.
		const inconsistent = await client.callTool({
			name: "update_expense",
			arguments: {
				expenseId: expense.id,
				amountMinor: 1_700,
				itemEdits: [{ id: "cafe", netAmountMinor: 800 }],
			},
		});
		expect(inconsistent.structuredContent).toMatchObject({ code: "VALIDATION_ERROR" });

		// Older receipts stored the distributed discount only on their lines.
		await bindings.database
			.prepare(
				"UPDATE expenses SET itemization = json_remove(itemization, '$.discountMinor') WHERE id = ?",
			)
			.bind(expense.id)
			.run();
		const updated = await call(client, "update_expense", {
			expenseId: expense.id,
			itemEdits: [{ id: "cafe", originalAmountMinor: 1_200, lineDiscountMinor: 300 }],
		});
		const after = z.object({ expense: ExpenseSchema }).parse(updated.structuredContent).expense;
		expect(after.itemization?.discountMinor).toBe(100);
		expect(after.shares).toEqual(expense.shares);
		const history = await call(client, "get_expense_history", { expenseId: expense.id });
		const { events } = z
			.object({ events: z.array(z.looseObject({ action: z.string() })) })
			.parse(history.structuredContent);
		expect(events.filter((event) => event.action === "item_updated")).toEqual([
			expect.objectContaining({
				actorUserId: "sdk-user",
				before: expect.objectContaining({ id: "cafe", originalAmountMinor: 1_000 }),
				after: expect.objectContaining({ id: "cafe", originalAmountMinor: 1_200 }),
			}),
		]);

		// Turning a line into a charge moves the whole discount to the products.
		const charged = await call(client, "update_expense", {
			expenseId: expense.id,
			itemEdits: [{ id: "despacho", type: "charge" }],
		});
		expect(charged.structuredContent).toMatchObject({
			expense: {
				itemization: { items: [{ discountMinor: 100 }, { discountMinor: 0, type: "charge" }] },
			},
		});
		const found = await call(client, "search_expense_items", { q: "café" });
		expect(found.structuredContent).toMatchObject({
			results: [{ lineDiscountMinor: 300, netAmountMinor: 900, originalAmountMinor: 1_200 }],
		});
	});

	it("round-trips product details, edits them one by one, and records each change", async () => {
		const client = await connect();
		const product = {
			brand: "Colún",
			gtin: "7801234567894",
			name: "Leche entera",
			packageSizeMilli: 1_000,
			packageSizeUnit: "l",
			quantityMilli: 2_000,
			quantityUnit: "un",
			unitPriceMinor: 1_090,
		};
		const input = {
			...expenseInput(),
			amountMinor: 3_180,
			itemization: {
				items: [
					{ id: "leche", label: "LECHE ENT 1L", netAmountMinor: 2_180, product },
					{ id: "despacho", label: "Despacho", netAmountMinor: 1_000, type: "charge" },
				],
			},
		};
		const created = await call(client, "create_expense", input);
		const { expense } = z.object({ expense: ExpenseSchema }).parse(created.structuredContent);
		expect(expense.itemization!.items[0].product).toEqual(product);

		// Other edits never mention the details, and they stay. A null removes only its own field.
		const edit = async (itemEdits: object[]) => {
			const result = await call(client, "update_expense", { expenseId: expense.id, itemEdits });
			const updated = z.object({ expense: ExpenseSchema }).parse(result.structuredContent).expense;
			expect(updated.shares).toEqual(expense.shares);
			return updated.itemization!.items[0].product;
		};
		expect(await edit([{ id: "leche", label: "Leche" }])).toEqual(product);
		expect(await edit([{ id: "leche", product: { brand: null, quantityMilli: 1_000 } }])).toEqual({
			...product,
			brand: undefined,
			quantityMilli: 1_000,
		});

		const history = await call(client, "get_expense_history", { expenseId: expense.id });
		const { events } = z
			.object({ events: z.array(z.looseObject({ action: z.string() })) })
			.parse(history.structuredContent);
		expect(events.filter((event) => event.action === "item_updated")).toEqual([
			expect.objectContaining({
				before: expect.objectContaining({ id: "leche", product }),
				after: expect.objectContaining({
					product: expect.objectContaining({ quantityMilli: 1_000 }),
				}),
			}),
			expect.objectContaining({ after: expect.objectContaining({ label: "Leche", product }) }),
		]);
		const found = await call(client, "search_expense_items", { q: "leche" });
		expect(found.structuredContent).toMatchObject({
			results: [{ product: { gtin: product.gtin, quantityMilli: 1_000 } }],
		});

		for (const wrong of [
			{ ...product, gtin: "7801234567891" },
			{ ...product, quantityMilli: 1_500 },
			{ ...product, cantidad: 2 },
		]) {
			const refused = await client.callTool({
				name: "update_expense",
				arguments: { expenseId: expense.id, itemEdits: [{ id: "leche", product: wrong }] },
			});
			expect(refused.isError, JSON.stringify(wrong)).toBe(true);
		}
		const onCharge = await client.callTool({
			name: "update_expense",
			arguments: { expenseId: expense.id, itemEdits: [{ id: "despacho", product }] },
		});
		expect(onCharge.isError).toBe(true);
	});

	it("previews an item-only patch, rejects a stale payment/proof version, and preserves unrelated shares", async () => {
		const client = await connect();
		const input = {
			...expenseInput(),
			amountMinor: 200,
			itemization: {
				items: [
					{ id: "bread", label: "Pan", netAmountMinor: 100 },
					{
						id: "milk",
						label: "Leche",
						netAmountMinor: 100,
						participantIds: ["participant_trinidad"],
					},
				],
			},
		};
		const created = await call(client, "create_expense", input);
		const expense = z.object({ expense: ExpenseSchema }).parse(created.structuredContent).expense;
		const args = {
			expenseId: expense.id,
			itemEdits: [{ id: "bread", participantIds: ["participant_camila"] }],
		};
		const preview = await call(client, "preview_expense_update", args);
		expect(preview.structuredContent).toMatchObject({
			preview: {
				version: expense.version,
				changes: expect.arrayContaining([
					{
						participantId: "participant_alvaro",
						beforeAmountMinor: 50,
						afterAmountMinor: 0,
						deltaMinor: -50,
						remainingBeforeMinor: 50,
						remainingAfterMinor: 0,
						releasedMinor: 0,
						proofRemoved: false,
						paymentReset: false,
					},
				]),
			},
		});
		await call(client, "mark_my_payment_paid_with_proof", { expenseId: expense.id, proofInline });
		const conflict = await client.callTool({
			name: "update_expense",
			arguments: { ...args, expectedVersion: expense.version },
		});
		expect(conflict.structuredContent).toMatchObject({ code: "VERSION_CONFLICT" });
		const preview2 = await call(client, "preview_expense_update", args);
		expect(preview2.structuredContent).toMatchObject({
			preview: {
				requiresPaidReset: true,
				changes: expect.arrayContaining([
					expect.objectContaining({
						participantId: "participant_alvaro",
						proofRemoved: true,
						paymentReset: true,
					}),
				]),
			},
		});
		const checked = z
			.object({ preview: z.object({ version: z.number() }) })
			.parse(preview2.structuredContent);
		const updated = await call(client, "update_expense", {
			...args,
			expectedVersion: checked.preview.version,
			resetPaidReimbursements: true,
		});
		const modified = z.object({ expense: ExpenseSchema }).parse(updated.structuredContent).expense;
		expect(modified.itemization!.items[1]).toEqual(expense.itemization!.items[1]);
		expect(modified.shares[2]).toEqual(expense.shares[2]);
		const renamed = await call(client, "update_expense", {
			expenseId: expense.id,
			name: "Nombre corregido",
		});
		expect(renamed.structuredContent).toMatchObject({
			expense: {
				name: "Nombre corregido",
				itemization: modified.itemization,
				shares: modified.shares,
			},
		});
		const current = z.object({ expense: ExpenseSchema }).parse(renamed.structuredContent).expense;
		const concurrent = await Promise.all(
			["Uno", "Dos"].map((name) =>
				client.callTool({
					name: "update_expense",
					arguments: { expenseId: expense.id, expectedVersion: current.version, name },
				}),
			),
		);
		expect(concurrent.filter((result) => !result.isError)).toHaveLength(1);
		expect(concurrent.find((result) => result.isError)?.structuredContent).toMatchObject({
			code: "VERSION_CONFLICT",
		});
	});

	it("ranks fiscal duplicates and date/total candidates and preserves receipt identity on sparse edits", async () => {
		const client = await connect();
		const base = expenseInput();
		const identity = {
			merchantName: "MERCADO ÑUÑOA",
			merchantRut: "12.345.678-5",
			receiptType: "Boleta",
			folio: "000124",
		};
		const result = await call(client, "create_expense", { ...base, ...identity });
		const { expense } = z.object({ expense: ExpenseSchema }).parse(result.structuredContent);
		await call(client, "update_expense", { expenseId: expense.id, name: "Compra de la casa" });
		const search = await call(client, "find_duplicate_expenses", {
			merchantRut: "123456785",
			receiptType: "boleta",
			folio: "124",
		});
		expect(search.structuredContent).toMatchObject({
			matches: [{ expenseId: expense.id, reason: "fiscal_identity" }],
		});
		const alternative = await call(client, "find_duplicate_expenses", {
			merchantName: "mercado ñuñoa",
			expenseDate: base.expenseDate,
			amountMinor: base.amountMinor,
		});
		expect(alternative.structuredContent).toMatchObject({
			matches: [{ expenseId: expense.id, reason: "merchant_date_total" }],
		});
		expect(
			(
				await call(client, "find_duplicate_expenses", {
					...identity,
					folio: "125",
					expenseDate: base.expenseDate,
					amountMinor: base.amountMinor,
				})
			).structuredContent,
		).toMatchObject({ matches: [] });
		await call(client, "delete_expense", { expenseId: expense.id });
		expect(
			(await call(client, "find_duplicate_expenses", identity)).structuredContent,
		).toMatchObject({ matches: [] });
	});

	it("searches item text literally across receipts with stable drilldown and participant filters", async () => {
		const client = await connect();
		const input = {
			...expenseInput(),
			amountMinor: 100,
			merchantName: "MERCADO ÑUÑOA",
			itemization: {
				items: [
					{ id: "one", label: "Jamón 1%", netAmountMinor: 80 },
					{
						id: "two",
						label: "JAMÓN 0%",
						netAmountMinor: 20,
						participantIds: ["participant_trinidad"],
					},
				],
			},
		};
		const first = await call(client, "create_expense", input);
		const { expense } = z.object({ expense: ExpenseSchema }).parse(first.structuredContent);
		const second = await call(client, "create_expense", {
			...input,
			idempotencyKey: crypto.randomUUID(),
			expenseDate: "2026-10-01",
		});
		const search = await call(client, "search_expense_items", {
			q: "jamón",
			merchantName: "mercado ñuñoa",
			participantId: "participant_trinidad",
			pageSize: 1,
			page: 2,
		});
		expect(search.structuredContent).toMatchObject({
			total: 2,
			results: [{ expenseId: expense.id, itemId: "two", label: "JAMÓN 0%", finalAmountMinor: 20 }],
		});
		await call(client, "delete_expense", {
			expenseId: z.object({ expense: ExpenseSchema }).parse(second.structuredContent).expense.id,
		});
		expect(
			(await call(client, "search_expense_items", { q: "1%" })).structuredContent,
		).toMatchObject({ total: 1, results: [{ expenseId: expense.id, itemId: "one" }] });
		expect(
			(await call(client, "search_expense_items", { q: "_", dateTo: "2026-10-01" }))
				.structuredContent,
		).toMatchObject({ total: 0, results: [] });
	});

	it("keeps reciprocal debts separate and totals independent of the requested page", async () => {
		const client = await connect();
		const deleted = await call(client, "create_expense", expenseInput());
		await call(client, "delete_expense", {
			expenseId: z.object({ expense: ExpenseSchema }).parse(deleted.structuredContent).expense.id,
		});
		await call(client, "create_expense", { ...expenseInput(), amountMinor: 2000 });
		await call(client, "create_expense", {
			...expenseInput(),
			expenseDate: "2026-09-01",
			name: "Agua",
		});
		await call(client, "create_expense", {
			...expenseInput(),
			amountMinor: 800,
			paidByParticipantId: "participant_alvaro",
		});

		const counterpartyId = "participant_camila";
		const outgoing = await call(client, "get_my_debt_breakdown", {
			counterpartyId,
			direction: "owed_by_caller",
			page: 2,
			pageSize: 1,
		});
		expect(outgoing.structuredContent).toMatchObject({
			debt: {
				expenses: [{ name: "Agua", shareAmountMinor: 1500 }],
				totalAmountMinor: 2500,
				totalExpenseCount: 2,
			},
		});
		const incoming = await call(client, "get_my_debt_breakdown", {
			counterpartyId,
			direction: "due_to_caller",
		});
		expect(incoming.structuredContent).toMatchObject({
			debt: { totalAmountMinor: 400, totalExpenseCount: 1 },
		});
	});

	it("rejects mixed currencies even when a selected CLP expense covers the exact payment", async () => {
		const client = await connect();
		await call(client, "create_expense", expenseInput());
		await call(client, "create_expense", { ...expenseInput(), name: "Otro gasto" });
		const reviewed = await previewPayAll(client);
		const [clp, foreign] = reviewed.obligations;
		const target = { paidToParticipantId: "participant_camila" };
		const args = { ...target, amountMinor: 500, idempotencyKey: "mixed", proofInline };
		await bindings.database
			.prepare("UPDATE expenses SET currency='USD' WHERE id=?")
			.bind(foreign.expenseId)
			.run();
		const history = () =>
			bindings.database.prepare("SELECT * FROM expense_history ORDER BY id").all();
		const before = await history();
		const legacyExpense = () =>
			bindings.database
				.prepare("SELECT name, currency, version FROM expenses WHERE id=?")
				.bind(foreign.expenseId)
				.first();
		const original = await legacyExpense();
		const rename = { expenseId: foreign.expenseId, name: "Nombre corregido" };
		for (const request of [
			{ name: "preview_expense_update", arguments: rename },
			{ name: "update_expense", arguments: rename },
			{ name: "preview_pay_all_my_debt", arguments: target },
			{
				name: "pay_all_my_debt",
				arguments: { ...target, confirmationToken: reviewed.confirmationToken },
			},
			{ name: "record_reimbursement", arguments: args },
			{ name: "record_reimbursement", arguments: { ...args, expenseIds: [clp.expenseId] } },
		]) {
			const rejected = await client.callTool(request);
			expect(rejected.isError).toBe(true);
			expect(rejected.structuredContent).toEqual({
				code: "UNSUPPORTED_CURRENCY",
				message: expect.stringContaining("CLP"),
			});
		}
		expect(await legacyExpense()).toEqual(original);
		expect((await history()).results).toEqual(before.results);
		expect(await bindings.database.prepare("SELECT * FROM reimbursements").first()).toBeNull();
		expect((await bindings.receipts.list()).objects).toEqual([]);
		await bindings.database
			.prepare("UPDATE expenses SET currency='CLP' WHERE id=?")
			.bind(foreign.expenseId)
			.run();
		const paid = await call(client, "record_reimbursement", args);
		expect(paid.structuredContent).toMatchObject({
			replayed: false,
			payment: { remainingMinor: 2500, proofAttached: true },
		});
	});

	it("keeps foreign expenses and their transfers out of peso balances and spending reports", async () => {
		const client = await connect();
		await call(client, "create_expense", expenseInput());
		const hotel = await call(client, "create_expense", { ...expenseInput(), name: "Hotel" });
		const foreign = z.object({ expense: ExpenseSchema }).parse(hotel.structuredContent).expense.id;
		// A legacy exact payment is still replayable after its foreign share was reopened.
		const request = {
			amountMinor: 1_500,
			expenseIds: [foreign],
			paidToParticipantId: "participant_camila",
			idempotencyKey: "foreign-replay",
		};
		await call(client, "record_reimbursement", request);
		await call(client, "set_my_payment_status", { expenseId: foreign, status: "pending" });
		const paid = await call(client, "create_expense", {
			...expenseInput(),
			name: "Agua",
			kindId: "kind-water",
			expenseDate: "2026-08-31",
			initialPaidParticipantIds: ["participant_alvaro"],
		});
		const settled = z.object({ expense: ExpenseSchema }).parse(paid.structuredContent).expense.id;
		await bindings.database
			.prepare("UPDATE expenses SET currency='USD' WHERE id IN (?, ?)")
			.bind(foreign, settled)
			.run();

		const retry = await call(client, "record_reimbursement", request);
		expect(retry.structuredContent).toMatchObject({
			replayed: true,
			payment: { amountMinor: 1_500, unappliedMinor: 1_500, unsupportedCurrency: true },
		});
		expect(retry.content).toMatchObject([
			{ type: "text", text: expect.stringContaining("otra moneda") },
		]);

		const breakdown = await call(client, "get_my_debt_breakdown", {
			counterpartyId: "participant_camila",
			direction: "owed_by_caller",
		});
		expect(breakdown.structuredContent).toMatchObject({
			debt: {
				expenses: [{ name: "SDK expense" }],
				totalAmountMinor: 1500,
				totalExpenseCount: 1,
				unappliedMinor: 0,
				unsupportedCurrency: true,
			},
		});
		expect((await call(client, "get_my_balance")).structuredContent).toMatchObject({
			balance: {
				amountOwedMinor: 1500,
				debtsByParticipant: [{ amountOwedMinor: 1500, unsupportedCurrency: true }],
			},
		});

		await insertTestUser(bindings.database, { id: "camila", participantId: "participant_camila" });
		const creditor = await connect(["expenses:read"], "camila");
		const period = { dateFrom: "2026-09-01", dateTo: "2026-09-30" };
		const baseline = { dateFrom: "2026-08-01", dateTo: "2026-08-31" };
		const range = { dateFrom: baseline.dateFrom, dateTo: period.dateTo };
		for (const reader of [client, creditor]) {
			const amounts = {
				expenseCount: 1,
				allocatedAmountMinor: 1500,
				paidUpfrontAmountMinor: reader === creditor ? 3000 : 0,
				pendingToPayAmountMinor: reader === creditor ? 0 : 1500,
				pendingToReceiveAmountMinor: reader === creditor ? 1500 : 0,
				reimbursedAmountMinor: 0,
				receivedReimbursementsAmountMinor: 0,
			};
			const personal = await call(reader, "get_my_spending_report", range);
			expect(personal.structuredContent).toMatchObject({
				report: { ...amounts, categories: [{ kindId: "kind-other", ...amounts }] },
			});
		}
		const foreignOnly = await call(creditor, "get_my_spending_report", baseline);
		expect(foreignOnly.structuredContent).toMatchObject({
			report: {
				expenseCount: 0,
				allocatedAmountMinor: 0,
				paidUpfrontAmountMinor: 0,
				receivedReimbursementsAmountMinor: 0,
				categories: [],
			},
		});
		const empty = { totalAmountMinor: 0, expenseCount: 0 };
		const pesos = { totalAmountMinor: 3000, expenseCount: 1 };
		const household = await call(client, "get_expense_report", range);
		expect(household.structuredContent).toMatchObject({ report: pesos });
		const comparison = await call(client, "get_expense_comparison", { period, baseline });
		expect(comparison.structuredContent).toMatchObject({
			comparison: {
				period: pesos,
				baseline: empty,
				categories: [{ kindId: "kind-other", periodAmountMinor: 3000, baselineAmountMinor: 0 }],
			},
		});
		const trends = await call(client, "get_expense_trends", range);
		expect(trends.structuredContent).toMatchObject({
			trends: {
				...pesos,
				months: [
					{ ...empty, categories: [] },
					{ ...pesos, categories: [{ kindId: "kind-other", amountMinor: 3000, expenseCount: 1 }] },
				],
			},
		});
	});

	it("limits transfer files to the parties while keeping share files in the household", async () => {
		await insertTestUser(bindings.database, { id: "camila", participantId: "participant_camila" });
		await insertTestUser(bindings.database, {
			id: "trinidad",
			participantId: "participant_trinidad",
			role: "admin",
		});
		const debtor = await connect();
		const creditor = await connect(["expenses:read"], "camila");
		const admin = await connect(["expenses:read"], "trinidad");
		const created = await call(debtor, "create_expense", expenseInput());
		const expenseId = z.object({ expense: ExpenseSchema }).parse(created.structuredContent)
			.expense.id;
		const recorded = await call(debtor, "record_reimbursement", {
			amountMinor: 1_500,
			idempotencyKey: "private-transfer",
			paidToParticipantId: "participant_camila",
			proofInline,
		});
		const { payment } = z
			.object({ payment: z.object({ id: z.string() }) })
			.parse(recorded.structuredContent);
		const args = { expenseId, kind: "reimbursement_proof", reimbursementId: payment.id };
		expect(await admin.callTool({ name: "read_expense_file", arguments: args })).toMatchObject({
			isError: true,
			structuredContent: { code: "NOT_FOUND" },
		});

		await call(debtor, "mark_my_payment_paid_with_proof", {
			expenseId,
			proofInline: { ...proofInline, filename: "share.png" },
		});
		await reopenWithProof(debtor, expenseId);
		const read = async (client: Client) =>
			(await call(client, "read_expense_file", args)).structuredContent;
		expect(await read(debtor)).toMatchObject({ file: { filename: "proof.png" } });
		expect(await read(creditor)).toMatchObject({ file: { filename: "proof.png" } });
		expect(await read(admin)).toMatchObject({ file: { filename: "share.png" } });
		const detail = await call(admin, "get_expense", { expenseId });
		const { expense } = z.object({ expense: ExpenseSchema }).parse(detail.structuredContent);
		await call(admin, "read_expense_file", {
			expenseId,
			kind: "payment_proof",
			proofId: expense.previousPaymentProofs[0].id,
		});
	});

	it.each([
		["set_my_payment_status", { status: "paid" }],
		["mark_my_payment_paid_with_proof", { proofInline }],
	])("keeps a %s confirmation with the creditor that was reviewed", async (tool, args) => {
		const client = await connect();
		const created = await call(client, "create_expense", expenseInput());
		const expenseId = z.object({ expense: ExpenseSchema }).parse(created.structuredContent)
			.expense.id;
		// The same share identity is available wherever an agent can review what the user owes.
		const reviewedShare = async (counterpartyId: string) => {
			const listed = await call(client, "get_my_debt_breakdown", {
				counterpartyId,
				direction: "owed_by_caller",
			});
			const [{ shareAmountMinor, shareId }] = z
				.object({ debt: DebtSchema })
				.parse(listed.structuredContent).debt.expenses;
			return { expectedRemainingMinor: shareAmountMinor, shareId };
		};
		const reviewed = await reviewedShare("participant_camila");
		await call(client, "update_expense", {
			expenseId,
			paidByParticipantId: "participant_trinidad",
			participantIds: ["participant_alvaro", "participant_trinidad"],
		});

		// The new creditor is owed the same amount, so only the share tells them apart.
		const { expectedRemainingMinor } = reviewed;
		for (const review of [reviewed, { expectedRemainingMinor }, {}])
			expect(
				await client.callTool({ name: tool, arguments: { expenseId, ...args, ...review } }),
			).toMatchObject({ isError: true, structuredContent: { code: "SHARE_CHANGED" } });
		expect(
			await bindings.database.prepare("SELECT COUNT(*) AS total FROM reimbursements").first(),
		).toEqual({ total: 0 });
		expect((await bindings.receipts.list()).objects).toEqual([]);

		const current = await reviewedShare("participant_trinidad");
		expect(current.expectedRemainingMinor).toBe(expectedRemainingMinor);
		const paid = await call(client, tool, { expenseId, ...args, ...current });
		expect(paid.structuredContent).toMatchObject({
			share: { id: current.shareId, paidToParticipantId: "participant_trinidad", status: "paid" },
		});
	});

	it.each([true, false])(
		"requires the replacement share after an amount correction with the same creditor (paid: %s)",
		async (paidBefore) => {
			const client = await connect();
			const created = await call(client, "create_expense", {
				...expenseInput(),
				amountMinor: 6_000,
			});
			const expenseId = z.object({ expense: ExpenseSchema }).parse(created.structuredContent)
				.expense.id;
			const mark = { expenseId, status: "paid" };
			if (paidBefore) await call(client, "set_my_payment_status", mark);
			await call(client, "update_expense", {
				expenseId,
				amountMinor: 10_000,
				resetPaidReimbursements: true,
			});

			// Both legacy calls name only the expense. Neither can silently pay the replacement share.
			for (const request of [
				{ name: "set_my_payment_status", arguments: mark },
				{ name: "mark_my_payment_paid_with_proof", arguments: { expenseId, proofInline } },
			]) {
				expect(await client.callTool(request)).toMatchObject({
					isError: true,
					structuredContent: { code: "SHARE_CHANGED" },
				});
			}
			expect((await bindings.receipts.list()).objects).toHaveLength(0);
			expect(
				await bindings.database
					.prepare("SELECT COUNT(*) AS n, SUM(amount_minor) AS amount FROM reimbursements")
					.first(),
			).toEqual(paidBefore ? { n: 1, amount: 3_000 } : { n: 0, amount: null });
			const detail = await call(client, "get_expense", { expenseId });
			const { expense } = z.object({ expense: ExpenseSchema }).parse(detail.structuredContent);
			const fresh = expense.shares.find(
				({ participant }) => participant.id === "participant_alvaro",
			)!;
			expect(fresh.remainingMinor).toBe(paidBefore ? 2_000 : 5_000);
			expect(fresh.paymentEffect?.unappliedMinor).toBe(0);
			const paid = await call(client, "set_my_payment_status", {
				...mark,
				shareId: fresh.id,
				paymentReview: fresh.paymentReview,
			});
			expect(paid.structuredContent).toMatchObject({ share: { status: "paid" } });
		},
	);

	it("binds a review to the payment and proof even when the same share still owes zero", async () => {
		const client = await connect();
		const created = await call(client, "create_expense", { ...expenseInput(), amountMinor: 6_000 });
		const expenseId = z.object({ expense: ExpenseSchema }).parse(created.structuredContent)
			.expense.id;
		const read = () => reviewedShare(client, expenseId);
		const pay = (amountMinor: number) =>
			call(client, "record_reimbursement", {
				amountMinor,
				idempotencyKey: crypto.randomUUID(),
				paidToParticipantId: "participant_camila",
			});
		await pay(1_000);
		const preview = await call(client, "preview_expense_update", { expenseId, amountMinor: 8_000 });
		expect(preview.structuredContent).toMatchObject({
			preview: {
				requiresPaidReset: true,
				changes: expect.arrayContaining([
					expect.objectContaining({
						participantId: "participant_alvaro",
						remainingBeforeMinor: 2_000,
						remainingAfterMinor: 3_000,
						releasedMinor: 0,
					}),
				]),
			},
		});
		await call(client, "set_my_payment_status", {
			expenseId,
			status: "paid",
			expectedRemainingMinor: 2_000,
		});
		const reviewed = await read();
		expect(reviewed.paymentEffect).toMatchObject({ kind: "release", amountMinor: 2_000 });
		expect(reviewed.paymentReview).toEqual(expect.any(String));
		const args = { expenseId, shareId: reviewed.id, expectedRemainingMinor: 0 };
		const reopen = { ...args, status: "pending", paymentReview: reviewed.paymentReview };
		await call(client, "update_expense", { expenseId, name: "Otro nombre" });
		await call(client, "set_my_payment_status", reopen);
		const replay = await call(client, "set_my_payment_status", reopen);
		expect(replay.structuredContent).toMatchObject({
			share: { id: reviewed.id, status: "pending" },
		});
		const separate = {
			amountMinor: 2_000,
			idempotencyKey: crypto.randomUUID(),
			paidToParticipantId: "participant_camila",
		};
		const debt = await call(client, "get_my_debt_breakdown", {
			counterpartyId: "participant_camila",
			direction: "owed_by_caller",
		});
		expect(debt.structuredContent).toMatchObject({ debt: { unappliedMinor: 2_000 } });
		for (const confirmedUnappliedMinor of [undefined, 1_500]) {
			expect(
				await client.callTool({
					name: "record_reimbursement",
					arguments: { ...separate, confirmedUnappliedMinor },
				}),
			).toMatchObject({ isError: true, structuredContent: { code: "CONFIRMATION_REQUIRED" } });
		}
		const confirmed = await call(client, "record_reimbursement", {
			...separate,
			confirmedUnappliedMinor: 2_000,
		});
		expect(confirmed.structuredContent).toMatchObject({ replayed: false });
		expect((await call(client, "record_reimbursement", separate)).structuredContent).toMatchObject({
			replayed: true,
		});
		const latest = await read();
		expect(latest).toMatchObject({
			id: reviewed.id,
			remainingMinor: 0,
			paymentEffect: { kind: "release", amountMinor: 3_000 },
		});
		const changed = { isError: true, structuredContent: { code: "SHARE_CHANGED" } };
		for (const request of [reopen, { ...args, status: "pending" }])
			expect(
				await client.callTool({ name: "set_my_payment_status", arguments: request }),
			).toMatchObject(changed);
		const upload = (review: string | undefined) =>
			client.callTool({
				name: "mark_my_payment_paid_with_proof",
				arguments: { ...args, proofInline, paymentReview: review },
			});
		expect(await upload(reviewed.paymentReview)).toMatchObject(changed);
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
		expect((await upload(latest.paymentReview)).isError).not.toBe(true);
		expect(await upload(latest.paymentReview)).toMatchObject(changed);
		expect((await bindings.receipts.list()).objects).toHaveLength(1);
		expect(await read()).toMatchObject({ status: "paid", paymentProof: { filename: "proof.png" } });
	});

	it("records exact transfers atomically, replays retries, and exposes residual debt through all reports", async () => {
		const client = await connect();
		async function create(day: string) {
			const res = await call(client, "create_expense", {
				...expenseInput(),
				amountMinor: 1000,
				expenseDate: day,
			});
			return z.object({ expense: ExpenseSchema }).parse(res.structuredContent).expense;
		}
		const first = await create("2026-09-01"),
			second = await create("2026-09-02"),
			third = await create("2026-09-03");
		const args = {
			paidToParticipantId: "participant_camila",
			amountMinor: 650,
			idempotencyKey: "transfer-one",
			paidOn: "2026-09-05",
			proofInline,
		};
		const retries = await Promise.all([
			call(client, "record_reimbursement", args),
			call(client, "record_reimbursement", args),
		]);
		expect(
			retries
				.map((r) => z.object({ replayed: z.boolean() }).parse(r.structuredContent).replayed)
				.sort(),
		).toEqual([false, true]);
		const receipt = z
			.object({ payment: z.object({ id: z.string() }) })
			.parse(retries[0].structuredContent).payment;
		expect(retries[0].structuredContent).toMatchObject({
			payment: {
				remainingMinor: 850,
				paidOn: args.paidOn,
				proofAttached: true,
				allocations: [
					{ expenseId: first.id, amountMinor: 500, remainingMinor: 0 },
					{ expenseId: second.id, amountMinor: 150, remainingMinor: 350 },
				],
			},
		});
		const detail = await call(client, "get_expense", { expenseId: second.id });
		expect(detail.structuredContent).toMatchObject({
			expense: {
				shares: expect.arrayContaining([
					expect.objectContaining({ remainingMinor: 350, reimbursedMinor: 150, status: "pending" }),
				]),
				reimbursements: [{ id: receipt.id, amountMinor: 150 }],
			},
		});
		await call(client, "read_expense_file", {
			expenseId: second.id,
			kind: "reimbursement_proof",
			reimbursementId: receipt.id,
		});
		expect((await call(client, "get_my_balance")).structuredContent).toMatchObject({
			balance: { amountOwedMinor: 850 },
		});
		expect(
			(
				await call(client, "get_my_debt_breakdown", {
					counterpartyId: "participant_camila",
					direction: "owed_by_caller",
				})
			).structuredContent,
		).toMatchObject({ debt: { totalAmountMinor: 850, totalExpenseCount: 2 } });
		await call(client, "set_my_payment_status", { expenseId: second.id, status: "pending" });
		const spending = await call(client, "get_my_spending_report", {
			dateFrom: "2026-09-01",
			dateTo: "2026-09-30",
		});
		expect(spending.structuredContent).toMatchObject({
			report: { reimbursedAmountMinor: 650, pendingToPayAmountMinor: 850 },
		});
		const excess = await client.callTool({
			name: "record_reimbursement",
			arguments: { ...args, idempotencyKey: "excess", expenseIds: [third.id], amountMinor: 501 },
		});
		expect(excess.structuredContent).toMatchObject({ code: "INSUFFICIENT_BALANCE" });
		const partial = await call(client, "record_reimbursement", {
			...args,
			proofInline: undefined,
			idempotencyKey: "selected",
			expenseIds: [third.id],
			amountMinor: 50,
		});
		expect(partial.structuredContent).toMatchObject({
			payment: { remainingMinor: 800, allocations: [{ expenseId: third.id, remainingMinor: 450 }] },
		});
		for (const changed of [{ amountMinor: 649 }, { paidOn: "2026-09-06" }, { paidOn: undefined }]) {
			const conflict = await client.callTool({
				name: "record_reimbursement",
				arguments: { ...args, ...changed },
			});
			expect(conflict.structuredContent).toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining(receipt.id),
			});
		}
		const reviewed = await previewPayAll(client);
		expect(reviewed).toMatchObject({ expenseCount: 2, totalAmountMinor: 800 });
		expect(
			(
				await call(client, "pay_all_my_debt", {
					confirmationToken: reviewed.confirmationToken,
					paidToParticipantId: "participant_camila",
				})
			).structuredContent,
		).toMatchObject({ payment: { amountPaidMinor: 800 }, replayed: false });
		await call(client, "set_my_payment_status", { expenseId: first.id, status: "pending" });
		const reopened = await call(client, "get_expense", { expenseId: first.id });
		expect(reopened.structuredContent).toMatchObject({
			expense: {
				reimbursements: [{ id: receipt.id, reversedByUserId: "sdk-user" }],
				shares: expect.arrayContaining([
					expect.objectContaining({ remainingMinor: 500, reimbursedMinor: 0 }),
				]),
			},
		});
		// Reopening a share that a bulk payment completed keeps the earlier partial transfer.
		await call(client, "set_my_payment_status", { expenseId: third.id, status: "pending" });
		expect(
			(await call(client, "get_expense", { expenseId: third.id })).structuredContent,
		).toMatchObject({
			expense: {
				reimbursements: [
					{ amountMinor: 50, releaseReason: null, source: "exact" },
					{ amountMinor: 450, releaseReason: "reopened", source: "bulk" },
				],
				shares: expect.arrayContaining([
					expect.objectContaining({ remainingMinor: 450, reimbursedMinor: 50, status: "pending" }),
				]),
			},
		});

		// Applying $125 of the released $500 leaves $825 outstanding, distinct from the original $850.
		// A retry still describes the two original allocations, including the reversed one.
		const [applied] = await bindings.database.batch([
			bindings.database
				.prepare(
					`INSERT INTO reimbursement_allocations
					(reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, applied_at)
				SELECT ?, expense_id, id, 125, remaining_minor - 125, ?
				FROM expense_shares WHERE expense_id = ? AND participant_id = 'participant_alvaro'`,
				)
				.bind(receipt.id, new Date().toISOString(), third.id),
			bindings.database
				.prepare(
					`UPDATE expense_shares SET partial_paid_minor = partial_paid_minor + 125
					 WHERE expense_id = ? AND participant_id = 'participant_alvaro'`,
				)
				.bind(third.id),
		]);
		expect(applied.meta.changes).toBeGreaterThan(0);
		expect((await call(client, "get_my_balance")).structuredContent).toMatchObject({
			balance: { amountOwedMinor: 825 },
		});
		const replay = await call(client, "record_reimbursement", args);
		expect(replay.structuredContent).toMatchObject({
			replayed: true,
			payment: {
				id: receipt.id,
				amountMinor: 650,
				remainingMinor: 850,
				allocations: [
					{ expenseId: first.id, amountMinor: 500, remainingMinor: 0 },
					{ expenseId: second.id, amountMinor: 150, remainingMinor: 350 },
				],
			},
		});
	});

	it("audits changes with actor, time and old/new values and retains history after deletion", async () => {
		const client = await connect();
		const created = await call(client, "create_expense", expenseInput());
		const expense = z.object({ expense: ExpenseSchema }).parse(created.structuredContent).expense;
		await call(client, "record_reimbursement", {
			paidToParticipantId: "participant_camila",
			amountMinor: 100,
			idempotencyKey: "history-transfer",
		});
		await call(client, "mark_my_payment_paid_with_proof", {
			expenseId: expense.id,
			proofInline,
			expectedRemainingMinor: 1_400,
		});
		await call(client, "update_expense", {
			expenseId: expense.id,
			paidByParticipantId: "participant_trinidad",
			resetPaidReimbursements: true,
		});
		await call(client, "delete_expense", { expenseId: expense.id });
		const history = await call(client, "get_expense_history", { expenseId: expense.id });
		expect(history.structuredContent).toMatchObject({
			events: expect.arrayContaining([
				expect.objectContaining({
					action: "deleted",
					actorUserId: "sdk-user",
					actorName: "Alvaro",
					at: expect.any(String),
				}),
				expect.objectContaining({
					action: "expense_updated",
					before: expect.objectContaining({ paidByParticipantId: "participant_camila" }),
					after: expect.objectContaining({ paidByParticipantId: "participant_trinidad" }),
				}),
				expect.objectContaining({
					action: "reimbursement_recorded",
					after: expect.objectContaining({ amountMinor: 100 }),
				}),
				expect.objectContaining({
					action: "share_updated",
					after: expect.objectContaining({ reimbursedMinor: 100 }),
				}),
				expect.objectContaining({ action: "reimbursement_reversed", actorUserId: "sdk-user" }),
				expect.objectContaining({
					action: "proof_removed",
					actorUserId: "sdk-user",
					before: expect.objectContaining({ filename: "proof.png" }),
				}),
			]),
		});
		const first = await call(client, "get_expense_history", { expenseId: expense.id, limit: 1 });
		const cursor = z
			.object({ nextBeforeEventId: z.number() })
			.parse(first.structuredContent).nextBeforeEventId;
		const next = await call(client, "get_expense_history", {
			expenseId: expense.id,
			beforeEventId: cursor,
			limit: 1,
		});
		expect(
			z.object({ events: z.array(z.object({ eventId: z.number() })) }).parse(next.structuredContent)
				.events[0].eventId,
		).toBeLessThan(cursor);
	});

	it("previews and restores deleted expenses once with the original partial payment and proof", async () => {
		const client = await connect();
		const created = await call(client, "create_expense", expenseInput());
		const expense = z.object({ expense: ExpenseSchema }).parse(created.structuredContent).expense;
		const args = { expenseId: expense.id };
		await call(client, "record_reimbursement", {
			paidToParticipantId: "participant_camila",
			amountMinor: 400,
			idempotencyKey: "restore-proof",
			proofInline,
		});
		const reviewed = z
			.object({ expense: ExpenseSchema })
			.parse((await call(client, "get_expense", args)).structuredContent);
		await call(client, "delete_expense", {
			...args,
			expectedVersion: reviewed.expense.version,
			payments: "credit",
		});
		await bindings.database
			.prepare("UPDATE participants SET active = 0 WHERE id = 'participant_camila'")
			.run();
		const deleted = await call(client, "list_expenses", { state: "deleted", q: expense.name });
		expect(deleted.structuredContent).toMatchObject({
			page: { expenses: [{ id: expense.id, deletedAt: expect.any(String) }] },
		});
		// An old purchase recorded in another currency must not become a peso debt.
		await bindings.database
			.prepare("UPDATE expenses SET currency='USD' WHERE id=?")
			.bind(expense.id)
			.run();
		for (const previewOnly of [true, false]) {
			const refused = await client.callTool({
				name: "restore_expense",
				arguments: { ...args, previewOnly },
			});
			expect(refused.structuredContent).toMatchObject({ code: "UNSUPPORTED_CURRENCY" });
		}
		await bindings.database
			.prepare("UPDATE expenses SET currency='CLP' WHERE id=?")
			.bind(expense.id)
			.run();
		const impact = {
			expenseTotalMinor: 3000,
			obligations: [
				{
					fromParticipantId: "participant_alvaro",
					toParticipantId: "participant_camila",
					amountMinor: 1100,
				},
			],
			inactiveParticipantIds: ["participant_camila"],
		};
		expect(
			(await call(client, "restore_expense", { ...args, previewOnly: true })).structuredContent,
		).toMatchObject({ status: "preview", balanceImpact: impact });
		expect((await call(client, "get_my_balance")).structuredContent).toMatchObject({
			balance: { amountOwedMinor: 0 },
		});
		const raced = await Promise.all([
			call(client, "restore_expense", args),
			call(client, "restore_expense", args),
		]);
		expect(raced.map((r) => r.structuredContent)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ status: "restored", balanceImpact: impact }),
				expect.objectContaining({
					status: "already_active",
					balanceImpact: { expenseTotalMinor: 0, obligations: [], inactiveParticipantIds: [] },
				}),
			]),
		);
		const restored = z
			.object({ expense: ExpenseSchema })
			.parse((await call(client, "get_expense", args)).structuredContent).expense;
		await call(client, "read_expense_file", {
			...args,
			kind: "reimbursement_proof",
			reimbursementId: restored.reimbursements[0].id,
		});
		expect((await call(client, "get_my_balance")).structuredContent).toMatchObject({
			balance: { amountOwedMinor: 1100 },
		});
		expect((await call(client, "get_expense_history", args)).structuredContent).toMatchObject({
			events: expect.arrayContaining([
				expect.objectContaining({ action: "restored", actorUserId: "sdk-user" }),
			]),
		});
	});

	it("compares configured recurring expectations with real expenses and flags overlapping candidates", async () => {
		const client = await connect();
		const month = { month: "2026-02" };
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			total: 0,
			expectations: [],
		});
		const config = {
			id: "agua",
			label: "Agua",
			startMonth: "2025-12",
			endMonth: "2026-06",
			intervalMonths: 2,
			dueDay: 31,
			expenseName: "CUENTA DE AGUA ÑUÑOA",
			expectedAmountMinor: 8000,
		};
		await call(client, "configure_expense_expectation", config);
		await call(client, "configure_expense_expectation", config);
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			total: 1,
			expectations: [{ id: "agua", status: "missing", dueDate: "2026-02-28", matchCount: 0 }],
		});
		expect(
			(await call(client, "list_expected_expenses", { month: "2026-03" })).structuredContent,
		).toMatchObject({ total: 0 });
		const created = await call(client, "create_expense", {
			...expenseInput(),
			name: "Cuenta de agua Ñuñoa",
			expenseDate: "2026-02-12",
		});
		const expense = z.object({ expense: ExpenseSchema }).parse(created.structuredContent).expense;
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			expectations: [
				{ status: "recorded", matches: [{ expenseId: expense.id, matchingRuleCount: 1 }] },
			],
		});
		await call(client, "configure_expense_expectation", {
			...config,
			id: "general",
			label: "Servicios",
			expenseName: undefined,
			kindId: "kind-other",
		});
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			expectations: [
				{ status: "ambiguous", matches: [{ matchingRuleCount: 2 }] },
				{ status: "ambiguous" },
			],
		});
		await call(client, "configure_expense_expectation", {
			...config,
			id: "general",
			label: "Servicios",
			enabled: false,
		});
		await call(client, "create_expense", {
			...expenseInput(),
			name: "Cuenta de agua Ñuñoa",
			expenseDate: "2026-02-18",
		});
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			total: 1,
			expectations: [{ status: "ambiguous", matchCount: 2 }],
		});
		await call(client, "delete_expense", { expenseId: expense.id });
		expect((await call(client, "list_expected_expenses", month)).structuredContent).toMatchObject({
			expectations: [{ status: "recorded", matchCount: 1 }],
		});
		expect(
			(await call(client, "list_expected_expenses", { month: "2026-08" })).structuredContent,
		).toMatchObject({ total: 0 });
	});

	it("executes expense workflows through bearer authentication and SDK schema validation", async () => {
		const client = await connect();
		expect((await client.listTools()).tools).toHaveLength(43);
		expect((await call(client, "get_expense_reference_data")).structuredContent).toMatchObject({
			capabilities: {
				canReadExpenses: true,
				canWriteExpenses: true,
				canWriteReimbursements: true,
				canRecalculateOpenSplits: false,
			},
		});
		const input = {
			...expenseInput(),
			splitMode: "open",
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 1000 },
				{ participantId: "participant_camila", shareAmountMinor: 2000 },
			],
		};
		const created = await call(client, "create_expense", input);
		const { expense } = z.object({ expense: ExpenseSchema }).parse(created.structuredContent);
		const expenseId = expense.id;
		await call(client, "get_expense", { expenseId });
		await call(client, "list_expenses", { dateFrom: "2026-09-30", dateTo: "2026-09-30" });
		await call(client, "get_my_balance");
		await call(client, "update_my_open_share_amount", { expenseId, amountMinor: 1200 });
		const upload = { expenseId, proofInline };
		expect(
			await client.callTool({ name: "mark_my_payment_paid_with_proof", arguments: upload }),
		).toMatchObject({ isError: true, structuredContent: { code: "SHARE_CHANGED" } });
		await call(client, "mark_my_payment_paid_with_proof", {
			...upload,
			expectedRemainingMinor: 1200,
		});
		const shareId = expense.shares.find(
			(share) => share.participant.id === "participant_alvaro",
		)!.id;
		const proof = await call(client, "read_expense_file", {
			expenseId,
			kind: "payment_proof",
			shareId,
		});
		expect(proof.content).toContainEqual({
			type: "image",
			data: PNG_BASE64,
			mimeType: "image/png",
		});
		await reopenWithProof(client, expenseId);
		await call(client, "update_expense", {
			...input,
			expenseId,
			name: "Edited SDK expense",
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 1200 },
				{ participantId: "participant_camila", shareAmountMinor: 1800 },
			],
		});
		await call(client, "attach_expense_receipt", { expenseId, receiptInline: proofInline });
		await call(client, "read_expense_file", { expenseId, kind: "receipt" });
		await call(client, "remove_expense_receipt", { expenseId });
		const debt = await call(client, "get_my_debt_breakdown", {
			counterpartyId: "participant_camila",
			direction: "owed_by_caller",
		});
		expect(z.object({ debt: DebtSchema }).parse(debt.structuredContent).debt.totalAmountMinor).toBe(
			1200,
		);
		const report = await call(client, "get_expense_report", {
			dateFrom: "2026-09-30",
			dateTo: "2026-09-30",
		});
		expect(
			z.object({ report: ReportSchema }).parse(report.structuredContent).report.totalAmountMinor,
		).toBe(3000);
		const range = { dateFrom: "2026-09-01", dateTo: "2026-09-30" };
		await call(client, "get_expense_comparison", {
			period: range,
			baseline: { dateFrom: "2026-08-01", dateTo: "2026-08-31" },
		});
		await call(client, "get_expense_trends", range);
		await call(client, "get_my_spending_report", range);
		const outdated = await previewPayAll(client);
		await call(client, "update_expense", { expenseId, description: "Corregido tras la revisión" });
		const rejected = await client.callTool({
			name: "pay_all_my_debt",
			arguments: {
				confirmationToken: outdated.confirmationToken,
				paidToParticipantId: "participant_camila",
				proofInline,
			},
		});
		const refreshed = await previewPayAll(client);
		expect(rejected.isError).toBe(true);
		expect(rejected.structuredContent).toMatchObject({
			code: "BULK_PAYMENT_CHANGED",
			household: { id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
			preview: refreshed,
		});
		const writer = await connect(["reimbursements:write"]);
		const limited = await writer.callTool({
			name: "pay_all_my_debt",
			arguments: {
				confirmationToken: outdated.confirmationToken,
				paidToParticipantId: "participant_camila",
			},
		});
		expect(limited.isError).toBe(true);
		expect(limited.structuredContent).toEqual({
			code: "BULK_PAYMENT_CHANGED",
			message: expect.any(String),
		});
		const request = {
			confirmationToken: refreshed.confirmationToken,
			paidToParticipantId: "participant_camila",
			proofInline,
		};
		expect(refreshed.unapplied?.amountMinor).toBe(1200);
		expect(await client.callTool({ name: "pay_all_my_debt", arguments: request })).toMatchObject({
			isError: true,
			structuredContent: { code: "CONFIRMATION_REQUIRED" },
		});
		for (const replayed of [false, true]) {
			const confirmed = await call(client, "pay_all_my_debt", {
				...request,
				...(!replayed ? { confirmedSeparateTransfer: true } : {}),
			});
			expect(confirmed.structuredContent).toMatchObject({
				payment: { amountPaidMinor: 1200, proofAttached: true },
				replayed,
			});
		}
		const paid = await call(client, "get_expense", { expenseId });
		expect(
			z
				.object({ expense: ExpenseSchema })
				.parse(paid.structuredContent)
				.expense.shares.find((share) => share.id === shareId)?.status,
		).toBe("paid");
		await call(client, "delete_expense", {
			expenseId,
			expectedVersion: z.object({ expense: ExpenseSchema }).parse(paid.structuredContent).expense
				.version,
			payments: "cancel",
		});
		const emptyReport = await call(client, "get_expense_report", {
			dateFrom: "2026-09-30",
			dateTo: "2026-09-30",
		});
		expect(
			z.object({ report: ReportSchema }).parse(emptyReport.structuredContent).report.expenseCount,
		).toBe(0);
	});
	it("returns comparisons, trends, and caller-bound shares using read-only credentials", async () => {
		const writer = await connect();
		await call(writer, "create_expense", {
			...expenseInput(),
			amountMinor: 100_000,
			expenseDate: "2026-08-31",
			kindId: "kind-common-expenses",
		});
		await call(writer, "create_expense", {
			...expenseInput(),
			amountMinor: 115_000,
			expenseDate: "2026-09-01",
			kindId: "kind-common-expenses",
			splitMode: "custom",
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 15_000 },
				{ participantId: "participant_camila", shareAmountMinor: 100_000 },
			],
		});
		const reader = await connect(["expenses:read"]);
		const range = { dateFrom: "2026-09-01", dateTo: "2026-09-30" };
		const comparison = await call(reader, "get_expense_comparison", {
			period: range,
			baseline: { dateFrom: "2026-08-01", dateTo: "2026-08-31" },
			kind: "kind-common-expenses",
		});
		expect(
			z.object({ comparison: ExpenseComparisonSchema }).parse(comparison.structuredContent)
				.comparison.change,
		).toEqual({ amountMinor: 15_000, percent: 15 });
		const trends = await call(reader, "get_expense_trends", {
			dateFrom: "2026-07-01",
			dateTo: range.dateTo,
			kind: "kind-common-expenses",
		});
		expect(
			z
				.object({ trends: ExpenseTrendsSchema })
				.parse(trends.structuredContent)
				.trends.months.map((month) => month.totalAmountMinor),
		).toEqual([0, 100_000, 115_000]);
		const personal = await call(reader, "get_my_spending_report", {
			...range,
			participantId: "participant_camila",
		});
		for (const response of [comparison, trends, personal]) {
			expect(response.structuredContent).toMatchObject({
				household: { id: TEST_HOUSEHOLD_ID, name: "Casa de prueba" },
			});
		}
		expect(
			z.object({ report: MySpendingSchema }).parse(personal.structuredContent).report,
		).toMatchObject({
			participantId: "participant_alvaro",
			allocatedAmountMinor: 15_000,
			paidUpfrontAmountMinor: 0,
			pendingToPayAmountMinor: 15_000,
		});
		await insertTestUser(bindings.database, {
			displayName: "Camila",
			id: "sdk-camila",
			participantId: "participant_camila",
			username: "sdk-camila",
		});
		const otherReader = await connect(["expenses:read"], "sdk-camila");
		const other = await call(otherReader, "get_my_spending_report", range);
		expect(
			z.object({ report: MySpendingSchema }).parse(other.structuredContent).report,
		).toMatchObject({
			participantId: "participant_camila",
			allocatedAmountMinor: 100_000,
			paidUpfrontAmountMinor: 115_000,
			pendingToReceiveAmountMinor: 15_000,
		});
	});

	it("validates report ranges at the MCP boundary and requires expenses:read", async () => {
		const reader = await connect(["expenses:read"]);
		const denied = await connect(["expenses:write"]);
		const range = { dateFrom: "2026-09-01", dateTo: "2026-09-30" };
		for (const name of ["get_expense_comparison", "get_expense_trends", "get_my_spending_report"]) {
			const valid = name === "get_expense_comparison" ? { period: range, baseline: range } : range;
			const forbidden = await denied.callTool({ name, arguments: valid });
			expect(forbidden.isError).toBe(true);
			expect(forbidden.structuredContent).toMatchObject({ code: "INSUFFICIENT_SCOPE" });
			expect(forbidden._meta?.["mcp/www_authenticate"]).toEqual([
				expect.stringContaining('scope="expenses:read expenses:write"'),
			]);
			for (const invalidRange of [
				{ dateFrom: "2026-09-30", dateTo: "2026-09-01" },
				{ dateFrom: "2020-01-01", dateTo: "2026-09-30" },
				{ dateFrom: "2026-02-30", dateTo: "2026-09-30" },
			]) {
				const args =
					name === "get_expense_comparison"
						? { period: range, baseline: invalidRange }
						: invalidRange;
				const invalid = await reader.callTool({ name, arguments: args });
				expect(invalid.isError, name).toBe(true);
			}
		}
	});
	it("requires expenses:read for reference data even when the token can write", async () => {
		const client = await connect(["expenses:write", "reimbursements:write"]);
		const result = await client.callTool({ name: "get_expense_reference_data", arguments: {} });
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toEqual({
			code: "INSUFFICIENT_SCOPE",
			message: expect.any(String),
		});
		expect(result._meta?.["mcp/www_authenticate"]).toEqual([
			expect.stringContaining('scope="expenses:read expenses:write reimbursements:write"'),
		]);
	});

	it("reports only expense products using the existing read permission and requires opt-in for name matching", async () => {
		const name = "get_product_history";
		const writer = await connect(["expenses:write"]);
		const denied = await writer.callTool({ name, arguments: {} });
		expect(denied.structuredContent).toMatchObject({ code: "INSUFFICIENT_SCOPE" });
		expect(denied._meta?.["mcp/www_authenticate"]).toEqual([
			expect.stringContaining('scope="expenses:read expenses:write"'),
		]);
		for (const day of ["01", "12"]) {
			await call(writer, "create_expense", {
				...expenseInput(),
				expenseDate: `2026-09-${day}`,
				itemization: {
					items: [
						{
							label: "ARR",
							netAmountMinor: 3000,
							product: {
								name: "Arroz",
								brand: "Sol",
								quantityMilli: 2000,
								quantityUnit: "kg",
							},
						},
					],
				},
			});
		}
		const reader = await connect(["expenses:read"]);
		expect((await call(reader, name, { q: "sol" })).structuredContent).toMatchObject({
			total: 2,
			matchNames: false,
		});
		const matches = await call(reader, name, { q: "arroz", matchNames: true });
		expect(matches.structuredContent).toMatchObject({
			results: [{ match: "suggested_name", purchaseCount: 2, change: { direction: "same" } }],
		});
		const [{ source }] = ProductHistory.parse(matches.structuredContent).results;
		const detail = await call(reader, name, { q: "arroz", matchNames: true, source });
		expect(detail.structuredContent).toMatchObject({
			lines: [
				{ expenseId: source.expenseId, price: { minor: 1500, unit: "kg" } },
				{ expenseDate: "2026-09-01" },
			],
		});
		for (const args of [
			{ householdId: "another" },
			{ dateFrom: "2026-10-01", dateTo: "2026-09-01" },
		]) {
			expect((await reader.callTool({ name, arguments: args })).isError).toBe(true);
		}
	});
	it("returns actionable challenges for every write tool with read-only credentials", async () => {
		const client = await connect(["expenses:read"]);
		for (const [name, args] of [
			["create_expense", expenseInput()],
			["update_expense", { ...expenseInput(), expenseId: "missing" }],
			["delete_expense", { expenseId: "missing" }],
			["attach_expense_receipt", { expenseId: "missing", receiptInline: proofInline }],
			["remove_expense_receipt", { expenseId: "missing" }],
			["set_my_payment_status", { expenseId: "missing", status: "paid" }],
			["mark_my_payment_paid_with_proof", { expenseId: "missing", proofInline }],
			["update_my_open_share_amount", { expenseId: "missing", amountMinor: 10 }],
			[
				"pay_all_my_debt",
				{ confirmationToken: "reviewed", paidToParticipantId: "participant_camila" },
			],
		] as const) {
			const result = await client.callTool({ name, arguments: args });
			expect(result.isError, name).toBe(true);
			expect(result._meta?.["mcp/www_authenticate"], name).toEqual([
				expect.stringMatching(
					/error="insufficient_scope".* scope="expenses:read (expenses|reimbursements):write"$/,
				),
			]);
		}
	});
	it("identifies invalid allocation fields and preserves paid reimbursement permissions", async () => {
		const client = await connect();
		const input = expenseInput();
		const invalid = await client.callTool({
			name: "create_expense",
			arguments: { ...input, splitMode: "custom", shareAllocations: [] },
		});
		expect(invalid.structuredContent).toMatchObject({
			code: "VALIDATION_ERROR",
			issues: [expect.objectContaining({ path: "shareAllocations" })],
		});
		const created = await call(client, "create_expense", input);
		const expenseId = z.object({ expense: ExpenseSchema }).parse(created.structuredContent)
			.expense.id;
		await call(client, "set_my_payment_status", { expenseId, status: "paid" });
		const update = await client.callTool({
			name: "update_expense",
			arguments: { ...input, expenseId, amountMinor: 4000 },
		});
		expect(update.structuredContent).toMatchObject({ code: "PAID_RESET_REQUIRED" });
		await call(client, "update_expense", {
			...input,
			expenseId,
			amountMinor: 4000,
			resetPaidReimbursements: true,
		});
		const openInput = {
			...expenseInput(),
			splitMode: "open",
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 1000 },
				{ participantId: "participant_camila", shareAmountMinor: 2000 },
			],
		};
		const open = await call(client, "create_expense", openInput);
		const openId = z.object({ expense: ExpenseSchema }).parse(open.structuredContent).expense.id;
		for (const name of ["preview_expense_update", "update_expense"]) {
			const forbidden = await client.callTool({
				name,
				arguments: {
					expenseId: openId,
					shareAllocations: [
						{ participantId: "participant_alvaro", shareAmountMinor: 1500 },
						{ participantId: "participant_camila", shareAmountMinor: 1500 },
					],
				},
			});
			expect(forbidden.structuredContent, name).toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("inicia sesión en Depto como administrador"),
			});
		}
		const locked = await client.callTool({
			name: "update_my_open_share_amount",
			arguments: { expenseId, amountMinor: 1000 },
		});
		expect(locked.structuredContent).toMatchObject({ code: "NOT_OPEN" });
		const excessive = await client.callTool({
			name: "update_my_open_share_amount",
			arguments: { expenseId: openId, amountMinor: 4000 },
		});
		expect(excessive.structuredContent).toMatchObject({ code: "AMOUNT_EXCEEDS_TOTAL" });
	});
});
