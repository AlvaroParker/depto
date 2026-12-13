import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	auth: vi.fn(),
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

vi.mock("@/auth", () => ({ auth: state.auth }));
vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({
		APP_BASE_URL: "https://expenses.example",
		DB: state.database,
		RECEIPTS: state.receipts,
		RESEND_API_KEY: "",
		RESEND_FROM_EMAIL: "",
	}),
	getDatabase: () => {
		if (!state.database) throw new Error("Missing test database");
		return state.database;
	},
}));

import { GET as dashboard } from "@/app/api/dashboard/route";
import { PATCH as changeAmount } from "@/app/api/expense-shares/[id]/amount/route";
import { PUT as attachProof } from "@/app/api/expense-shares/[id]/proof/route";
import { PATCH as changeStatus } from "@/app/api/expense-shares/[id]/status/route";
import { POST as createExpenseRoute } from "@/app/api/expenses/route";
import { PATCH as editExpenseRoute } from "@/app/api/expenses/[id]/route";
import { PUT as uploadReceipt } from "@/app/api/expenses/[id]/receipt/route";
import { PNG_BYTES } from "../fixtures/files";
import {
	GET as previewPayAllRoute,
	POST as payAllRoute,
} from "@/app/api/reimbursements/pay-all/[paidToParticipantId]/route";
import {
	createGrantAndAuthorizationCode,
	createOAuthClient,
	insertAccessAndRefreshTokens,
} from "@/lib/db/oauth";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { OAuthScope } from "@/lib/types/oauth";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const FINANCE_SESSION = {
	user: { displayName: "Finance User", id: "finance-user", username: "finance-user" },
};

