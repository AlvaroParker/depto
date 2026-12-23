import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as publish } from "@/app/api/expense-drafts/[id]/publish/route";
import { POST as record } from "@/app/api/transfers/route";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { createExpense } from "@/lib/db/expenses";
import {
	createExpenseTool,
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
import { approveTestRedirect } from "../fixtures/redirects";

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
