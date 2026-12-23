import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { auth } from "@/auth";
import { GET as openHousehold } from "@/app/households/open/route";
import { DELETE, GET, POST } from "@/app/mcp/route";
import { endHouseholdMembership } from "@/lib/db/households";
import {
	createGrantAndAuthorizationCode,
	createOAuthClient,
	insertAccessAndRefreshTokens,
} from "@/lib/db/oauth";
import { changeSplitPreset } from "@/lib/db/split-presets";
import {
	DraftDuplicateSchema,
	DraftReviewSchema,
	DraftSchema,
	PresetSchema,
} from "@/lib/mcp/draft-schemas";
import { ExpenseSchema } from "@/lib/mcp/schemas";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import type { OAuthScope } from "@/lib/types/oauth";
import { TEST_HOUSEHOLD_ID as HOME } from "../fixtures/constants";
import { PNG_BASE64 } from "../fixtures/files";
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

const origin = "https://expenses.example";
const CABIN = "household_cabin";
const ALVARO = "participant_alvaro";
const CAMILA = "participant_camila";
const TRINIDAD = "participant_trinidad";
const DRAFTS: OAuthScope[] = ["drafts:read", "drafts:write"];
const ALL: OAuthScope[] = [...DRAFTS, "expenses:read", "expenses:write"];

const COMPLETE = {
	amountMinor: 10_000,
	expenseDate: "2026-07-09",
	kindId: "kind-other",
	name: "Feria",
	paidByParticipantId: ALVARO,
	participantIds: [ALVARO, CAMILA, TRINIDAD],
};
const receiptInline = { base64: PNG_BASE64, filename: "boleta.png", mimeType: "image/png" };
const DraftResult = z.object({
	draft: DraftSchema,
	review: DraftReviewSchema.nullable(),
	warning: z.string().optional(),
});