describe("finance API OAuth scope integration", () => {
	let bindings: TestBindings;
	let clientId: string;
	let grantId: string;

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		state.auth.mockReset();
		await insertTestUser(bindings.database, {
			displayName: "Finance User",
			id: "finance-user",
			participantId: "participant_alvaro",
			username: "finance-user",
		});
		const client = await createOAuthClient(
			{
				clientSecretHash: null,
				grantTypes: ["authorization_code"],
				name: "Finance Client",
				redirectUris: ["https://client.example/callback"],
				responseTypes: ["code"],
				tokenEndpointAuthMethod: "none",
			},
			bindings.database,
		);
		if (client.err) throw client.val;
		clientId = client.val.id;
		const grant = await createGrantAndAuthorizationCode(
			{
				clientId,
				codeChallenge: "a".repeat(43),
				codeHash: await sha256Base64Url("unused-code"),
				householdId: TEST_HOUSEHOLD_ID,
				redirectUri: "https://client.example/callback",
				resource: "https://expenses.example",
				scopes: ["expenses:read", "expenses:write", "reimbursements:write"],
				userId: "finance-user",
			},
			bindings.database,
		);
		if (grant.err) throw grant.val;
		if (!grant.val) throw new Error("Expected an OAuth grant for an active member.");
		grantId = grant.val.grantId;
	});

	afterEach(async () => {
		state.database = null;
		state.receipts = null;
		await bindings.dispose();
	});

	async function issue(rawToken: string, scopes: OAuthScope[]) {
		const result = await insertAccessAndRefreshTokens(
			{
				accessTokenHash: await sha256Base64Url(rawToken),
				clientId,
				grantId,
				resource: "https://expenses.example",
				scopes,
				userId: "finance-user",
			},
			bindings.database,
		);
		expect(result.ok).toBe(true);
	}

	function bearerRequest(path: string, token: string, init: RequestInit = {}) {
		return new Request(`https://expenses.example${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
		});
	}

	it("accepts read scope, rejects the wrong scope, and never falls back on malformed bearer", async () => {
		const readToken = "r".repeat(43);
		const writeToken = "w".repeat(43);
		await issue(readToken, ["expenses:read"]);
		await issue(writeToken, ["expenses:write"]);
		expect((await dashboard(bearerRequest("/api/dashboard", readToken))).status).toBe(200);
		const insufficient = await dashboard(bearerRequest("/api/dashboard", writeToken));
		expect(insufficient.status).toBe(403);
		expect(insufficient.headers.get("www-authenticate")).toContain("insufficient_scope");
		expect(insufficient.headers.get("www-authenticate")).toContain(
			'scope="expenses:read expenses:write reimbursements:write"',
		);

		state.auth.mockResolvedValue(FINANCE_SESSION);
		const malformed = await dashboard(
			new Request("https://expenses.example/api/dashboard", {
				headers: { authorization: "Bearer invalid" },
			}),
		);
		expect(malformed.status).toBe(401);
		expect(state.auth).not.toHaveBeenCalled();

		// Removing the account from the grant's household ends bearer access immediately.
		await bindings.database
			.prepare("UPDATE participants SET active = 0 WHERE id = 'participant_alvaro'")
			.run();
		expect((await dashboard(bearerRequest("/api/dashboard", readToken))).status).toBe(401);
	});

	it("distinguishes a failed session lookup from an unanswered proof write", async () => {
		state.auth.mockResolvedValue({ storageUnavailable: true });
		const response = await attachProof(
			new Request("https://expenses.example/api/expense-shares/part/proof", { method: "PUT" }),
			{ params: Promise.resolve({ id: "part" }) },
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("x-request-id")).toBeTruthy();
		expect(response.headers.get("retry-after")).toBe("5");
		expect(await response.json()).toMatchObject({ code: "PAYMENT_PROOF_NOT_SAVED" });
	});

	it("preserves session access and limits expense creation to write scope", async () => {
		state.auth.mockResolvedValue(FINANCE_SESSION);
		expect((await dashboard(new Request("https://expenses.example/api/dashboard"))).status).toBe(
			200,
		);

		const readToken = "a".repeat(43);
		const writeToken = "b".repeat(43);
		await issue(readToken, ["expenses:read"]);
		await issue(writeToken, ["expenses:write"]);
		const expense = {
			amountMinor: 3000,
			currency: "CLP",
			description: null,
			expenseDate: "2026-07-12",
			kindId: "kind-other",
			name: "OAuth expense",
			paidByParticipantId: "participant_alvaro",
			participantIds: ["participant_alvaro", "participant_camila", "participant_trinidad"],
			splitMode: "equal",
		};
		const denied = await createExpenseRoute(
			bearerRequest("/api/expenses", readToken, {
				body: JSON.stringify(expense),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
		);
		expect(denied.status).toBe(403);
		const created = await createExpenseRoute(
			bearerRequest("/api/expenses", writeToken, {
				body: JSON.stringify(expense),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
		);
		expect(created.status).toBe(201);
	});

	it("requires reimbursement scope for bulk payment", async () => {
		const writeToken = "c".repeat(43);
		const reimbursementToken = "d".repeat(43);
		await issue(writeToken, ["expenses:write"]);
		await issue(reimbursementToken, ["reimbursements:write"]);
		const expense = {
			amountMinor: 6000,
			currency: "CLP",
			description: null,
			expenseDate: "2026-07-12",
			kindId: "kind-other",
			name: "OAuth bulk payment",
			paidByParticipantId: "participant_camila",
			participantIds: ["participant_alvaro", "participant_camila"],
			splitMode: "equal",
		};
		expect(
			(
				await createExpenseRoute(
					bearerRequest("/api/expenses", writeToken, {
						body: JSON.stringify(expense),
						headers: { "content-type": "application/json" },
						method: "POST",
					}),
				)
			).status,
		).toBe(201);
		const context = { params: Promise.resolve({ paidToParticipantId: "participant_camila" }) };
		expect(
			(
				await payAllRoute(
					bearerRequest("/api/reimbursements/pay-all/participant_camila", writeToken, {
						method: "POST",
					}),
					context,
				)
			).status,
		).toBe(403);
		const readToken = "e".repeat(43);
		const readAndPayToken = "g".repeat(43);
		await issue(readToken, ["expenses:read"]);
		await issue(readAndPayToken, ["expenses:read", "reimbursements:write"]);
		const path = "/api/reimbursements/pay-all/participant_camila";
		const pay = (token: string, confirmation?: string) =>
			payAllRoute(
				bearerRequest(path, token, {
					headers: confirmation ? { "x-payment-confirmation": confirmation } : {},
					method: "POST",
				}),
				context,
			);

		// The review lists expenses, so paying rights alone do not reveal it, even when it changed.
		expect(
			(await previewPayAllRoute(bearerRequest(path, reimbursementToken), context)).status,
		).toBe(403);
		const preview = await previewPayAllRoute(bearerRequest(path, readToken), context);
		expect(preview.status).toBe(200);
		const { confirmationToken } = (await preview.json()) as { confirmationToken: string };
		const unconfirmed = await pay(reimbursementToken);
		expect(unconfirmed.status).toBe(400);
		expect(await unconfirmed.json()).toMatchObject({ code: "CONFIRMATION_REQUIRED" });
		const hidden = await pay(reimbursementToken, "outdated");
		expect(hidden.status).toBe(409);
		const hiddenError = (await hidden.json()) as { message: string };
		expect(hiddenError).not.toHaveProperty("preview");
		expect(hiddenError.message).not.toContain("Camila");
		const changed = await pay(readAndPayToken, "outdated");
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({
			code: "BULK_PAYMENT_CHANGED",
			preview: { confirmationToken, totalAmountMinor: 3000 },
		});

		// A failed proof must leave this confirmation usable and every share unpaid.
		const invalidImage = await payAllRoute(
			bearerRequest(path, readAndPayToken, {
				method: "POST",
				headers: {
					"content-type": "image/png",
					"x-receipt-filename": "comprobante.png",
					"x-receipt-size": "9",
					"x-payment-confirmation": confirmationToken,
				},
				body: "not a PNG",
			}),
			context,
		);
		expect(invalidImage.status).toBe(400);
		for (const replayed of [false, true]) {
			const paid = await pay(reimbursementToken, confirmationToken);
			expect(paid.status).toBe(200);
			expect(await paid.json()).toMatchObject({
				amountPaidMinor: 3000,
				paidExpenseCount: 1,
				replayed,
			});
		}
		const settled = await pay(reimbursementToken, "outdated");
		expect(await settled.json()).toEqual(hiddenError);
	});

	it("withholds the review and rejects a stale confirmation for a legacy foreign expense", async () => {
		state.auth.mockResolvedValue(FINANCE_SESSION);
		const expense = {
			amountMinor: 3000,
			expenseDate: "2026-07-12",
			kindId: "kind-other",
			name: "Internet",
			paidByParticipantId: "participant_camila",
			participantIds: ["participant_alvaro", "participant_camila"],
			splitMode: "open",
			shareAllocations: [
				{ participantId: "participant_alvaro", shareAmountMinor: 1500 },
				{ participantId: "participant_camila", shareAmountMinor: 1500 },
			],
		};
		const created = await createExpenseRoute(
			new Request("https://expenses.example/api/expenses", {
				method: "POST",
				body: JSON.stringify(expense),
			}),
		);
		expect(created.status).toBe(201);
		const { id: expenseId } = (await created.json()) as { id: string };
		const context = { params: Promise.resolve({ paidToParticipantId: "participant_camila" }) };
		const path = "https://expenses.example/api/reimbursements/pay-all/participant_camila";
		const preview = () => previewPayAllRoute(new Request(path), context);
		const { confirmationToken, obligations } = (await (await preview()).json()) as {
			confirmationToken: string;
			obligations: { shareId: string }[];
		};
		const id = obligations[0].shareId;
		const shareContext = { params: Promise.resolve({ id }) };
		const shareRequest = (operation: string, body: unknown) =>
			new Request(`https://expenses.example/api/expense-shares/${id}/${operation}`, {
				method: operation === "proof" ? "PUT" : "PATCH",
				body: JSON.stringify(body),
			});
		await bindings.database.prepare("UPDATE expenses SET currency='USD'").run();
		const pay = await payAllRoute(
			new Request(path, {
				method: "POST",
				headers: { "x-payment-confirmation": confirmationToken },
			}),
			context,
		);
		for (const response of [
			await editExpenseRoute(
				new Request(`https://expenses.example/api/expenses/${expenseId}`, {
					method: "PATCH",
					body: JSON.stringify({ ...expense, name: "Internet hogar", currency: "CLP" }),
				}),
				{ params: Promise.resolve({ id: expenseId }) },
			),
			await preview(),
			pay,
			await changeAmount(shareRequest("amount", { shareAmountMinor: 500 }), shareContext),
			await changeStatus(shareRequest("status", { status: "paid" }), shareContext),
			await attachProof(shareRequest("proof", null), shareContext),
		]) {
			expect(response.status).toBe(422);
			expect(await response.json()).toEqual({
				code: "UNSUPPORTED_CURRENCY",
				message: expect.stringContaining("CLP"),
			});
		}
	});

	it("rejects forged image bytes and oversized streams without storing a receipt", async () => {
		const token = "f".repeat(43);
		await issue(token, ["expenses:write"]);
		const created = await createExpenseRoute(
			bearerRequest("/api/expenses", token, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					amountMinor: 3000,
					expenseDate: "2026-09-30",
					kindId: "kind-other",
					name: "File validation",
					paidByParticipantId: "participant_alvaro",
					participantIds: ["participant_alvaro"],
					sendEmailNotifications: false,
				}),
			}),
		);
		const expense = (await created.json()) as { id: string };
		const context = { params: Promise.resolve({ id: expense.id }) };
		for (const [bytes, declaredSize] of [
			[new TextEncoder().encode("fake image"), 10],
			[PNG_BYTES, 8],
		] as const) {
			const rejected = await uploadReceipt(
				bearerRequest(`/api/expenses/${expense.id}/receipt`, token, {
					method: "PUT",
					headers: {
						"content-type": "image/png",
						"x-receipt-filename": "receipt.png",
						"x-receipt-size": String(declaredSize),
					},
					body: bytes,
				}),
				context,
			);
			expect(rejected.status).toBe(400);
		}
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
		const accepted = await uploadReceipt(
			bearerRequest(`/api/expenses/${expense.id}/receipt`, token, {
				method: "PUT",
				headers: {
					"content-type": "image/png",
					"x-receipt-filename": "receipt.png",
					"x-receipt-size": String(PNG_BYTES.byteLength),
				},
				body: PNG_BYTES,
			}),
			context,
		);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toMatchObject({ hasReceipt: true });
	});
});
