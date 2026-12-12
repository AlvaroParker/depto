import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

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

import { createExpense } from "@/lib/db/expenses";
import { findExpenseReceipt } from "@/lib/db/receipts";
import { findShareByExpenseAndParticipant } from "@/lib/db/expense-shares";
import { acquireMcpFile } from "@/lib/mcp/files";
import { attachActorPaymentProof, attachMcpReceipt } from "@/lib/services/files";
import type { OAuthActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { PNG_BASE64, PNG_BYTES } from "../fixtures/files";
import {
	attachReceiptTool,
	createExpenseTool,
	markMyPaymentPaidWithProofTool,
	recordReimbursementTool,
} from "@/lib/mcp/tools";

describe("MCP private file services", () => {
	let bindings: TestBindings;
	let expenseId: string;
	const actor: OAuthActor = {
		clientId: "client",
		consentedScopes: new Set(["expenses:write", "reimbursements:write"]),
		displayName: "Camila",
		grantId: "grant",
		householdId: TEST_HOUSEHOLD_ID,
		householdName: "Casa de prueba",
		householdRole: "member",
		participantId: "participant_camila",
		scopes: new Set(["expenses:write", "reimbursements:write"]),
		source: "oauth",
		userId: "mcp-file-user",
		username: "camila",
	};

	beforeEach(async () => {
		bindings = await createTestBindings();
		state.database = bindings.database;
		state.receipts = bindings.receipts;
		await insertTestUser(bindings.database, {
			displayName: "Camila",
			id: "mcp-file-user",
			participantId: "participant_camila",
			username: "mcp-file-user",
		});
		const expense = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: 3000,
				currency: "CLP",
				description: null,
				expenseDate: "2026-07-12",
				kindId: "kind-other",
				name: "MCP files",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_alvaro", "participant_camila"],
				splitMode: "equal",
			},
			"mcp-file-user",
			bindings.database,
		);
		if (expense.err) throw expense.val;
		expenseId = expense.val.id;
	});

	afterEach(async () => {
		state.database = null;
		state.receipts = null;
		await bindings.dispose();
	});

	it("attaches and replaces receipts while cleaning the previous private object", async () => {
		const first = await acquireMcpFile(
			{ base64: PNG_BASE64, filename: "first.png", mimeType: "image/png" },
			new Set(["image/png"]),
		);
		expect(await attachMcpReceipt(actor, expenseId, first)).toBe("attached");
		const firstMetadata = await findExpenseReceipt(TEST_HOUSEHOLD_ID, expenseId, bindings.database);
		if (firstMetadata.err || !firstMetadata.val) throw new Error("Missing first receipt");
		expect(await bindings.receipts.get(firstMetadata.val.objectKey)).not.toBeNull();

		const second = await acquireMcpFile(
			{ base64: PNG_BASE64, filename: "second.png", mimeType: "image/png" },
			new Set(["image/png"]),
		);
		expect(await attachMcpReceipt(actor, expenseId, second)).toBe("attached");
		const secondMetadata = await findExpenseReceipt(
			TEST_HOUSEHOLD_ID,
			expenseId,
			bindings.database,
		);
		if (secondMetadata.err || !secondMetadata.val) throw new Error("Missing second receipt");
		expect(secondMetadata.val.filename).toBe("second.png");
		expect(secondMetadata.val.objectKey).not.toBe(firstMetadata.val.objectKey);
		expect(await bindings.receipts.get(firstMetadata.val.objectKey)).toBeNull();
	});

	it("keeps the original receipt when the uploader loses access before replacement", async () => {
		const file = { bytes: PNG_BYTES, contentType: "image/png", filename: "original.png" };
		expect(await attachMcpReceipt(actor, expenseId, file)).toBe("attached");
		const original = (
			await findExpenseReceipt(actor.householdId, expenseId, bindings.database)
		).unwrap()!;
		await bindings.database
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(actor.participantId)
			.run();
		expect(await attachMcpReceipt(actor, expenseId, { ...file, filename: "new.png" })).toBe(
			"failed",
		);
		expect(await attachActorPaymentProof(expenseId, file, actor)).toBeNull();
		expect(
			(await findExpenseReceipt(actor.householdId, expenseId, bindings.database)).unwrap(),
		).toEqual(original);
		expect((await bindings.receipts.list()).objects.map(({ key }) => key)).toEqual([
			original.objectKey,
		]);
	});

	it.each([
		["receipt", "SELECT receipt_object_key AS object_key FROM expenses WHERE id = ?"],
		["payment", "SELECT object_key FROM expense_share_payment_proofs"],
		["transfer", "SELECT proof_key AS object_key FROM reimbursements"],
	] as const)(
		"keeps a %s file and asks for verification if D1 commits after the reply",
		async (kind, sql) => {
			const db = bindings.database;
			const file = { base64: PNG_BASE64, filename: "feria.png", mimeType: "image/png" };
			const transfer = {
				amountMinor: 500,
				idempotencyKey: "pago-feria",
				paidToParticipantId: "participant_alvaro",
			};
			let finish: () => Promise<unknown> = () => {
				throw new Error("Expected a pending write");
			};
			const interrupt = async (commit: () => Promise<unknown>) => {
				finish = commit;
				throw new Error("Lost write response");
			};
			// A receipt uses one conditional update. Payments store the proof and the money together.
			state.database = {
				batch: (statements: D1PreparedStatement[]) => interrupt(() => db.batch(statements)),
				prepare: (query: string) => {
					const statement = db.prepare(query);
					if (!query.startsWith("UPDATE expenses SET receipt_object_key")) return statement;
					return {
						bind: (...values: unknown[]) => ({
							run: () => interrupt(() => statement.bind(...values).run()),
						}),
					};
				},
			} as unknown as D1Database;
			const response = await (kind === "receipt"
				? attachReceiptTool(expenseId, file, actor)
				: kind === "payment"
					? markMyPaymentPaidWithProofTool(expenseId, file, actor)
					: recordReimbursementTool(transfer, file, actor));
			state.database = db;
			await finish();
			expect(response.structuredContent).toMatchObject({
				code: "TEMPORARILY_UNAVAILABLE",
				message: expect.stringMatching(/no pudimos confirmar.*revisa/i),
			});
			const query = db.prepare(sql);
			const key = await (kind === "receipt" ? query.bind(expenseId) : query).first<string>(
				"object_key",
			);
			expect(key).toBeTruthy();
			expect(await bindings.receipts.get(key!)).not.toBeNull();
			if (kind === "transfer")
				expect(
					(await recordReimbursementTool(transfer, file, actor)).structuredContent,
				).toMatchObject({
					replayed: true,
					payment: { proofAttached: true, amountMinor: 500, remainingMinor: 1000 },
				});
		},
	);

	it("atomically marks the caller share paid with safe proof metadata", async () => {
		const proof = await acquireMcpFile(
			{ base64: PNG_BASE64, filename: "proof.png", mimeType: "image/png" },
			new Set(["image/png"]),
		);
		const updated = await attachActorPaymentProof(expenseId, proof, actor);
		expect(updated).toMatchObject({
			participant: { id: "participant_camila" },
			paymentProof: { contentType: "image/png", filename: "proof.png" },
			status: "paid",
		});
		const stored = await findShareByExpenseAndParticipant(
			TEST_HOUSEHOLD_ID,
			expenseId,
			"participant_camila",
			bindings.database,
		);
		if (stored.err) throw stored.val;
		expect(stored.val?.status).toBe("paid");
	});
	it("preserves the new receipt if cleaning the previous object fails", async () => {
		const file = { bytes: PNG_BYTES, contentType: "image/png", filename: "first.png" };
		expect(await attachMcpReceipt(actor, expenseId, file)).toBe("attached");
		state.receipts = new Proxy(bindings.receipts, {
			get(target, key) {
				if (key === "delete")
					return async () => {
						throw new Error("cleanup failed");
					};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		expect(
			await attachMcpReceipt(actor, expenseId, {
				...file,
				filename: "replacement.png",
			}),
		).toBe("attached");
		const metadata = await findExpenseReceipt(TEST_HOUSEHOLD_ID, expenseId, bindings.database);
		if (metadata.err || !metadata.val) throw new Error("Missing receipt");
		expect(metadata.val.filename).toBe("replacement.png");
		expect(await bindings.receipts.get(metadata.val.objectKey)).not.toBeNull();
	});
	it("retries receipt attachment without duplicating the expense or replacing an existing receipt", async () => {
		const input = {
			idempotencyKey: "receipt-retry",
			amountMinor: 3000,
			expenseDate: "2026-09-30",
			kindId: "kind-other",
			name: "Retry receipt",
			paidByParticipantId: "participant_alvaro",
			participantIds: ["participant_alvaro", "participant_camila"],
			sendEmailNotifications: false,
		};
		const first = await createExpenseTool(
			{
				...input,
				receiptInline: { base64: btoa("invalid"), filename: "receipt.png", mimeType: "image/png" },
			},
			actor,
		);
		expect(first.structuredContent).toMatchObject({
			replayed: false,
			warning: expect.any(String),
			expense: { hasReceipt: false },
		});
		const second = await createExpenseTool(
			{
				...input,
				receiptInline: { base64: PNG_BASE64, filename: "receipt.png", mimeType: "image/png" },
			},
			actor,
		);
		expect(second.structuredContent).toMatchObject({
			replayed: true,
			expense: { hasReceipt: true, receiptFilename: "receipt.png" },
		});
		const third = await createExpenseTool(
			{
				...input,
				receiptInline: { base64: PNG_BASE64, filename: "different.png", mimeType: "image/png" },
			},
			actor,
		);
		expect(third.structuredContent).toMatchObject({
			replayed: true,
			expense: { receiptFilename: "receipt.png" },
		});
		const count = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM expenses WHERE name = 'Retry receipt'")
			.first<{ count: number }>();
		expect(count?.count).toBe(1);
	});
});
