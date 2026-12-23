import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as publish } from "@/app/api/expense-drafts/[id]/publish/route";
import { POST as confirm } from "@/app/api/settlements/[id]/payment/route";
import { POST as record } from "@/app/api/transfers/route";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { createExpense } from "@/lib/db/expenses";
import { getRedirectReview, resolveRedirect } from "@/lib/db/redirect-payment";
import { pendingRedirect } from "@/lib/db/settlements";
import { attachTransferProof } from "@/lib/db/transfer-history";
import { applyTransfer, previewTransferApplication, voidTransfer } from "@/lib/db/transfers";
import {
	createExpenseTool,
	getExpenseTool,
	getExpenseHistoryTool,
	updateExpenseTool,
	markMyPaymentPaidWithProofTool,
	payAllMyDebtTool,
	recordReimbursementTool,
	setMyPaymentStatusTool,
} from "@/lib/mcp/tools";
import { previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { createDraftForActor } from "@/lib/services/expense-drafts";
import { reviewActorTransfer } from "@/lib/services/transfers";
import type { OAuthActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { PNG_BASE64, PNG_BYTES } from "../fixtures/files";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { applyTestRedirect, approveTestRedirect, reverseTestRedirect } from "../fixtures/redirects";

let bindings: TestBindings;
vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: bindings.database, RECEIPTS: bindings.receipts }),
	getDatabase: () => bindings.database,
}));
vi.mock("@/auth", () => ({
	auth: async () => ({
		user: { id: payer.userId, displayName: payer.displayName, username: payer.username },
	}),
}));

const [payer, original, recipient] = ["alvaro", "camila", "trinidad"].map(
	(username): OAuthActor => ({
		username,
		displayName: username,
		householdId,
		householdName: "Casa",
		householdRole: "member",
		participantId: "participant_" + username,
		userId: "user_" + username,
		clientId: "client",
		grantId: "grant",
		consentedScopes: new Set(["expenses:write", "reimbursements:write"]),
		scopes: new Set(["expenses:write", "reimbursements:write"]),
		source: "oauth",
	}),
);
const proof = { base64: PNG_BASE64, filename: "pago.png", mimeType: "image/png" };
const exact = {
	amountMinor: 500,
	paidToParticipantId: original.participantId,
	idempotencyKey: "exact",
};
const refusal = {
	code: "REDIRECT_REVIEW_REQUIRED",
	message: expect.stringMatching(/Revisa el pago pendiente en Simplificar deudas/),
};

function purchase(debtor: OAuthActor, creditor: OAuthActor) {
	return {
		amountMinor: 3000,
		currency: "CLP" as const,
		expenseDate: "2026-07-12",
		kindId: "kind-other",
		name: "Cuenta",
		paidByParticipantId: creditor.participantId,
		participantIds: [debtor.participantId],
		sendEmailNotifications: false,
	};
}

async function owe(debtor: OAuthActor, creditor: OAuthActor) {
	const expense = (
		await createExpense(householdId, purchase(debtor, creditor), creditor.userId)
	).unwrap();
	return { expenseId: expense.id, shareId: expense.shares[0].id };
}

async function bulk(creditor: OAuthActor) {
	const paidToParticipantId = creditor.participantId;
	const result = (await previewActorBulkPayment(paidToParticipantId, payer)).unwrap();
	if (result.kind !== "preview" || !result.preview.confirmationToken)
		throw new Error("Expected debt");
	return { paidToParticipantId, confirmationToken: result.preview.confirmationToken };
}