describe("MCP expense drafts and split presets", () => {
	let bindings: TestBindings;
	const clients: Client[] = [];

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		await insertTestHousehold(bindings.database, CABIN, "Cabaña", "cabin-");
		await bindings.database.batch([
			...["alvaro", "camila", "trinidad"].map((id) =>
				prepareTestAccount(bindings.database, { id }),
			),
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
	});
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.close()));
		await bindings.dispose();
	});

	async function connect(
		userId: string,
		scopes: OAuthScope[] = ALL,
		householdId = HOME,
		/** What the person accepted. A refresh can leave the access token with fewer scopes. */
		consented = scopes,
	) {
		const registered = (
			await createOAuthClient({
				clientSecretHash: null,
				grantTypes: ["authorization_code"],
				name: "SDK",
				redirectUris: ["https://client.example/callback"],
				responseTypes: ["code"],
				tokenEndpointAuthMethod: "none",
			})
		).unwrap();
		const grant = (
			await createGrantAndAuthorizationCode({
				clientId: registered.id,
				codeChallenge: "a".repeat(43),
				codeHash: await sha256Base64Url(crypto.randomUUID()),
				householdId,
				redirectUri: registered.redirectUris[0],
				resource: origin,
				scopes: consented,
				userId,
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
				userId,
			})
		).unwrap();
		const client = new Client({ name: "drafts-sdk", version: "1" });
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

	async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
		const result = await client.callTool({ arguments: args, name });
		expect(result.isError, JSON.stringify(result)).not.toBe(true);
		return result.structuredContent as Record<string, unknown>;
	}

	async function fail(client: Client, name: string, args: Record<string, unknown> = {}) {
		const result = await client.callTool({ arguments: args, name });
		expect(result.isError, JSON.stringify(result)).toBe(true);
		return result.structuredContent as Record<string, unknown> & { code: string };
	}

	async function create(client: Client, content: Record<string, unknown> = COMPLETE) {
		const created = await call(client, "create_expense_draft", {
			content,
			idempotencyKey: crypto.randomUUID(),
		});
		return DraftResult.parse(created).draft;
	}

	const countExpenses = () =>
		bindings.database.prepare("SELECT COUNT(*) AS total FROM expenses").first<number>("total");

	it("returns product details, and keeps them and their line when a client sends neither", async () => {
		const camila = await connect("camila");
		const product = { brand: "Colún", quantityMilli: 345, quantityUnit: "kg" };
		const line = { label: "Queso", netAmountMinor: 10_000 };
		const created = await create(camila, {
			...COMPLETE,
			itemization: { items: [{ ...line, product }] },
		});
		const [stored] = created.content.itemization!.items;
		expect(stored.product).toEqual(product);
		const updated = DraftResult.parse(
			await call(camila, "update_expense_draft", {
				content: { itemization: { items: [line] } },
				draftId: created.id,
				version: created.version,
			}),
		).draft;
		expect(updated.content.itemization!.items).toEqual([stored]);
	});

	it("publishes the previewed offers, charges, people, and file exactly once", async () => {
		const camila = await connect("camila");
		const created = DraftResult.parse(
			await call(camila, "create_expense_draft", {
				content: { name: "Supermercado", sendEmailNotifications: false },
				idempotencyKey: "supermercado",
				receiptInline,
			}),
		);
		expect(created.warning).toBeUndefined();
		expect(created.draft).toMatchObject({
			receipt: { filename: "boleta.png" },
			status: "open",
			visibility: "private",
		});
		expect(created.review).toMatchObject({ ready: false, shares: [] });
		expect(created.review!.issues.map(({ path }) => path)).toEqual(
			expect.arrayContaining(["amountMinor", "kindId", "paidByParticipantId", "participantIds"]),
		);

		const updated = DraftResult.parse(
			await call(camila, "update_expense_draft", {
				content: {
					...COMPLETE,
					amountMinor: 6_700,
					initialPaidParticipantIds: [TRINIDAD],
					itemization: {
						discountMinor: 300,
						items: [
							{
								label: "Café",
								lineDiscountMinor: 500,
								netAmountMinor: 2_000,
								originalAmountMinor: 2_500,
							},
							{ label: "Queso", netAmountMinor: 4_000, participantIds: [CAMILA] },
							{ label: "Despacho", netAmountMinor: 1_000, type: "charge" },
						],
					},
					name: "Supermercado",
				},
				draftId: created.draft.id,
				version: created.draft.version,
			}),
		);
		expect(updated.review).toMatchObject({ issues: [], ready: true });
		expect(updated.review!.shares.reduce((sum, share) => sum + share.shareAmountMinor, 0)).toBe(
			6_700,
		);
		expect(await countExpenses()).toBe(0);

		// Two connections publish the reviewed version at the same time.
		const shared = DraftResult.parse(
			await call(camila, "update_expense_draft", {
				draftId: created.draft.id,
				version: updated.draft.version,
				visibility: "household",
			}),
		).draft;
		const trinidad = await connect("trinidad");
		const reviewed = { draftId: shared.id, version: shared.version };
		const results = await Promise.all(
			[camila, trinidad].map((client) => call(client, "publish_expense_draft", reviewed)),
		);
		expect(results.map(({ replayed }) => replayed).sort()).toEqual([false, true]);
		expect(results[0].expenseId).toBe(results[1].expenseId);
		expect(results.find(({ replayed }) => !replayed)).toMatchObject({ notification: "skipped" });

		const retried = await call(camila, "publish_expense_draft", reviewed);
		expect(retried).toMatchObject({ expenseId: results[0].expenseId, replayed: true });
		expect(await countExpenses()).toBe(1);
		const expense = ExpenseSchema.parse(retried.expense);
		expect(expense).toMatchObject({
			hasReceipt: true,
			itemization: {
				discountMinor: 300,
				items: [
					{ label: "Café", lineDiscountMinor: 500, originalAmountMinor: 2_500 },
					{ label: "Queso", participantIds: [CAMILA] },
					{ discountMinor: 0, label: "Despacho", type: "charge" },
				],
			},
		});
		expect(
			expense.shares.map(({ participant, shareAmountMinor, status }) => ({
				participant,
				shareAmountMinor,
				status,
			})),
		).toEqual(updated.review!.shares);

		const other = { ...reviewed, version: shared.version + 3 };
		expect(await fail(camila, "publish_expense_draft", other)).toMatchObject({
			code: "DRAFT_ALREADY_PUBLISHED",
			expenseId: expense.id,
		});
		expect(await call(camila, "get_expense_draft", { draftId: shared.id })).toMatchObject({
			draft: { canDiscard: false, publishedExpenseId: expense.id, status: "published" },
			review: null,
		});
		expect(await call(camila, "list_expense_drafts")).toMatchObject({ drafts: [], total: 0 });
	});

	it("keeps drafts private until shared, inside the granted household, and while a member", async () => {
		const camila = await connect("camila");
		const [alvaro, trinidad, cabin] = await Promise.all([
			connect("alvaro"),
			connect("trinidad"),
			connect("camila", ALL, CABIN),
		]);
		const draft = await create(camila);
		const target = { draftId: draft.id, version: draft.version };
		// Not the household's admin, nor the author's own connection to another household.
		for (const client of [alvaro, cabin]) {
			expect(await call(client, "list_expense_drafts")).toMatchObject({ drafts: [], total: 0 });
			for (const [name, args] of [
				["get_expense_draft", { draftId: draft.id }],
				["update_expense_draft", { ...target, content: { name: "Ajeno" } }],
				["update_expense_draft", { ...target, receiptInline }],
				["update_expense_draft", { ...target, visibility: "household" }],
				["discard_expense_draft", target],
				["publish_expense_draft", target],
			] as const) {
				const refused = await fail(client, name, args);
				expect(Object.keys(refused).sort(), name).toEqual(["code", "message"]);
				expect(refused.code, name).toBe("DRAFT_NOT_FOUND");
			}
		}
		// References cannot cross households either.
		expect(
			await fail(cabin, "create_expense_draft", { content: COMPLETE, idempotencyKey: "cruce" }),
		).toMatchObject({
			code: "VALIDATION_ERROR",
			issues: expect.arrayContaining([
				expect.objectContaining({ path: "participantIds" }),
				expect.objectContaining({ path: "kindId" }),
			]),
		});

		// Sharing and editing at once takes one version.
		const shared = DraftResult.parse(
			await call(camila, "update_expense_draft", {
				...target,
				content: { name: "Feria del sábado" },
				visibility: "household",
			}),
		).draft;
		expect(shared).toMatchObject({ version: draft.version + 1, visibility: "household" });
		expect(await call(cabin, "list_expense_drafts")).toMatchObject({ total: 0 });
		expect(await call(trinidad, "list_expense_drafts")).toMatchObject({
			drafts: [{ id: draft.id, isCreator: false, name: "Feria del sábado" }],
			household: { id: HOME },
		});
		const current = { draftId: draft.id, version: shared.version };
		// A member can edit a shared draft, but not decide who sees it or discard it.
		for (const [name, args] of [
			["update_expense_draft", { ...current, content: { name: "No" }, visibility: "private" }],
			["discard_expense_draft", current],
		] as const)
			expect((await fail(trinidad, name, args)).code, name).toBe("FORBIDDEN");
		expect(await call(trinidad, "get_expense_draft", { draftId: draft.id })).toMatchObject({
			draft: { canDiscard: false, content: { name: "Feria del sábado" }, version: shared.version },
		});

		// Leaving the household ends this connection. The one to the other household continues.
		(await endHouseholdMembership(HOME, "camila")).unwrap();
		await expect(
			camila.callTool({ arguments: { draftId: draft.id }, name: "get_expense_draft" }),
		).rejects.toThrow();
		expect(await call(cabin, "list_expense_drafts")).toMatchObject({ household: { id: CABIN } });
		const blocked = DraftResult.parse(
			await call(alvaro, "get_expense_draft", { draftId: draft.id }),
		);
		expect(blocked.review).toMatchObject({
			issues: [{ message: expect.stringContaining("Camila"), path: "participantIds" }],
			ready: false,
		});
		expect((await fail(alvaro, "publish_expense_draft", current)).code).toBe("VALIDATION_ERROR");
		expect(await call(alvaro, "discard_expense_draft", current)).toEqual({
			discarded: true,
			draftId: draft.id,
		});
		expect(await call(alvaro, "discard_expense_draft", current)).toMatchObject({ discarded: true });
		expect(await countExpenses()).toBe(0);
	});

	it("gives earlier connections nothing new and keeps each permission separate", async () => {
		const author = await connect("camila");
		const draft = await create(author);
		const target = { draftId: draft.id, version: draft.version };
		const requests: Record<string, Record<string, unknown>> = {
			create_expense_draft: { content: {}, idempotencyKey: "sin-permiso" },
			discard_expense_draft: target,
			get_expense_draft: { draftId: draft.id },
			list_expense_drafts: {},
			publish_expense_draft: target,
			update_expense_draft: { ...target, content: { name: "No" } },
		};
		const challenge = async (client: Client, name: string) => {
			const result = await client.callTool({ arguments: requests[name] ?? {}, name });
			expect(result.structuredContent, name).toEqual({
				code: "INSUFFICIENT_SCOPE",
				message: expect.any(String),
			});
			return String((result._meta?.["mcp/www_authenticate"] as string[])[0]);
		};

		// Every scope that existed before this version, as a connection approved back then holds.
		const earlier = await connect("camila", [
			"expenses:read",
			"expenses:write",
			"offline_access",
			"reimbursements:write",
		]);
		for (const name of Object.keys(requests))
			expect(await challenge(earlier, name), name).toContain('error="insufficient_scope"');
		// Following the challenge keeps what the connection could already do.
		expect(await challenge(earlier, "publish_expense_draft")).toContain(
			'scope="drafts:read drafts:write expenses:read expenses:write offline_access reimbursements:write"',
		);
		expect(await call(earlier, "get_expense_reference_data")).toMatchObject({
			capabilities: { canPublishDrafts: false, canReadDrafts: false, canWriteDrafts: false },
		});

		const reader = await connect("camila", ["drafts:read"]);
		expect(await call(reader, "list_expense_drafts")).toMatchObject({ total: 1 });
		expect(await call(reader, "get_expense_draft", { draftId: draft.id })).toMatchObject({
			draft: { canDiscard: false },
		});
		expect(draft.canDiscard).toBe(true);
		for (const name of [
			"create_expense_draft",
			"discard_expense_draft",
			"publish_expense_draft",
			"update_expense_draft",
		])
			await challenge(reader, name);

		const writer = await connect("camila", DRAFTS);
		await call(writer, "update_expense_draft", requests.update_expense_draft);
		expect(await challenge(writer, "publish_expense_draft")).toContain("expenses:write");
		// Tools older than drafts must not drop draft access either, nor the renewal of the connection.
		const persistent = await connect("camila", [...DRAFTS, "offline_access"]);
		// This token was refreshed for fewer scopes than the person accepted.
		const narrowed = await connect("camila", ["expenses:write"], HOME, [
			...DRAFTS,
			"expenses:write",
			"offline_access",
		]);
		for (const name of ["get_expense_reference_data", "list_split_presets", "get_my_balance"]) {
			expect(await challenge(persistent, name), name).toContain(
				'scope="drafts:read drafts:write expenses:read offline_access"',
			);
			expect(await challenge(narrowed, name), name).toContain(
				'scope="drafts:read drafts:write expenses:read expenses:write offline_access"',
			);
		}
		expect(await countExpenses()).toBe(0);
	});

	it("stops similar purchases until the user confirms them, without leaking them", async () => {
		const camila = await connect("camila");
		const publish = async (client: Client) => {
			const { id, version } = await create(client);
			return { draftId: id, version };
		};
		const first = await call(camila, "publish_expense_draft", await publish(camila));

		const repeated = await publish(camila);
		const match = { confidence: "medium", expenseId: first.expenseId, name: "Feria" };
		expect(await call(camila, "get_expense_draft", { draftId: repeated.draftId })).toMatchObject({
			possibleDuplicates: [match],
			review: { ready: true },
		});
		const stopped = await fail(camila, "publish_expense_draft", repeated);
		expect(stopped).toMatchObject({
			code: "POSSIBLE_DUPLICATE",
			duplicates: [match],
		});
		const [{ expenseId, reason, version, currency }] = z
			.array(DraftDuplicateSchema)
			.parse(stopped.duplicates);
		expect(currency).toBe("CLP");
		const acknowledgedDuplicates = [{ expenseId, reason, version }];
		expect(await countExpenses()).toBe(1);

		// Drafts and expense creation do not include reading other expenses.
		const blind = await connect("camila", [...DRAFTS, "expenses:write"]);
		const detail = await call(blind, "get_expense_draft", { draftId: repeated.draftId });
		expect(detail).not.toHaveProperty("possibleDuplicates");
		const hidden = await blind.callTool({ arguments: repeated, name: "publish_expense_draft" });
		expect(hidden.structuredContent).toEqual({
			code: "POSSIBLE_DUPLICATE",
			message: expect.any(String),
			reviewUrl: expect.stringContaining(repeated.draftId),
		});
		expect(JSON.stringify(hidden)).not.toContain(String(first.expenseId));

		const confirmed = { ...repeated, acknowledgedDuplicates };
		const second = await call(blind, "publish_expense_draft", confirmed);
		expect(second).toMatchObject({ replayed: false });
		expect(second).not.toHaveProperty("expense");
		// A retry gets its own expense back instead of finding it as a duplicate.
		expect(await call(camila, "publish_expense_draft", repeated)).toMatchObject({
			expenseId: second.expenseId,
			replayed: true,
		});

		// Confirming one match says nothing about another recorded since.
		const third = { ...(await publish(camila)), acknowledgedDuplicates };
		expect(await fail(camila, "publish_expense_draft", third)).toMatchObject({
			code: "POSSIBLE_DUPLICATE",
			duplicates: [{ expenseId: second.expenseId }],
		});
		expect(await countExpenses()).toBe(2);
	});

	it("recovers retries and reports stale edits with the current draft", async () => {
		const camila = await connect("camila");
		const request = { content: { name: "Feria" }, idempotencyKey: "feria" };
		const failed = DraftResult.parse(
			await call(camila, "create_expense_draft", {
				...request,
				receiptInline: { ...receiptInline, base64: btoa("no es una imagen") },
			}),
		);
		expect(failed.warning).toBeDefined();
		expect(failed.draft.receipt).toBeNull();
		const recovered = await call(camila, "create_expense_draft", { ...request, receiptInline });
		expect(recovered).toMatchObject({
			draft: { id: failed.draft.id, receipt: { filename: "boleta.png" }, version: 2 },
			replayed: true,
		});
		expect(
			await fail(camila, "create_expense_draft", { ...request, content: { name: "Otra" } }),
		).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", draft: { id: failed.draft.id } });

		const target = { draftId: failed.draft.id, version: 2 };
		// Even an identical stale request needs review. The returned draft must
		// include the original line ID so the caller can reconcile a lost response.
		const edit = {
			...target,
			content: { itemization: { items: [{ label: "Pan", netAmountMinor: 1_000 }] } },
		};
		const saved = DraftResult.parse(await call(camila, "update_expense_draft", edit)).draft;
		expect(saved.content.itemization?.items[0].id).toBeTruthy();
		const retry = await fail(camila, "update_expense_draft", edit);
		expect(retry.code).toBe("DRAFT_VERSION_CONFLICT");
		expect(retry.draft).toEqual(saved);
		for (const stale of [
			await fail(camila, "publish_expense_draft", target),
			await fail(camila, "update_expense_draft", { ...target, content: { name: "Tarde" } }),
			await fail(camila, "update_expense_draft", { ...target, receiptInline }),
			await fail(camila, "update_expense_draft", { ...target, removeReceipt: true }),
			await fail(camila, "discard_expense_draft", target),
		])
			expect(stale).toMatchObject({
				code: "DRAFT_VERSION_CONFLICT",
				draft: { content: { name: "Feria" }, version: saved.version },
			});

		const latest = { ...target, version: saved.version };
		for (const args of [
			latest,
			{ ...latest, content: { name: "Mixto" }, receiptInline },
			{ ...latest, receiptInline, removeReceipt: true },
		])
			expect((await fail(camila, "update_expense_draft", args)).code).toBe("VALIDATION_ERROR");
		const unreadable = { ...receiptInline, base64: btoa("no es una imagen") };
		expect(
			(await fail(camila, "update_expense_draft", { ...latest, receiptInline: unreadable })).code,
		).toBe("INVALID_FILE");
		expect(
			await call(camila, "update_expense_draft", { ...latest, removeReceipt: true }),
		).toMatchObject({ draft: { receipt: null, version: saved.version + 1 } });
		expect((await state.receipts!.list()).objects).toEqual([]);
	});

	describe("when the draft moves while its first receipt is being stored", () => {
		const request = { content: { name: "Feria" }, idempotencyKey: "feria", receiptInline };

		/** Runs `before` each time a file is about to be stored. */
		function onUpload(before: () => Promise<unknown> | undefined) {
			const receipts = bindings.receipts;
			state.receipts = new Proxy(receipts, {
				get(target, property) {
					if (property !== "put") {
						const value = Reflect.get(target, property) as unknown;
						return typeof value === "function" ? value.bind(target) : value;
					}
					return async (...args: Parameters<R2Bucket["put"]>) => {
						await before();
						return target.put(...args);
					};
				},
			});
		}

		it("answers the same request sent twice at once with the one stored receipt", async () => {
			const clients = [await connect("camila"), await connect("camila")];
			// Both uploads wait for each other, so both requests saw the new draft without a file.
			const both = Promise.withResolvers<void>();
			let uploads = 0;
			onUpload(() => {
				if (++uploads === 2) both.resolve();
				return both.promise;
			});
			const results = await Promise.all(
				clients.map((client) => call(client, "create_expense_draft", request)),
			);
			expect(results.map(({ replayed }) => replayed).sort()).toEqual([false, true]);
			for (const result of results) {
				expect(result).not.toHaveProperty("warning");
				expect(result).toMatchObject({
					draft: { receipt: { filename: "boleta.png" }, version: 2 },
				});
			}
			expect((await bindings.receipts.list()).objects).toHaveLength(1);
		});

		it("returns the current draft, and says when it still lacks the receipt", async () => {
			const camila = await connect("camila");
			const other = await connect("camila");
			const current = async () => {
				const { drafts } = z
					.object({ drafts: z.array(z.object({ id: z.string() })) })
					.parse(await call(other, "list_expense_drafts"));
				return { draftId: drafts[0].id, version: 1 };
			};
			onUpload(async () =>
				call(other, "update_expense_draft", {
					...(await current()),
					content: { name: "Feria del sábado" },
					visibility: "household",
				}),
			);
			const result = await camila.callTool({ name: "create_expense_draft", arguments: request });
			expect(result.content).toContainEqual(
				expect.objectContaining({ text: expect.stringContaining("compartido") }),
			);
			const edited = DraftResult.parse(result.structuredContent);
			expect(result.content).toContainEqual(
				expect.objectContaining({
					text: expect.stringContaining(edited.draft.reviewUrl),
				}),
			);
			expect(result.content).toContainEqual(
				expect.objectContaining({
					text: expect.stringContaining(edited.warning!),
				}),
			);
			expect(edited).toMatchObject({
				draft: {
					content: { name: "Feria del sábado" },
					visibility: "household",
					receipt: null,
					version: 2,
				},
				warning: expect.stringContaining("update_expense_draft"),
			});
			// A retry says so too, and never adds the file to what someone has changed.
			state.receipts = bindings.receipts;
			expect(DraftResult.parse(await call(camila, "create_expense_draft", request))).toEqual(
				edited,
			);
			const target = { draftId: edited.draft.id, version: 2 };
			const another = { ...receiptInline, filename: "otra.png" };
			await call(camila, "update_expense_draft", { ...target, receiptInline: another });
			expect(await call(camila, "create_expense_draft", request)).toMatchObject({
				draft: { receipt: { filename: "otra.png" }, version: 3 },
				warning: expect.stringContaining("otra.png"),
			});

			await call(camila, "discard_expense_draft", { ...target, version: 3 });
			onUpload(async () => call(other, "discard_expense_draft", await current()));
			const closed = await call(camila, "create_expense_draft", {
				...request,
				idempotencyKey: "feria-2",
			});
			expect(closed).toMatchObject({ draft: { status: "discarded" }, review: null });
			expect(closed).not.toHaveProperty("warning");
		});

		it("does not assume a matching filename or an unnamed descriptor identifies a replaced receipt", async () => {
			const camila = await connect("camila");
			const { draft } = DraftResult.parse(await call(camila, "create_expense_draft", request));
			const other = { ...receiptInline, base64: btoa(atob(PNG_BASE64) + "otra") };
			await call(camila, "update_expense_draft", {
				draftId: draft.id,
				version: draft.version,
				receiptInline: other,
			});
			const unnamed = { file_id: "receipt", download_url: "https://example.invalid/boleta" };
			const sameSize = { ...receiptInline, base64: btoa(atob(PNG_BASE64) + "casa") };
			const conflict = await fail(camila, "update_expense_draft", {
				draftId: draft.id,
				version: draft.version,
				receiptInline: sameSize,
			});
			expect(conflict).toMatchObject({
				code: "DRAFT_VERSION_CONFLICT",
				draft: { reviewUrl: draft.reviewUrl, version: draft.version + 1 },
				message: expect.stringMatching(/no .*confirmar.*draft\.reviewUrl/i),
			});
			for (const file of [{ receiptInline }, { receiptInline: sameSize }, { receipt: unnamed }]) {
				const replay = await call(camila, "create_expense_draft", {
					content: request.content,
					idempotencyKey: request.idempotencyKey,
					...file,
				});
				expect(replay).toMatchObject({
					replayed: true,
					draft: {
						id: draft.id,
						receipt: { filename: "boleta.png", sizeBytes: atob(other.base64).length },
						version: draft.version + 1,
					},
					warning: expect.stringContaining("Revisa el recibo"),
				});
			}
			expect((await bindings.receipts.list()).objects).toHaveLength(1);
		});

		it("tells a storage failure from an unreadable file", async () => {
			const camila = await connect("camila");
			onUpload(() => Promise.reject(new Error("R2 is down")));
			const failed = DraftResult.parse(await call(camila, "create_expense_draft", request));
			expect(failed.draft).toMatchObject({ receipt: null, version: 1 });
			expect(failed.warning).toMatch(/no pudimos confirmar.*misma clave/i);
			expect(failed.warning).not.toContain("JPG");

			// The answer to the write is lost after it was committed.
			let uploading = false;
			let lostResponse = false;
			state.database = new Proxy(bindings.database, {
				get(target, property) {
					const value = Reflect.get(target, property) as unknown;
					if (property !== "batch") return typeof value === "function" ? value.bind(target) : value;
					return async (statements: D1PreparedStatement[]) => {
						const result = await target.batch(statements);
						if (!uploading || lostResponse) return result;
						lostResponse = true;
						throw new Error("The answer was lost.");
					};
				},
			});
			onUpload(() => {
				uploading = true;
				return undefined;
			});
			const stored = await call(camila, "create_expense_draft", request);
			expect(lostResponse).toBe(true);
			expect((await bindings.receipts.list()).objects).toHaveLength(1);
			expect(stored).toMatchObject({ draft: { receipt: { filename: "boleta.png" }, version: 2 } });
			expect(stored).not.toHaveProperty("warning");
		});
	});

	it("asks before carrying a payment from an unfinished discounted receipt to the final split", async () => {
		const camila = await connect("camila");
		const receipt = (people: string[]) => ({
			discountMinor: 1_000,
			items: [
				{ label: "Pan", netAmountMinor: 6_000 },
				{ label: "Té", netAmountMinor: 4_000, participantIds: people },
			],
		});
		const marked = { initialPaidParticipantIds: [CAMILA] };
		const draft = await create(camila, {
			...COMPLETE,
			...marked,
			amountMinor: 9_000,
			participantIds: [ALVARO, CAMILA],
			paidByParticipantId: ALVARO,
			itemization: receipt([]),
		});
		const target = { draftId: draft.id, version: draft.version };
		const finished = { itemization: receipt([ALVARO]) };
		expect(
			await fail(camila, "update_expense_draft", { ...target, content: finished }),
		).toMatchObject({ code: "PAYMENT_CONFIRMATION_REQUIRED" });
		const confirmed = DraftResult.parse(
			await call(camila, "update_expense_draft", {
				...target,
				content: { ...finished, ...marked },
			}),
		);
		expect(confirmed.review?.ready).toBe(true);
		expect(confirmed.review?.shares.find((part) => part.participant.id === CAMILA)).toMatchObject({
			shareAmountMinor: 2_700,
			status: "paid",
		});
	});

	it("asks again about a payment when the lines give that person another part", async () => {
		const camila = await connect("camila");
		// A change of payer still needs to identify both people when they have the same name.
		await bindings.database
			.prepare("UPDATE participants SET name = 'Alvaro' WHERE id = ?")
			.bind(TRINIDAD)
			.run();
		const line = (id: string, netAmountMinor: number | null, participantIds: string[]) => ({
			id,
			label: id,
			netAmountMinor,
			participantIds,
		});
		const receipt = (camilaPays: number | null) => ({
			items: [
				line("pan", camilaPays, [CAMILA]),
				line("queso", 1_000, [TRINIDAD]),
				line("carne", 9_000 - (camilaPays ?? 0), [ALVARO]),
			],
		});
		const marked = { initialPaidParticipantIds: [CAMILA, TRINIDAD] };
		const created = await create(camila, {
			...COMPLETE,
			...marked,
			itemization: receipt(2_000),
		});
		const target = { draftId: created.id, version: created.version };
		const before = await call(camila, "get_expense_draft", { draftId: created.id });

		const refused = async (content: Record<string, unknown>) => {
			const error = await fail(camila, "update_expense_draft", { ...target, content });
			expect(error).toMatchObject({
				code: "PAYMENT_CONFIRMATION_REQUIRED",
				draft: { id: created.id, version: target.version },
			});
			return (error.issues as { message: string; path: string }[]).map(({ message, path }) => {
				expect(path).toBe("initialPaidParticipantIds");
				return message;
			});
		};
		// Only Camila's part changes, so only that payment is in doubt.
		expect(await refused({ itemization: receipt(8_000) })).toEqual([
			expect.stringMatching(/Camila.*\$2\.000.*\$8\.000/),
		]);
		expect(await refused({ itemization: receipt(null) })).toHaveLength(2);
		expect(await refused({ paidByParticipantId: TRINIDAD })).toEqual([
			expect.stringMatching(/Camila.*Alvaro \(1\).*Alvaro \(2\)/),
			expect.stringContaining("Alvaro (2)"),
		]);
		for (const [amount, guidance] of [
			[3_600, /\$3\.600.*Confirma/],
			[null, /no se puede calcular/],
			[0, /\$0.*Quita su marca/],
		] as const) {
			const next = receipt(amount);
			if (amount === 0) next.items.shift();
			const [message, payer] = await refused({ paidByParticipantId: TRINIDAD, itemization: next });
			expect(message).toMatch(/Camila.*\$2\.000.*Alvaro \(1\).*Alvaro \(2\)/);
			expect(message).toMatch(guidance);
			expect(payer).toMatch(/Alvaro \(2\).*Quita su marca/);
		}
		// Leaving the lines splits the total equally.
		expect(await refused({ itemization: null })).toHaveLength(2);
		expect(await call(camila, "get_expense_draft", { draftId: created.id })).toEqual(before);

		const update = async (content: Record<string, unknown>) => {
			const { draft, review } = DraftResult.parse(
				await call(camila, "update_expense_draft", { ...target, content }),
			);
			target.version = draft.version;
			return { paid: draft.content.initialPaidParticipantIds, shares: review!.shares };
		};
		// Changes that leave every marked part as it was do not ask.
		const renamed = receipt(2_000);
		renamed.items[0].label = "Pan amasado";
		expect((await update({ itemization: renamed, name: "Almacén" })).paid).toEqual(
			marked.initialPaidParticipantIds,
		);
		const confirmed = await update({ ...marked, itemization: receipt(8_000) });
		expect(confirmed.shares).toContainEqual(
			expect.objectContaining({ shareAmountMinor: 8_000, status: "paid" }),
		);
		expect((await update({ initialPaidParticipantIds: [], itemization: null })).paid).toEqual([]);

		// Without lines on either side, a new total keeps the marks, as it always has.
		await update({ initialPaidParticipantIds: [CAMILA] });
		expect((await update({ amountMinor: 30_000 })).paid).toEqual([CAMILA]);
		// Adding lines decides the parts again.
		expect(await refused({ amountMinor: 10_000, itemization: receipt(2_000) })).toEqual([
			expect.stringMatching(/Camila.*\$10\.000.*\$2\.000/),
		]);
		expect(await countExpenses()).toBe(0);
	});

	it("suggests a household's presets and calculates shares that a draft can copy", async () => {
		// A namesake outside the preset still counts in the editor's numbering.
		await bindings.database
			.prepare("UPDATE participants SET name = 'Trinidad' WHERE id = ?")
			.bind(CAMILA)
			.run();
		const admin = { householdId: HOME, participantId: ALVARO, userId: "alvaro" };
		const preset = (
			await changeSplitPreset(admin, {
				action: "create",
				input: {
					defaults: { kindId: "kind-water" },
					members: [
						{ participantId: ALVARO, value: 2 },
						{ participantId: TRINIDAD, value: 1 },
					],
					method: "weight",
					name: "Agua",
				},
			})
		).unwrap()!;
		const camila = await connect("camila");
		const query = { amountMinor: 1_000, kindId: "kind-water" };
		const listed = await call(camila, "list_split_presets", query);
		expect(listed).toMatchObject({
			household: { id: HOME },
			presets: [
				{
					available: true,
					id: preset.id,
					members: [
						{ name: "Alvaro", value: 2 },
						{ name: "Trinidad (2)", participantId: TRINIDAD, value: 1 },
					],
					version: 1,
				},
			],
			suggestion: { presetId: preset.id, reason: "Categoría" },
		});
		const { allocation } = z.object({ presets: z.array(PresetSchema) }).parse(listed).presets[0];
		const content = { ...COMPLETE, ...allocation, amountMinor: 1_000, kindId: "kind-water" };
		const draft = await create(camila, content);
		const { review } = DraftResult.parse(
			await call(camila, "get_expense_draft", { draftId: draft.id }),
		);
		expect(review!.shares.map((share) => share.shareAmountMinor)).toEqual([667, 333]);

		expect(await call(camila, "list_split_presets")).toMatchObject({ suggestion: null });
		const cabin = await connect("camila", ALL, CABIN);
		expect(await call(cabin, "list_split_presets", query)).toMatchObject({
			household: { id: CABIN },
			presets: [],
			suggestion: null,
		});
		(await endHouseholdMembership(HOME, "trinidad")).unwrap();
		const former = await call(camila, "list_split_presets", query);
		expect(former).toMatchObject({
			presets: [
				{
					allocationError: expect.stringContaining("Trinidad"),
					available: false,
					members: [
						{ name: "Alvaro" },
						{ name: "Trinidad (ya no está en la casa)", participantId: TRINIDAD },
					],
				},
			],
		});
		expect(former).not.toHaveProperty("presets.0.allocation");
	});

	it("returns review links that open the draft's household after signing in", async () => {
		const draft = await create(await connect("camila"));
		// Next may normalize the request URL to a different loopback host in a compiled Worker.
		const open = (cookie: string) =>
			openHousehold(
				new Request(draft.reviewUrl.replace(origin, "https://localhost"), {
					headers: { cookie, host: new URL(origin).host },
				}),
			);
		(auth as unknown as Mock).mockResolvedValue(null);
		const login = new URL((await open("")).headers.get("location")!);
		expect(login.origin).toBe(origin);
		expect(login.pathname).toBe("/login");
		expect(login.searchParams.get("callbackUrl")).toContain(encodeURIComponent(draft.id));

		(auth as unknown as Mock).mockResolvedValue({ user: { id: "camila" } });
		const opened = await open(`depto-household=${CABIN}`);
		expect(opened.headers.get("location")).toBe(`${origin}/expenses/drafts/${draft.id}`);
		expect(opened.headers.get("set-cookie")).toContain(`depto-household=${HOME}`);
	});
});
