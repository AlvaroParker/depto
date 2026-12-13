import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { DELETE as removeMemberRoute } from "@/app/api/admin/users/[id]/route";
import { PUT as setRoleRoute } from "@/app/api/admin/users/[id]/role/route";
import { GET as listKindsRoute } from "@/app/api/admin/expense-kinds/route";
import { POST as createInformationRoute } from "@/app/api/household-information/route";
import { GET as listExpensesRoute, POST as createExpenseRoute } from "@/app/api/expenses/route";
import { GET as getExpenseRoute, PATCH as updateExpenseRoute } from "@/app/api/expenses/[id]/route";
import { GET as getReceiptRoute } from "@/app/api/expenses/[id]/receipt/route";
import { GET as getProofRoute } from "@/app/api/expense-shares/[id]/proof/route";
import { PATCH as setShareStatusRoute } from "@/app/api/expense-shares/[id]/status/route";
import { PUT as selectHouseholdRoute } from "@/app/api/households/current/route";
import { PATCH as renameHouseholdRoute } from "@/app/api/admin/household/route";
import { POST as acceptRoute } from "@/app/api/invitations/accept/route";
import { POST as mcpRoute } from "@/app/mcp/route";
import { createExpense, findExpenseById, listExpenses } from "@/lib/db/expenses";
import { getExpenseReport } from "@/lib/db/expense-reports";
import { getExpenseHistory } from "@/lib/db/expense-history";
import {
	createHouseholdInformation,
	listHouseholdInformation,
} from "@/lib/db/household-information";
import { searchExpenseItems } from "@/lib/db/expense-item-search";
import { configureExpectation, listExpectedExpenses } from "@/lib/db/expected-expenses";
import {
	acceptInvitation,
	createHouseholdInvitation,
	endHouseholdMembership,
	removeHouseholdMember,
	listActiveMemberships,
	previewInvitation,
	registerWithInvitation,
	renameHousehold,
	setHouseholdMemberRole,
} from "@/lib/db/households";
import {
	createGrantAndAuthorizationCode,
	createOAuthClient,
	findAccessTokenPrincipal,
	findAuthorizationCode,
	insertAccessAndRefreshTokens,
} from "@/lib/db/oauth";
import { changeOwnPassword, updateOwnProfile } from "@/lib/db/users";
import { HouseholdInformationInputSchema } from "@/lib/types/household-information";
import { hashPassword } from "@/lib/util/password";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { createIdempotentExpenseForActor } from "@/lib/services/expenses";
import { attachPaymentProofToShare } from "@/lib/services/files";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import type { ExpenseCreateInput, ExpenseDetail } from "@/lib/types/expense";
import type { OAuthScope } from "@/lib/types/oauth";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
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

const origin = "https://expenses.example";
const HOME = TEST_HOUSEHOLD_ID;
const CABIN = "household_cabin";
// Ana is an admin at home and a member at the cabin; Bruno lives only at home; Carla runs the cabin.
const ACCOUNTS = {
	ana: { displayName: "Ana", home: "participant_alvaro", cabin: "cabin_ana" },
	bruno: { displayName: "Bruno", home: "participant_camila" },
	carla: { displayName: "Carla", cabin: "cabin_carla" },
} as const;

type AccountName = keyof typeof ACCOUNTS;

function signIn(name: AccountName) {
	(auth as unknown as Mock).mockResolvedValue({
		expires: "2099-01-01T00:00:00.000Z",
		user: { displayName: ACCOUNTS[name].displayName, id: name, username: name },
	});
}

function request(path: string, householdId: string, init: RequestInit = {}) {
	return new Request(`${origin}${path}`, {
		...init,
		headers: {
			"content-type": "application/json",
			cookie: `depto-household=${householdId}`,
			...init.headers,
		},
	});
}

const params = <T>(value: T) => ({ params: Promise.resolve(value) });

function expenseInput(overrides: Partial<ExpenseCreateInput> = {}): ExpenseCreateInput {
	return {
		amountMinor: 9000,
		currency: "CLP",
		expenseDate: "2026-11-05",
		kindId: "kind-groceries",
		name: "Supermercado",
		paidByParticipantId: ACCOUNTS.ana.home,
		participantIds: [ACCOUNTS.ana.home, ACCOUNTS.bruno.home],
		sendEmailNotifications: false,
		...overrides,
	};
}