describe("reviewing a pending redirected payment", () => {
	let path: string[];
	let expenseId: string;
	const approve = () =>
		approveTestRedirect(bindings.database, path, 2000, new Date().toISOString());
	const keys = async () => (await bindings.receipts.list()).objects.map(({ key }) => key);

	beforeEach(async () => {
		bindings = await createTestBindings();
		for (const { userId, participantId } of [payer, original, recipient])
			await insertTestUser(bindings.database, { id: userId, participantId });
		const first = await owe(payer, original);
		expenseId = first.expenseId;
		path = [first.shareId, (await owe(original, recipient)).shareId];
	});
	afterEach(async () => bindings.dispose());

	it.each(["mark", "bulk"] as const)(
		"acknowledges an existing %s without paying twice",
		async (source) => {
			const db = bindings.database;
			const { expenseId } = await owe(payer, recipient);
			if (source === "mark") {
				await setMyPaymentStatusTool(expenseId, "paid", payer);
				await setMyPaymentStatusTool(expenseId, "pending", payer);
			} else {
				await payAllMyDebtTool(await bulk(recipient), undefined, payer);
			}
			const transfer = (await db
				.prepare("SELECT id,amount_minor FROM reimbursements WHERE source=?")
				.bind(source)
				.first<{ id: string; amount_minor: number }>())!;
			expect(transfer.amount_minor).toBe(3000);
			const id = await approveTestRedirect(db, path, 3000, new Date().toISOString());
			const review = (await getRedirectReview(payer, id))!;
			expect(review.matches).toMatchObject([{ id: transfer.id, canLink: 1 }]);
			const decision = {
				resolution: "recorded" as const,
				transferId: transfer.id,
				token: review.token,
			};
			for (const replayed of [false, true])
				expect((await resolveRedirect(payer, id, decision)).unwrap()).toEqual({
					kind: "saved",
					id,
					replayed,
				});
			expect(await pendingRedirect(payer)).toBeNull();
			const rows = await db
				.prepare("SELECT applied_minor,unapplied_minor,settled_minor FROM reimbursement_totals")
				.all();
			expect(rows.results).toEqual([
				{
					applied_minor: source === "bulk" ? 3000 : 0,
					unapplied_minor: source === "bulk" ? 0 : 3000,
					settled_minor: 0,
				},
			]);
		},
	);

	it("lets the payer resolve an already signed chain even when proposals are unavailable", async () => {
		const id = await approve();
		expect(await getRedirectReview(original, id)).toBeNull();
		const review = await getRedirectReview(payer, id);
		const url = `https://expenses.example/api/settlements/${id}/payment`;
		const submit = () =>
			confirm(
				new Request(url, {
					method: "POST",
					body: JSON.stringify({
						resolution: "applied",
						token: review!.token,
						paidOn: "2026-07-18",
					}),
				}),
				{ params: Promise.resolve({ id }) },
			);
		for (const replayed of [false, true]) {
			const response = await submit();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ id, replayed });
		}
		expect(await pendingRedirect(payer)).toBeNull();
		expect(
			await bindings.database
				.prepare("SELECT settled_minor FROM reimbursement_totals")
				.first("settled_minor"),
		).toBe(2000);
		expect(
			(await recordReimbursementTool(exact, undefined, payer)).structuredContent,
		).toMatchObject({
			payment: { amountMinor: 500 },
		});
	});

	it("keeps a redirected payment private after correction while the shared debt stays visible", async () => {
		const db = bindings.database;
		const { transferId, settlementId } = await applyTestRedirect(
			db,
			path,
			2000,
			"2026-07-17T12:00:00.000Z",
			"2026-07-15",
		);
		expect(
			(
				await attachTransferProof(payer, transferId, {
					objectKey: "proof-redirect",
					filename: "proof.png",
					contentType: "image/png",
					sizeBytes: PNG_BYTES.byteLength,
				})
			).unwrap(),
		).toBe("attached");
		await reverseTestRedirect(db, settlementId, "2026-07-18T12:00:00.000Z");
		const target = await owe(payer, recipient);
		const input = { transferId, expenseIds: [target.expenseId] };
		const preview = (await previewTransferApplication(payer, input)).unwrap();
		if (preview.kind !== "preview") throw new Error("Missing payment preview");
		const applied = (
			await applyTransfer(payer, { ...input, confirmationToken: preview.confirmationToken! })
		).unwrap();
		if (applied.kind !== "done") throw new Error("Transfer was not applied");
		const read = async (actor: OAuthActor) => {
			const reader: OAuthActor = {
				...actor,
				scopes: new Set(["expenses:read"]),
				consentedScopes: new Set(["expenses:read"]),
			};
			return {
				detail: (await getExpenseTool(target.expenseId, reader)).structuredContent,
				history: (await getExpenseHistoryTool({ expenseId: target.expenseId }, reader))
					.structuredContent,
				preview: (await updateExpenseTool(target.expenseId, { amountMinor: 1000 }, reader, true))
					.structuredContent,
			};
		};
		for (const actor of [payer, recipient]) {
			const { detail, history } = await read(actor);
			expect(detail).toMatchObject({
				expense: {
					reimbursements: [{ id: transferId, paidOn: "2026-07-15", proofAttached: true }],
				},
			});
			expect(JSON.stringify(history)).toContain(transferId);
		}
		const shared = await read(original);
		expect(shared.detail).toMatchObject({
			expense: { shares: [{ remainingMinor: 1000 }], reimbursements: [] },
		});
		expect(shared.history).toMatchObject({
			events: expect.arrayContaining([
				expect.objectContaining({
					action: "reimbursement_recorded",
					after: expect.objectContaining({ amountMinor: 2000 }),
				}),
			]),
		});
		expect(JSON.stringify(shared)).not.toContain(transferId);
		expect(shared.preview).toMatchObject({
			preview: {
				changes: expect.arrayContaining([
					expect.objectContaining({ participantId: payer.participantId, releasedMinor: 1000 }),
				]),
			},
		});
		const payment = applied.transfer.allocations.find((a) => !a.releasedAt)!;
		expect(
			(
				await voidTransfer(payer, {
					transferId,
					activeAllocations: [{ id: payment.id, remainingMinor: 1000, reimbursedMinor: 2000 }],
				})
			).unwrap().kind,
		).toBe("done");
		const after = await read(original);
		expect(after.detail).toMatchObject({ expense: { shares: [{ remainingMinor: 3000 }] } });
		expect(JSON.stringify(after)).not.toContain(transferId);
	});

	it("refuses both destinations after review and discards only the refused uploads", async () => {
		await owe(payer, recipient);
		const input = { ...exact, paidToParticipantId: recipient.participantId, paidOn: "2026-07-12" };
		const reviewed = (await reviewActorTransfer(payer, input)).unwrap();
		if (reviewed.kind !== "review") throw new Error("Expected review");
		const all = await bulk(original);
		await approve();

		const body = new FormData();
		body.set(
			"transfer",
			JSON.stringify({ ...input, confirmationToken: reviewed.review.confirmationToken }),
		);
		body.set("proof", new File([PNG_BYTES], proof.filename, { type: proof.mimeType }));
		const response = await record(
			new Request("https://expenses.example/api/transfers", { method: "POST", body }),
		);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual(refusal);
		for (const result of [
			await recordReimbursementTool(exact, proof, payer),
			await payAllMyDebtTool(all, proof, payer),
			await setMyPaymentStatusTool(expenseId, "paid", payer),
			await markMyPaymentPaidWithProofTool(expenseId, proof, payer),
		])
			expect(result.structuredContent).toEqual(refusal);
		expect(await keys()).toEqual([]);
		expect(await bulk(original)).toEqual(all);
		expect(await bindings.database.prepare("SELECT id FROM reimbursements").first()).toBeNull();
	});

	it("replays earlier exact and bulk confirmations with their original proofs", async () => {
		await owe(payer, recipient);
		const all = await bulk(recipient);
		const transfer = () => recordReimbursementTool(exact, proof, payer);
		const payAll = () => payAllMyDebtTool(all, proof, payer);
		const first = (await transfer()).structuredContent;
		const second = (await payAll()).structuredContent;
		const files = await keys();
		expect(files).toHaveLength(2);
		await approve();
		expect(
			(await recordReimbursementTool({ ...exact, idempotencyKey: "new" }, proof, payer))
				.structuredContent,
		).toEqual(refusal);
		expect((await transfer()).structuredContent).toEqual({ ...first, replayed: true });
		expect((await payAll()).structuredContent).toEqual({ ...second, replayed: true });
		expect(await keys()).toEqual(files);
	});

	it("keeps the draft open and hides the payer's review from another expense creator", async () => {
		const content = {
			...purchase(payer, original),
			name: "Otra compra",
			initialPaidParticipantIds: [payer.participantId],
		};
		const saved = await createDraftForActor(payer, content);
		if (saved.kind !== "created") throw new Error("Expected draft");
		const { id, version } = saved.draft;
		await approve();
		const response = await publish(
			new Request("https://expenses.example/api/expense-drafts/" + id + "/publish", {
				method: "POST",
				body: JSON.stringify({ version }),
			}),
			{ params: Promise.resolve({ id }) },
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ message: refusal.message });
		expect((await findExpenseDraft(payer, id)).unwrap()?.draft).toMatchObject({
			status: "open",
			version,
		});
		const result = await createExpenseTool({ ...content, idempotencyKey: "reported" }, original);
		expect(result.structuredContent).toMatchObject({
			code: "VALIDATION_ERROR",
			message: expect.stringMatching(/pendiente/),
		});
		expect(JSON.stringify(result)).not.toMatch(
			/Simplificar deudas|REDIRECT_REVIEW_REQUIRED|trinidad/i,
		);
		expect(
			await bindings.database
				.prepare("SELECT id FROM expenses WHERE name = ?")
				.bind(content.name)
				.first(),
		).toBeNull();
	});
});
