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
import { paymentReview } from "@/lib/const/payment-proofs";
import { findExpenseReceipt } from "@/lib/db/receipts";
import { findShareByExpenseAndParticipant } from "@/lib/db/expense-shares";
import * as context from "@/lib/mcp/context";
import * as reimbursements from "@/lib/services/reimbursements";
import { acquireMcpFile } from "@/lib/mcp/files";
import { previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { attachMcpReceipt, attachPaymentProofToShare } from "@/lib/services/files";
import type { OAuthActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { PNG_BASE64, PNG_BYTES } from "../fixtures/files";
import {
	attachReceiptTool,
	createExpenseTool,
	markMyPaymentPaidWithProofTool,
	payAllMyDebtTool,
	recordReimbursementTool,
	updateExpenseTool,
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
		vi.restoreAllMocks();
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
		expect(await attachPaymentProofToShare((await myShare()).id, file, actor)).toEqual({
			kind: "forbidden",
		});
		expect(
			(await findExpenseReceipt(actor.householdId, expenseId, bindings.database)).unwrap(),
		).toEqual(original);
		expect((await bindings.receipts.list()).objects.map(({ key }) => key)).toEqual([
			original.objectKey,
		]);
	});

	const proofFile = { base64: PNG_BASE64, filename: "pago.png", mimeType: "image/png" };
	const myShare = async () =>
		(
			await findShareByExpenseAndParticipant(
				actor.householdId,
				expenseId,
				actor.participantId,
				bindings.database,
			)
		).unwrap()!;

	it("keeps a newer proof on the same payment if it changes while checking the reviewed share", async () => {
		await markMyPaymentPaidWithProofTool(expenseId, proofFile, actor);
		const share = await myShare();
		const review = paymentReview(share);
		const resolve = reimbursements.resolveReviewedShare;
		vi.spyOn(reimbursements, "resolveReviewedShare").mockImplementationOnce(async (...args) => {
			const reviewed = await resolve(...args);
			await markMyPaymentPaidWithProofTool(
				expenseId,
				{ ...proofFile, filename: "final.png" },
				actor,
				0,
				share.id,
				review,
			);
			return reviewed;
		});
		const attempt = await markMyPaymentPaidWithProofTool(
			expenseId,
			proofFile,
			actor,
			0,
			share.id,
			review,
		);
		expect(attempt.structuredContent).toMatchObject({ code: "PAYMENT_CHANGED" });
		expect((await myShare()).paymentProof?.filename).toBe("final.png");
	});

	it("rejects a stale proof amount before reading a file for an already paid share", async () => {
		const share = await myShare();
		const attach = () =>
			markMyPaymentPaidWithProofTool(expenseId, proofFile, actor, share.remainingMinor, share.id);
		expect((await attach()).isError).not.toBe(true);
		const read = vi.spyOn(context, "acquireFile");
		expect((await attach()).structuredContent).toMatchObject({ code: "SHARE_CHANGED" });
		expect(read).not.toHaveBeenCalled();
		expect((await bindings.receipts.list()).objects).toHaveLength(1);
	});

	it("refuses a proof when a correction replaces the debt during file acquisition", async () => {
		const previous = await myShare();
		const acquire = context.acquireFile;
		vi.spyOn(context, "acquireFile").mockImplementationOnce(async (...args) => {
			const file = await acquire(...args);
			await updateExpenseTool(
				expenseId,
				{
					amountMinor: 10_000,
					paidByParticipantId: "participant_trinidad",
				},
				actor,
			);
			return file;
		});
		const attempt = await markMyPaymentPaidWithProofTool(expenseId, proofFile, actor);
		const corrected = await myShare();
		expect(corrected.id).not.toBe(previous.id);
		expect(attempt.structuredContent).toMatchObject({ code: "PAYMENT_CHANGED" });
		expect(corrected).toMatchObject({
			remainingMinor: 5_000,
			status: "pending",
			paymentProof: null,
		});
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
	});

	it.each(["share", "transfer"])("reports lost access during a %s proof upload", async (kind) => {
		const db = bindings.database;
		state.receipts = {
			delete: bindings.receipts.delete.bind(bindings.receipts),
			put: async (key: string, value: ArrayBuffer) => {
				const stored = await bindings.receipts.put(key, value);
				await db
					.prepare("UPDATE participants SET active = 0 WHERE id = ?")
					.bind(actor.participantId)
					.run();
				return stored;
			},
		} as unknown as R2Bucket;
		const action =
			kind === "share"
				? markMyPaymentPaidWithProofTool(expenseId, proofFile, actor)
				: recordReimbursementTool(
						{
							paidToParticipantId: "participant_alvaro",
							amountMinor: 500,
							idempotencyKey: "interrupted-transfer",
						},
						proofFile,
						actor,
					);
		expect((await action).structuredContent).toMatchObject({ code: "FORBIDDEN" });
		expect((await myShare()).remainingMinor).toBe(1_500);
		expect((await bindings.receipts.list()).objects).toEqual([]);
	});

	it.each(["partial payment", "replacement proof"])(
		"checks for a concurrent %s inside the payment batch",
		async (change) => {
			const db = bindings.database;
			const replacing = change === "replacement proof";
			if (replacing) await markMyPaymentPaidWithProofTool(expenseId, proofFile, actor);
			const share = await myShare();
			const attach = () =>
				markMyPaymentPaidWithProofTool(
					expenseId,
					proofFile,
					actor,
					share.remainingMinor,
					share.id,
					paymentReview(share),
				);
			const currentProof = () =>
				db
					.prepare("SELECT object_key FROM expense_share_payment_proofs WHERE share_id IS NOT NULL")
					.first<string>("object_key");
			const original = await currentProof();
			// Intervene after storage and the last preflight. A same-name replacement
			// changes only the upload identity, not the amount or the payment status.
			let winner: string | null = null;
			state.database = {
				prepare: (sql: string) => db.prepare(sql),
				batch: async (statements: D1PreparedStatement[]) => {
					state.database = db;
					if (replacing) {
						await attach();
						winner = await currentProof();
					} else {
						await recordReimbursementTool(
							{
								amountMinor: 500,
								idempotencyKey: "pago-parcial",
								paidToParticipantId: "participant_alvaro",
							},
							undefined,
							actor,
						);
					}
					return db.batch(statements);
				},
			} as unknown as D1Database;
			expect((await attach()).structuredContent).toMatchObject({ code: "PAYMENT_CHANGED" });
			expect((await myShare()).remainingMinor).toBe(replacing ? 0 : 1_000);
			if (replacing) {
				expect(original).toBeTruthy();
				expect(winner).toBeTruthy();
				expect(winner).not.toBe(original);
				expect(await currentProof()).toBe(winner);
			}
			// The ledger keeps the previous proof as evidence. Only the losing upload is removed.
			const expected = replacing ? [original, winner].sort() : [];
			expect(
				await db
					.prepare("SELECT object_key FROM reimbursement_proofs ORDER BY object_key")
					.all<{ object_key: string }>()
					.then(({ results }) => results.map(({ object_key }) => object_key)),
			).toEqual(expected);
			expect((await bindings.receipts.list()).objects.map(({ key }) => key).sort()).toEqual(
				expected,
			);
		},
	);

	it.each([
		["creation", null],
		["correction", null],
		["receipt", "SELECT receipt_object_key AS object_key FROM expenses WHERE id = ?"],
		["payment", "SELECT object_key FROM expense_share_payment_proofs"],
		["bulk payment", "SELECT object_key FROM expense_share_payment_proofs"],
		["transfer", "SELECT proof_key AS object_key FROM reimbursements"],
	] as const)(
		"reports an unconfirmed %s and preserves any file if D1 commits after the reply",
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
				state.database = db;
				finish = commit;
				throw new Error("Lost write response");
			};
			// Let the bulk preview and expense snapshot read normally. Lose the reply to the
			// write, including the single conditional update used to attach a receipt.
			let writing = false;
			const delayed = {
				batch: (statements: D1PreparedStatement[]) =>
					writing ? interrupt(() => db.batch(statements)) : db.batch(statements),
				prepare: (query: string) => {
					writing ||= /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(query);
					const statement = db.prepare(query);
					if (!query.startsWith("UPDATE expenses SET receipt_object_key")) return statement;
					return {
						bind: (...values: unknown[]) => ({
							run: () => interrupt(() => statement.bind(...values).run()),
						}),
					};
				},
			} as unknown as D1Database;
			state.database = delayed;
			const creation = {
				idempotencyKey: "feria-demorada",
				amountMinor: 3_000,
				expenseDate: "2026-09-30",
				kindId: "kind-other",
				name: "Feria",
				paidByParticipantId: "participant_alvaro",
				participantIds: ["participant_camila"],
				sendEmailNotifications: false,
			};
			const operations = {
				creation: () => createExpenseTool(creation, actor),
				correction: () => updateExpenseTool(expenseId, { amountMinor: 8_000 }, actor),
				receipt: () => attachReceiptTool(expenseId, file, actor),
				payment: () => markMyPaymentPaidWithProofTool(expenseId, file, actor),
				"bulk payment": async () => {
					const { paidToParticipantId } = transfer;
					const review = (await previewActorBulkPayment(paidToParticipantId, actor)).unwrap();
					if (review.kind !== "preview" || !review.preview.confirmationToken)
						throw new Error("Expected a payment to confirm");
					return payAllMyDebtTool(
						{ paidToParticipantId, confirmationToken: review.preview.confirmationToken },
						file,
						actor,
					);
				},
				transfer: () => recordReimbursementTool(transfer, file, actor),
			};
			const response = await operations[kind]();
			await finish();
			if (kind === "bulk payment")
				expect(response.structuredContent?.message).toMatch(/mismo confirmationToken/);
			expect(response.structuredContent).toMatchObject({
				code: "TEMPORARILY_UNAVAILABLE",
				message: expect.stringMatching(
					kind === "creation"
						? /no pudimos confirmar.*misma clave.*mismos datos/i
						: /no pudimos confirmar.*revisa/i,
				),
			});
			if (kind === "creation") {
				expect((await operations.creation()).structuredContent).toMatchObject({ replayed: true });
				expect(
					await db.prepare("SELECT count(*) AS n FROM expenses WHERE name = 'Feria'").first("n"),
				).toBe(1);
				return;
			}
			if (kind === "correction") {
				expect((await myShare()).shareAmountMinor).toBe(4_000);
				return;
			}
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
		const updated = await attachPaymentProofToShare((await myShare()).id, proof, actor);
		expect(updated).toMatchObject({
			kind: "attached",
			share: {
				participant: { id: "participant_camila" },
				paymentProof: { contentType: "image/png", filename: "proof.png" },
				status: "paid",
			},
		});
		expect((await myShare()).status).toBe("paid");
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