async function cabinExpense(database: D1Database): Promise<ExpenseDetail> {
	const created = await createExpense(
		CABIN,
		expenseInput({
			itemization: {
				items: [{ id: "item-1", label: "Leña seca", netAmountMinor: 4000 }],
			},
			kindId: "cabin-kind-other",
			name: "Leña",
			amountMinor: 4000,
			paidByParticipantId: ACCOUNTS.carla.cabin,
			participantIds: [ACCOUNTS.carla.cabin, ACCOUNTS.ana.cabin],
		}),
		"carla",
		database,
	);
	if (created.err) throw created.val.cause;
	return created.val;
}

describe("households, memberships, and roles", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		await insertTestHousehold(database, CABIN, "Cabaña", "cabin-");
		await database.batch([
			prepareTestAccount(database, {
				displayName: "Ana",
				email: "ana@example.com",
				id: "ana",
			}),
			prepareTestAccount(database, {
				displayName: "Bruno",
				email: "bruno@example.com",
				id: "bruno",
			}),
			prepareTestAccount(database, {
				displayName: "Carla",
				email: "carla@example.com",
				id: "carla",
			}),
			prepareTestMembership(database, {
				participantId: ACCOUNTS.ana.home,
				role: "admin",
				userId: "ana",
			}),
			prepareTestMembership(database, {
				participantId: ACCOUNTS.bruno.home,
				role: "member",
				userId: "bruno",
			}),
			prepareTestMembership(database, {
				householdId: CABIN,
				name: "Ana",
				participantId: ACCOUNTS.ana.cabin,
				role: "member",
				userId: "ana",
			}),
			prepareTestMembership(database, {
				householdId: CABIN,
				name: "Carla",
				participantId: ACCOUNTS.carla.cabin,
				role: "admin",
				userId: "carla",
			}),
		]);
	});

	afterEach(async () => {
		vi.mocked(auth as unknown as Mock).mockReset();
		await bindings.dispose();
	});

	it("lets an admin pay, owe, and settle in the same household they manage", async () => {
		signIn("ana");
		const created = await createExpenseRoute(
			request("/api/expenses", HOME, { body: JSON.stringify(expenseInput()), method: "POST" }),
		);
		expect(created.status).toBe(201);
		const groceries = (await created.json()) as ExpenseDetail;
		expect(groceries.payer.id).toBe(ACCOUNTS.ana.home);

		signIn("bruno");
		const owed = await createExpenseRoute(
			request("/api/expenses", HOME, {
				body: JSON.stringify(
					expenseInput({ name: "Gas", paidByParticipantId: ACCOUNTS.bruno.home }),
				),
				method: "POST",
			}),
		);
		const gas = (await owed.json()) as ExpenseDetail;
		const anaShare = gas.shares.find((share) => share.participant.id === ACCOUNTS.ana.home)!;
		expect(anaShare).toMatchObject({ remainingMinor: 4500, status: "pending" });

		signIn("ana");
		// A newer tab may have promised to reuse a transfer rather than record another one.
		const reviewed = request(`/api/expense-shares/${anaShare.id}/status`, HOME, {
			body: JSON.stringify({ status: "paid", expectedRemainingMinor: 4500 }),
			method: "PATCH",
		});
		reviewed.headers.set("x-payment-review", "reviewed-reuse");
		const refused = await setShareStatusRoute(reviewed, params({ id: anaShare.id }));
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ code: "PAYMENT_CHANGED" });
		const settled = await setShareStatusRoute(
			request(`/api/expense-shares/${anaShare.id}/status`, HOME, {
				body: JSON.stringify({ status: "paid" }),
				method: "PATCH",
			}),
			params({ id: anaShare.id }),
		);
		expect(settled.status).toBe(200);
		expect(await settled.json()).toMatchObject({ status: "paid" });

		// Even the admin who paid for groceries cannot change Bruno's reimbursement.
		const brunoShare = groceries.shares.find(
			(share) => share.participant.id === ACCOUNTS.bruno.home,
		)!;
		const setBrunoShare = (status: "paid" | "pending") =>
			setShareStatusRoute(
				request(`/api/expense-shares/${brunoShare.id}/status`, HOME, {
					body: JSON.stringify({ status }),
					method: "PATCH",
				}),
				params({ id: brunoShare.id }),
			);
		expect((await setBrunoShare("paid")).status).toBe(403);
		signIn("bruno");
		expect((await setBrunoShare("paid")).status).toBe(200);
		signIn("ana");
		expect((await setBrunoShare("pending")).status).toBe(403);
	});

	it("rejects creation after removal even when the creator has no share", async () => {
		signIn("bruno");
		const post = request("/api/expenses", HOME, { method: "POST" });
		vi.spyOn(post, "json").mockImplementation(async () => {
			(await removeHouseholdMember(HOME, "ana", "bruno", database)).unwrap();
			return expenseInput({ participantIds: [ACCOUNTS.ana.home] });
		});
		expect((await createExpenseRoute(post)).status).toBe(403);
		expect((await listExpenses({}, { database, householdId: HOME })).unwrap().total).toBe(0);
	});

	it("preserves a paid open share when the editor loses admin rights during the request", async () => {
		await setHouseholdMemberRole(HOME, "ana", "bruno", "admin", database);
		const input = expenseInput({
			splitMode: "open",
			initialPaidParticipantIds: [ACCOUNTS.bruno.home],
			shareAllocations: [
				{ participantId: ACCOUNTS.ana.home, shareAmountMinor: 5000 },
				{ participantId: ACCOUNTS.bruno.home, shareAmountMinor: 4000 },
			],
		});
		const expense = (await createExpense(HOME, input, "ana", database)).unwrap();
		signIn("ana");
		const patch = request(`/api/expenses/${expense.id}`, HOME, { method: "PATCH" });
		vi.spyOn(patch, "json").mockImplementation(async () => {
			(await setHouseholdMemberRole(HOME, "bruno", "ana", "member", database)).unwrap();
			return {
				...expenseInput({ amountMinor: 10000, splitMode: "equal" }),
				resetPaidReimbursements: true,
			};
		});
		expect((await updateExpenseRoute(patch, params({ id: expense.id }))).status).toBe(403);
		expect((await findExpenseById(HOME, expense.id, database)).unwrap()).toEqual(expense);
	});

	it("keeps members to ordinary expense workflows", async () => {
		signIn("bruno");
		const forbidden = await Promise.all([
			setRoleRoute(
				request("/api/admin/users/bruno/role", HOME, {
					body: JSON.stringify({ role: "admin" }),
					method: "PUT",
				}),
				params({ id: "bruno" }),
			),
			listKindsRoute(request("/api/admin/expense-kinds", HOME)),
			createInformationRoute(
				request("/api/household-information", HOME, {
					body: JSON.stringify({ fields: [], iconKey: "house", title: "Wifi" }),
					method: "POST",
				}),
			),
		]);
		expect(forbidden.map((response) => response.status)).toEqual([403, 403, 403]);
		const created = await createExpenseRoute(
			request("/api/expenses", HOME, {
				body: JSON.stringify(expenseInput({ paidByParticipantId: ACCOUNTS.bruno.home })),
				method: "POST",
			}),
		);
		expect(created.status).toBe(201);
	});

	it("uses each household's role for an account that belongs to two", async () => {
		signIn("ana");
		const asHomeAdmin = await listKindsRoute(request("/api/admin/expense-kinds", HOME));
		const asCabinMember = await listKindsRoute(request("/api/admin/expense-kinds", CABIN));
		expect([asHomeAdmin.status, asCabinMember.status]).toEqual([200, 403]);
		const homeKinds = (await asHomeAdmin.json()) as { kinds: { id: string }[] };
		expect(homeKinds.kinds.every(({ id }) => !id.startsWith("cabin-"))).toBe(true);

		// Without a remembered choice, the ambiguous browser session must pick a household.
		const ambiguous = await listExpensesRoute(new Request(`${origin}/api/expenses`));
		expect(ambiguous.status).toBe(409);
		expect(await ambiguous.json()).toMatchObject({ code: "HOUSEHOLD_REQUIRED" });

		signIn("bruno");
		const single = await listExpensesRoute(new Request(`${origin}/api/expenses`));
		expect(single.status).toBe(200);
		const switchedAway = await selectHouseholdRoute(
			request("/api/households/current", HOME, {
				body: JSON.stringify({ householdId: CABIN }),
				method: "PUT",
			}),
		);
		expect(switchedAway.status).toBe(404);
	});

	it("isolates expense details, receipts, proofs, reports, searches, and rules", async () => {
		const cabin = await cabinExpense(database);
		const share = cabin.shares.find((s) => s.participant.id === ACCOUNTS.ana.cabin)!;
		await attachPaymentProofToShare(
			share.id,
			{ bytes: PNG_BYTES, contentType: "image/png", filename: "pago.png" },
			{ householdId: CABIN, participantId: ACCOUNTS.ana.cabin, userId: "ana" },
		);
		const proof = (householdId: string) =>
			getProofRoute(
				request(`/api/expense-shares/${share.id}/proof`, householdId),
				params({ id: share.id }),
			);
		await bindings.receipts.put("receipts/cabin/receipt.png", new Uint8Array([1, 2, 3]));
		await database
			.prepare(
				`UPDATE expenses SET receipt_object_key = 'receipts/cabin/receipt.png',
				 receipt_filename = 'leña.png', receipt_content_type = 'image/png', receipt_size_bytes = 3
				 WHERE id = ?`,
			)
			.bind(cabin.id)
			.run();

		signIn("ana");
		const fromHome = await Promise.all([
			getExpenseRoute(request(`/api/expenses/${cabin.id}`, HOME), params({ id: cabin.id })),
			getReceiptRoute(request(`/api/expenses/${cabin.id}/receipt`, HOME), params({ id: cabin.id })),
			proof(HOME),
		]);
		expect(fromHome.map((response) => response.status)).toEqual([404, 404, 404]);
		expect(new Uint8Array(await (await proof(CABIN)).arrayBuffer())).toEqual(PNG_BYTES);
		const fromCabin = await getReceiptRoute(
			request(`/api/expenses/${cabin.id}/receipt`, CABIN),
			params({ id: cabin.id }),
		);
		expect(fromCabin.status).toBe(200);

		const homeList = await listExpenses({ pending: undefined }, { database, householdId: HOME });
		const report = await getExpenseReport(
			HOME,
			{ dateFrom: "2026-01-01", dateTo: "2026-12-31" },
			database,
		);
		const search = await searchExpenseItems(HOME, { page: 1, pageSize: 25, q: "leña" }, database);
		expect(homeList.unwrap().expenses).toEqual([]);
		expect(report.unwrap().expenseCount).toBe(0);
		expect(search.unwrap().total).toBe(0);
		expect((await findExpenseById(HOME, cabin.id, database)).unwrap()).toBeNull();

		// The same caller-chosen rule ID can exist in both households without overwriting the other.
		const rule = { enabled: true, expenseName: "Leña", intervalMonths: 1, label: "Leña" };
		await configureExpectation(
			CABIN,
			{ ...rule, id: "firewood", startMonth: "2026-11" },
			"carla",
			database,
		);
		await configureExpectation(
			HOME,
			{ ...rule, id: "firewood", label: "Otra regla", startMonth: "2026-11" },
			"ana",
			database,
		);
		const cabinRules = await listExpectedExpenses(
			CABIN,
			{ month: "2026-11", page: 1, pageSize: 25 },
			database,
		);
		const homeRules = await listExpectedExpenses(
			HOME,
			{ month: "2026-11", page: 1, pageSize: 25 },
			database,
		);
		expect(cabinRules.unwrap().expectations).toMatchObject([
			{ id: "firewood", label: "Leña", status: "recorded" },
		]);
		expect(homeRules.unwrap().expectations).toMatchObject([
			{ id: "firewood", label: "Otra regla", status: "missing" },
		]);
	});

	it("rejects cross-household payers and shares in the database itself", async () => {
		await expect(
			database
				.prepare(
					`INSERT INTO expenses (id, household_id, name, amount_minor, currency, expense_date,
					 paid_by_participant_id, created_by_user_id, created_at, updated_at, kind_id)
					 VALUES ('cross', ?, 'Cruce', 100, 'CLP', '2026-11-01', ?, 'ana', 'now', 'now', 'kind-other')`,
				)
				.bind(HOME, ACCOUNTS.carla.cabin)
				.run(),
		).rejects.toThrow(/must belong to its household/);
		const home = await createExpense(HOME, expenseInput(), "ana", database);
		await expect(
			database
				.prepare(
					`INSERT INTO expense_shares (id, expense_id, participant_id, share_amount_minor, status,
					 paid_to_participant_id, created_at, updated_at)
					 VALUES ('cross-share', ?, ?, 1, 'pending', ?, 'now', 'now')`,
				)
				.bind(home.unwrap().id, ACCOUNTS.carla.cabin, ACCOUNTS.ana.home)
				.run(),
		).rejects.toThrow(/within the expense household/);
	});

	it("never replays a retry from another household", async () => {
		const key = {
			idempotencyKey: "same-key",
			requestHash: "same-hash",
			toolName: "create_expense",
		};
		const actor = { displayName: "Ana", userId: "ana" };
		const first = await createIdempotentExpenseForActor(
			expenseInput(),
			{ ...actor, householdId: HOME },
			key,
			{ database },
		);
		expect(first.kind).toBe("created");
		const elsewhere = await createIdempotentExpenseForActor(
			expenseInput({
				kindId: "cabin-kind-groceries",
				paidByParticipantId: ACCOUNTS.ana.cabin,
				participantIds: [ACCOUNTS.ana.cabin, ACCOUNTS.carla.cabin],
			}),
			{ ...actor, householdId: CABIN },
			key,
			{ database },
		);
		expect(elsewhere.kind).toBe("conflict");
		const retried = await createIdempotentExpenseForActor(
			expenseInput(),
			{ ...actor, householdId: HOME },
			key,
			{ database },
		);
		expect(retried.kind === "replayed" && first.kind === "created" && retried.expense.id).toBe(
			first.kind === "created" ? first.expense.id : null,
		);
		const homeExpenses = await listExpenses({}, { database, householdId: HOME });
		expect(homeExpenses.unwrap().total).toBe(1);
	});

	it("protects the last active admin even under concurrent writes", async () => {
		await database.batch([
			prepareTestAccount(database, { displayName: "Dora", id: "dora" }),
			prepareTestMembership(database, {
				participantId: "participant_dora",
				role: "admin",
				userId: "dora",
			}),
		]);
		const [demoted, removed] = await Promise.all([
			setHouseholdMemberRole(HOME, "ana", "ana", "member", database),
			endHouseholdMembership(HOME, "dora", database),
		]);
		const outcomes = [demoted.unwrap().kind, removed.unwrap().kind].sort();
		expect(outcomes).toEqual(["last_admin", "updated"]);
		const admins = await database
			.prepare(
				"SELECT COUNT(*) AS total FROM participants WHERE household_id = ? AND role = 'admin' AND active = 1",
			)
			.bind(HOME)
			.first<{ total: number }>();
		expect(admins?.total).toBe(1);

		// The remaining admin can neither leave nor be demoted while others still belong.
		const [remainingAdmin] = demoted.unwrap().kind === "updated" ? ["dora"] : ["ana"];
		expect((await endHouseholdMembership(HOME, remainingAdmin, database)).unwrap().kind).toBe(
			"last_admin",
		);
		expect(
			(
				await setHouseholdMemberRole(HOME, remainingAdmin, remainingAdmin, "member", database)
			).unwrap().kind,
		).toBe("last_admin");
	});

	it("closes a household instead of stranding it when its only member leaves", async () => {
		await database.batch([
			database.prepare(
				"INSERT INTO households (id, name, created_at, updated_at) VALUES ('solo', 'Solo', 'now', 'now')",
			),
			prepareTestMembership(database, {
				householdId: "solo",
				participantId: "solo_ana",
				role: "admin",
				userId: "ana",
			}),
		]);
		const left = await endHouseholdMembership("solo", "ana", database);
		expect(left.unwrap()).toEqual({ householdClosed: true, kind: "updated" });
		const remaining = await listActiveMemberships("ana", database);
		expect(
			remaining
				.unwrap()
				.map(({ householdId }) => householdId)
				.sort(),
		).toEqual([HOME, CABIN].sort());
	});

	it("keeps later name changes out of a former household's directory and expense history", async () => {
		const expense = await cabinExpense(database);
		await createHouseholdInformation(
			CABIN,
			HouseholdInformationInputSchema.parse({
				title: "Wifi",
				iconKey: "internet",
				notes: "Red de la casa",
				fields: [],
			}),
			"carla",
			database,
		);
		await setHouseholdMemberRole(CABIN, "carla", "ana", "admin", database);
		expect((await endHouseholdMembership(CABIN, "carla", database)).unwrap().kind).toBe("updated");
		const profile = await updateOwnProfile(
			"carla",
			{
				displayName: "Nuevo nombre",
				email: "carla@example.com",
				username: "carla",
			},
			database,
		);
		expect(profile.unwrap()).toBe("updated");
		const directory = (await listHouseholdInformation(CABIN, database)).unwrap();
		const history = (
			await getExpenseHistory(CABIN, { expenseId: expense.id, limit: 10 }, database)
		).unwrap();
		expect(directory[0].updatedByName).toBe("Carla");
		expect(history?.events.find((event) => event.actorUserId === "carla")?.actorName).toBe("Carla");
	});

	it("removing someone ends their access while preserving their history", async () => {
		const history = await createExpense(HOME, expenseInput(), "ana", database);
		signIn("ana");
		const removed = await removeMemberRoute(
			request("/api/admin/users/bruno", HOME, { method: "DELETE" }),
			params({ id: "bruno" }),
		);
		expect(removed.status).toBe(204);

		// Bruno has no household left, so he has no ledger access at all.
		signIn("bruno");
		const blocked = await listExpensesRoute(request("/api/expenses", HOME));
		expect(blocked.status).toBe(403);
		expect(await blocked.json()).toMatchObject({ code: "NO_HOUSEHOLD" });

		// His identity stays on old expenses, but he cannot join new splits.
		const preserved = await findExpenseById(HOME, history.unwrap().id, database);
		expect(preserved.unwrap()?.shares.map(({ participant }) => participant.name)).toContain(
			"Camila",
		);
		expect((await createExpense(HOME, expenseInput(), "ana", database)).err).toBe(true);
		// Ana can still review what the former member owes her.
		const owed = await findDebtBreakdown(
			{
				callerParticipantId: ACCOUNTS.ana.home,
				counterpartyId: ACCOUNTS.bruno.home,
				direction: "due_to_caller",
				householdId: HOME,
				page: 1,
				pageSize: 10,
			},
			database,
		);
		expect(owed.unwrap().totalAmountMinor).toBe(4500);
	});

	it("binds MCP grants to the consented household and ends them when membership ends", async () => {
		const cabin = await cabinExpense(database);
		await createExpense(HOME, expenseInput(), "ana", database);
		const client = await createOAuthClient(
			{
				clientSecretHash: null,
				grantTypes: ["authorization_code"],
				name: "Agente",
				redirectUris: ["https://client.example/callback"],
				responseTypes: ["code"],
				tokenEndpointAuthMethod: "none",
			},
			database,
		);
		const cabinScopes: OAuthScope[] = ["expenses:read", "expenses:write"];
		const homeScopes: OAuthScope[] = ["expenses:read"];
		const cabinCodeHash = await sha256Base64Url(crypto.randomUUID());
		const grant = (householdId: string, userId: string, scopes: OAuthScope[], codeHash: string) =>
			createGrantAndAuthorizationCode(
				{
					clientId: client.unwrap().id,
					codeChallenge: "a".repeat(43),
					codeHash,
					householdId,
					redirectUri: "https://client.example/callback",
					resource: origin,
					scopes,
					userId,
				},
				database,
			);
		const cabinGrant = await grant(CABIN, "ana", cabinScopes, cabinCodeHash);
		// Bruno has no cabin membership, so a grant for him there is refused outright.
		const refused = await grant(
			CABIN,
			"bruno",
			homeScopes,
			await sha256Base64Url(crypto.randomUUID()),
		);
		expect(refused.unwrap()).toBeNull();
		async function connect(grantId: string, scopes: OAuthScope[], browserHouseholdId: string) {
			const token = createOAuthCredential();
			(
				await insertAccessAndRefreshTokens(
					{
						accessTokenHash: await sha256Base64Url(token),
						clientId: client.unwrap().id,
						grantId,
						resource: origin,
						scopes,
						userId: "ana",
					},
					database,
				)
			).unwrap();
			const mcp = new Client({ name: "household-binding", version: "1" });
			await mcp.connect(
				new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
					fetch: async (input, init) => {
						const forwarded = new Request(input, init);
						forwarded.headers.set("host", "expenses.example");
						forwarded.headers.set("cookie", `depto-household=${browserHouseholdId}`);
						forwarded.headers.set("x-depto-household", browserHouseholdId);
						return mcpRoute(forwarded);
					},
					requestInit: { headers: { authorization: `Bearer ${token}` } },
				}),
			);
			await mcp.listTools(); // Validate results against the published SDK output schemas.
			return mcp;
		}
		const cabinMcp = await connect(cabinGrant.unwrap()!.grantId, cabinScopes, HOME);
		// A second consent must preserve both the outstanding code and the existing connection.
		const homeGrant = await grant(
			HOME,
			"ana",
			homeScopes,
			await sha256Base64Url(crypto.randomUUID()),
		);
		expect((await findAuthorizationCode(cabinCodeHash, database)).unwrap()).not.toBeNull();
		const homeMcp = await connect(homeGrant.unwrap()!.grantId, homeScopes, CABIN);
		const reference = (mcp: Client) =>
			mcp.callTool({ arguments: {}, name: "get_expense_reference_data" });
		try {
			const listed = await cabinMcp.callTool({ arguments: {}, name: "list_expenses" });
			const page = (listed.structuredContent as { page: { expenses: { id: string }[] } }).page;
			expect(page.expenses.map(({ id }) => id)).toEqual([cabin.id]);

			const cabinCapabilities = {
				canReadExpenses: true,
				canWriteExpenses: true,
				canWriteReimbursements: false,
				canRecalculateOpenSplits: false,
			};
			expect((await reference(cabinMcp)).structuredContent).toMatchObject({
				callerParticipant: { id: ACCOUNTS.ana.cabin, name: "Ana" },
				capabilities: cabinCapabilities,
				categories: expect.arrayContaining([expect.objectContaining({ id: "cabin-kind-other" })]),
				household: { id: CABIN, name: "Cabaña" },
				householdRole: "member",
				participants: [{ id: ACCOUNTS.ana.cabin }, { id: ACCOUNTS.carla.cabin }],
			});
			const homeReference = await reference(homeMcp);
			expect(homeReference.structuredContent).toMatchObject({
				callerParticipant: { id: ACCOUNTS.ana.home, name: "Alvaro" },
				capabilities: {
					canReadExpenses: true,
					canWriteExpenses: false,
					canWriteReimbursements: false,
					canRecalculateOpenSplits: false,
				},
				household: { id: HOME, name: "Casa de prueba" },
				householdRole: "admin",
			});

			expect(
				(await setHouseholdMemberRole(CABIN, "carla", "ana", "admin", database)).unwrap(),
			).toEqual({ kind: "updated" });
			const renamed = await renameHousehold(CABIN, "carla", "Cabaña del Lago", database);
			expect(renamed.unwrap()).toEqual({ id: CABIN, name: "Cabaña del Lago" });
			const balance = await cabinMcp.callTool({ arguments: {}, name: "get_my_balance" });
			expect(balance.structuredContent).toMatchObject({ household: renamed.unwrap() });
			expect((await reference(cabinMcp)).structuredContent).toMatchObject({
				callerParticipant: { id: ACCOUNTS.ana.cabin },
				capabilities: cabinCapabilities,
				household: { id: CABIN, name: "Cabaña del Lago" },
				householdRole: "admin",
			});

			expect((await endHouseholdMembership(CABIN, "ana", database)).unwrap().kind).toBe("updated");
			await expect(reference(cabinMcp)).rejects.toMatchObject({ code: 401 });
			expect((await reference(homeMcp)).structuredContent).toEqual(homeReference.structuredContent);
		} finally {
			await Promise.all([cabinMcp.close(), homeMcp.close()]);
		}
	});

	it("ends connected apps and pending invitations on a password change or account disable", async () => {
		const client = (
			await createOAuthClient(
				{
					clientSecretHash: null,
					grantTypes: ["authorization_code"],
					name: "Agente",
					redirectUris: ["https://client.example/callback"],
					responseTypes: ["code"],
					tokenEndpointAuthMethod: "none",
				},
				database,
			)
		).unwrap();
		const connect = async (userId: string, householdId: string) => {
			const scopes = ["expenses:read" as const];
			const grant = await createGrantAndAuthorizationCode(
				{
					clientId: client.id,
					codeChallenge: "a".repeat(43),
					codeHash: await sha256Base64Url(crypto.randomUUID()),
					householdId,
					redirectUri: "https://client.example/callback",
					resource: origin,
					scopes,
					userId,
				},
				database,
			);
			const tokenHash = await sha256Base64Url(createOAuthCredential());
			await insertAccessAndRefreshTokens(
				{
					accessTokenHash: tokenHash,
					clientId: client.id,
					grantId: grant.unwrap()!.grantId,
					resource: origin,
					scopes,
					userId,
				},
				database,
			);
			return tokenHash;
		};
		const principal = async (tokenHash: string) =>
			(await findAccessTokenPrincipal(tokenHash, origin, database)).unwrap();

		await database
			.prepare("UPDATE app_users SET password_hash = ? WHERE id = 'ana'")
			.bind(await hashPassword("clave-anterior-de-ana"))
			.run();
		const anaToken = await connect("ana", HOME);
		expect(await principal(anaToken)).not.toBeNull();
		const changed = await changeOwnPassword(
			"ana",
			{ currentPassword: "clave-anterior-de-ana", newPassword: "clave-nueva-de-ana" },
			database,
		);
		expect(changed.unwrap()).toBe("changed");
		expect(await principal(anaToken)).toBeNull();

		const carlaToken = await connect("carla", CABIN);
		const link = (await createHouseholdInvitation(CABIN, "carla", "member", database)).unwrap()!;
		await setHouseholdMemberRole(CABIN, "carla", "ana", "admin", database);
		await database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = 'carla'")
			.bind(new Date().toISOString())
			.run();
		expect(await principal(carlaToken)).toBeNull();
		expect((await previewInvitation(link.token, database)).unwrap()?.status).toBe("revoked");
	});

	it("refuses writes from a tab whose household the browser has switched away from", async () => {
		signIn("ana");
		// The browser now remembers the cabin, but this tab was rendered for home.
		const rename = (headers: Record<string, string>) =>
			renameHouseholdRoute(
				request("/api/admin/household", CABIN, {
					body: JSON.stringify({ name: "Casa renombrada" }),
					headers,
					method: "PATCH",
				}),
			);
		const names = () => database.prepare("SELECT id, name FROM households ORDER BY id").all();
		const before = (await names()).results;
		expect((await rename({ "x-depto-household": HOME })).status).toBe(409);
		expect((await rename({ "x-depto-household": "household_gone" })).status).toBe(409);
		expect((await names()).results).toEqual(before);
		expect(
			(await rename({ origin: "https://evil.example", "x-depto-household": CABIN })).status,
		).toBe(401);
		// A browser still remembering a household the account has left does not block the others.
		await endHouseholdMembership(CABIN, "ana", database);
		expect((await rename({ "x-depto-household": HOME })).status).toBe(200);
	});

	it("consumes only one invitation when the same account joins twice concurrently", async () => {
		const links = await Promise.all(
			(["admin", "member"] as const).map(async (role) =>
				(await createHouseholdInvitation(CABIN, "carla", role, database)).unwrap()!,
			),
		);
		const claims = await Promise.all(
			links.map(({ token }) =>
				acceptInvitation(token, { displayName: "Bruno", id: "bruno" }, database),
			),
		);
		expect(claims.map((claim) => claim.unwrap().kind).sort()).toEqual(["already_member", "joined"]);
		const other = links[claims.findIndex((claim) => claim.unwrap().kind === "already_member")];
		expect((await previewInvitation(other.token, database)).unwrap()?.status).toBe("pending");
	});

	it("cannot reuse an accepted invitation to undo removal, even at the same timestamp", async () => {
		const now = new Date();
		const link = (
			await createHouseholdInvitation(CABIN, "carla", "admin", database, now)
		).unwrap()!;
		const join = () =>
			acceptInvitation(link.token, { displayName: "Bruno", id: "bruno" }, database, now);
		expect((await join()).unwrap().kind).toBe("joined");
		expect((await removeHouseholdMember(CABIN, "carla", "bruno", database)).unwrap().kind).toBe(
			"updated",
		);
		expect((await join()).unwrap().kind).toBe("invalid");
		expect(
			(await listActiveMemberships("bruno", database)).unwrap().map((m) => m.householdId),
		).toEqual([HOME]);
	});

	it("keeps invitations within their sender's authority and reveals nothing to strangers", async () => {
		const invite = async (adminUserId: string) =>
			(await createHouseholdInvitation(CABIN, adminUserId, "admin", database)).unwrap();
		// Members cannot invite, and an existing member does not use up a link meant for others.
		expect(await invite("ana")).toBeNull();
		const link = (await invite("carla"))!;
		const asAna = await acceptInvitation(link.token, { displayName: "Ana", id: "ana" }, database);
		expect(asAna.unwrap()).toMatchObject({
			kind: "already_member",
			membership: { role: "member" },
		});
		expect((await previewInvitation(link.token, database)).unwrap()?.status).toBe("pending");
		// A tab that showed Bruno's account cannot spend the link after Ana signs in elsewhere.
		signIn("ana");
		const wrongAccount = await acceptRoute(
			request("/api/invitations/accept", HOME, {
				body: JSON.stringify({ accountId: "bruno", token: link.token }),
				method: "POST",
			}),
		);
		expect(wrongAccount.status).toBe(409);

		// An invalid link never reveals whether a username or email is already registered.
		const stranger = {
			displayName: "Extraña",
			email: "ana@example.com",
			password: "una-clave-muy-segura",
			username: "ana",
		};
		const bogus = await registerWithInvitation("x".repeat(43), stranger, database);
		expect(bogus.unwrap()).toEqual({ kind: "invalid" });

		// A refused removal (here by a member) leaves the target's access untouched.
		const refused = await removeHouseholdMember(CABIN, "ana", "carla", database);
		expect(refused.unwrap().kind).toBe("not_found");
		expect((await previewInvitation(link.token, database)).unwrap()?.status).toBe("pending");

		// Once the sender stops being an admin, their pending invitations stop working, and promoting
		// them again does not revive the old links.
		await setHouseholdMemberRole(CABIN, "carla", "ana", "admin", database);
		const demotedLink = (await invite("carla"))!;
		await setHouseholdMemberRole(CABIN, "ana", "carla", "member", database);
		await setHouseholdMemberRole(CABIN, "ana", "carla", "admin", database);
		expect((await previewInvitation(demotedLink.token, database)).unwrap()?.status).toBe("revoked");
		await removeHouseholdMember(CABIN, "ana", "carla", database);
		expect((await previewInvitation(link.token, database)).unwrap()?.status).toBe("revoked");
		const late = await registerWithInvitation(
			link.token,
			{ ...stranger, email: "tarde@example.com", username: "tarde" },
			database,
		);
		expect(late.unwrap()).toEqual({ kind: "invalid" });
		const orphan = await database
			.prepare("SELECT id FROM app_users WHERE username IN ('tarde')")
			.first();
		expect(orphan).toBeNull();
	});
});
