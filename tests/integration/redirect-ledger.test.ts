import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense } from "@/lib/db/expenses";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { findAgreement, pendingRedirect } from "@/lib/db/settlements";
import { findTransferDetail, listTransfers } from "@/lib/db/transfer-history";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import {
	prepareAgreement,
	prepareApplication,
	prepareClosing,
	prepareOffsetProposal,
	prepareReversalProposal,
	writeAs,
} from "../fixtures/debt-offsets";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import {
	applyTestRedirect,
	approveTestRedirect,
	prepareRedirectPayment,
	prepareRedirectResolution,
	proposeTestRedirect,
} from "../fixtures/redirects";

const people = ["alvaro", "camila", "trinidad"].map((name) => ({
	householdId,
	participantId: "participant_" + name,
	userId: "user_" + name,
}));
const [payer, middle, recipient] = people;
const at = "2026-10-08T14:00:00.000Z";
const paidOn = "2026-10-08";
const later = "2026-10-09T14:00:00.000Z";

describe("redirect ledger", () => {
	let bindings: TestBindings;
	let db: D1Database;
	let shareIds: string[];

	async function owe(debtor: typeof payer, creditor: typeof payer, amount: number) {
		const expense = (
			await createExpense(
				householdId,
				{
					amountMinor: 2 * amount,
					currency: "CLP",
					expenseDate: "2026-10-01",
					kindId: "kind-other",
					name: "Cuenta",
					paidByParticipantId: creditor.participantId,
					participantIds: [debtor.participantId, creditor.participantId],
				},
				creditor.userId,
				db,
			)
		).unwrap();
		return expense.shares.find((share) => share.participant.id === debtor.participantId)!.id;
	}

	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const { userId, participantId } of people)
			await insertTestUser(db, { id: userId, participantId });
		shareIds = [await owe(payer, middle, 3000), await owe(middle, recipient, 2000)];
	});
	afterEach(async () => bindings.dispose());

	const balances = async () =>
		(
			await db
				.prepare(
					`SELECT remaining_minor AS owed, uncovered_minor AS gap FROM expense_shares s
		JOIN expense_share_coverage c ON c.share_id = s.id JOIN json_each(?) j ON j.value = s.id
		ORDER BY j.key`,
				)
				.bind(JSON.stringify(shareIds))
				.all()
		).results;
	const transfers = async () =>
		(
			await db
				.prepare(
					`SELECT r.id, r.debtor_id AS payer, r.creditor_id AS recipient, r.paid_on AS paidOn,
		        t.applied_minor AS applied, t.settled_minor AS settled, t.unapplied_minor AS unused
		 FROM reimbursements r JOIN reimbursement_totals t ON t.reimbursement_id = r.id`,
				)
				.all()
		).results;

	it("requires the final recipient as well as the original debtors and never applies on approval", async () => {
		const proposal = prepareOffsetProposal(db, payer, at, {
			id: "missing",
			shareIds,
			amountMinor: 2000,
		});
		await writeAs(db, payer, at, [
			...proposal,
			db
				.prepare(
					"INSERT INTO settlement_redirects(settlement_id,payer_id,recipient_id) VALUES ('missing',?,?)",
				)
				.bind(payer.participantId, recipient.participantId),
		]);
		await expect(
			writeAs(db, payer, at, [prepareAgreement(db, payer, at, "missing")]),
		).rejects.toThrow(/settlement_changed/);
		const id = await proposeTestRedirect(db, shareIds, 2000, at);
		await writeAs(db, payer, at, [prepareAgreement(db, payer, at, id)]);
		await writeAs(db, middle, later, [prepareAgreement(db, middle, later, id)]);
		expect(await pendingRedirect(payer, db)).toBeNull();
		await expect(
			writeAs(db, payer, later, [prepareRedirectResolution(db, id, later, "not_sent", null)]),
		).rejects.toThrow(/settlement_changed/);
		// The request with the earlier clock reading happened to commit last.
		await writeAs(db, recipient, at, [prepareAgreement(db, recipient, at, id)]);
		expect(await pendingRedirect(payer, db)).toEqual({ id });
		expect(
			await db
				.prepare("SELECT last_signature_at FROM redirect_status WHERE settlement_id = ?")
				.bind(id)
				.first("last_signature_at"),
		).toBe(later);
		await expect(writeAs(db, payer, at, [prepareApplication(db, payer, at, id)])).rejects.toThrow(
			/settlement_changed/,
		);
		await expect(
			writeAs(db, payer, at, [prepareClosing(db, payer, at, id, "withdrawn")]),
		).rejects.toThrow(/settlement_changed/);
		await expect(
			writeAs(db, middle, later, [prepareRedirectResolution(db, id, later, "not_sent", null)]),
		).rejects.toThrow(/settlement_changed/);
		expect(await balances()).toEqual([
			{ owed: 3000, gap: 0 },
			{ owed: 2000, gap: 0 },
		]);
		expect(await transfers()).toEqual([]);
		await writeAs(db, payer, later, [prepareRedirectResolution(db, id, later, "not_sent", null)]);
		expect(
			await db
				.prepare("SELECT close_reason FROM settlements WHERE id = ?")
				.bind(id)
				.first("close_reason"),
		).toBe("withdrawn");
	});

	it("blocks both possible duplicate payments until reviewed, even when approved chains overlap", async () => {
		const first = await approveTestRedirect(db, shareIds, 2000, at);
		const other = await approveTestRedirect(db, shareIds, 1000, at);
		const mark = () =>
			writeAs(db, payer, later, [
				db
					.prepare(
						`UPDATE expense_shares SET status = 'paid', paid_at = ?, marked_by_user_id = ?
				 WHERE id = ?`,
					)
					.bind(later, payer.userId, shareIds[0]),
			]);
		await expect(mark()).rejects.toThrow(/redirect_review_required/);
		for (const key of ["ordinary-key", " redirect:another-household"]) {
			await expect(
				writeAs(db, payer, later, [
					db
						.prepare(
							`INSERT INTO reimbursements
					 (id, household_id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, created_at, paid_on)
					 VALUES ('new', ?, ?, ?, ?, ?, 'hash', 2000, ?, ?)`,
						)
						.bind(
							householdId,
							payer.userId,
							payer.participantId,
							recipient.participantId,
							key,
							later,
							paidOn,
						),
				]),
			).rejects.toThrow(/redirect_review_required/);
		}
		await writeAs(db, payer, later, [
			prepareRedirectPayment(db, first, "money", later, paidOn),
			prepareRedirectResolution(db, first, later, "applied", "money"),
		]);
		// The second agreement has gone stale. It still needs a review before another payment.
		await expect(mark()).rejects.toThrow(/redirect_review_required/);
		await writeAs(db, payer, later, [
			prepareRedirectResolution(db, other, later, "not_sent", null),
		]);
		await mark();
		expect(await balances()).toEqual([
			{ owed: 0, gap: 0 },
			{ owed: 0, gap: 0 },
		]);
		expect(await transfers()).toHaveLength(2);
	});

	it.each(["active", "cancel", "archive"])(
		"never spends an ordinary %s payment on a redirect",
		async (state) => {
			const direct = await owe(payer, recipient, 2000);
			const payment = await recordReimbursement(
				{
					idempotencyKey: "direct",
					amountMinor: 2000,
					paidToParticipantId: recipient.participantId,
					paidOn,
				},
				payer,
				"hash",
				null,
				db,
			);
			if (payment.kind !== "recorded") throw new Error(payment.kind);
			const transferId = payment.payment.id;
			if (state !== "active") {
				await writeAs(db, payer, at, [
					db
						.prepare(
							"UPDATE expenses SET deleted_at = ? WHERE id = (SELECT expense_id FROM expense_shares WHERE id = ?)",
						)
						.bind(at, direct),
					db
						.prepare(
							`INSERT INTO payment_decisions(allocation_id,decision,decided_at,actor_user_id,reviewed_version)
					 SELECT id, ?, ?, ?, 1 FROM reimbursement_allocations WHERE reimbursement_id = ?`,
						)
						.bind(state, at, payer.userId, transferId),
				]);
			}
			const id = await approveTestRedirect(db, shareIds, 2000, at);
			await expect(
				writeAs(db, payer, later, [
					prepareRedirectResolution(db, id, later, "applied", transferId),
				]),
			).rejects.toThrow(/settlement_changed/);
			if (state === "active") {
				await writeAs(db, payer, later, [
					prepareRedirectResolution(db, id, later, "recorded", transferId),
				]);
			}
			expect(await transfers()).toMatchObject([
				{ id: transferId, applied: state === "active" ? 2000 : 0, settled: 0, unused: 0 },
			]);
			expect(await balances()).toEqual([
				{ owed: 3000, gap: 0 },
				{ owed: 2000, gap: 0 },
			]);
		},
	);

	it("can acknowledge an unused standalone transfer, but never treats it as new funding", async () => {
		await writeAs(db, payer, at, [
			db
				.prepare(
					`INSERT INTO reimbursements
					 (id, household_id, user_id, debtor_id, creditor_id, idempotency_key, request_hash,
					  amount_minor, created_at, paid_on)
					 VALUES ('old', ?, ?, ?, ?, 'ordinary', 'hash', 2000, ?, ?)`,
				)
				.bind(householdId, payer.userId, payer.participantId, recipient.participantId, at, paidOn),
		]);
		const id = await approveTestRedirect(db, shareIds, 2000, at);
		const link = (resolution: "applied" | "unapplied" | "recorded") =>
			writeAs(db, payer, later, [prepareRedirectResolution(db, id, later, resolution, "old")]);
		await expect(link("applied")).rejects.toThrow(/settlement_changed/);
		await db.prepare("UPDATE expenses SET version = version + 1").run();
		await expect(link("unapplied")).rejects.toThrow(/settlement_changed/);
		await link("recorded");
		expect(await transfers()).toMatchObject([{ id: "old", applied: 0, settled: 0, unused: 2000 }]);
		expect(await balances()).toEqual([
			{ owed: 3000, gap: 0 },
			{ owed: 2000, gap: 0 },
		]);
	});

	it("counts one transfer, protects its full amount and requires everyone to agree again to undo it", async () => {
		const { settlementId, transferId } = await applyTestRedirect(db, shareIds, 2000, at, paidOn);
		const cash = {
			id: transferId,
			payer: payer.participantId,
			recipient: recipient.participantId,
			paidOn,
		};
		expect(await balances()).toEqual([
			{ owed: 1000, gap: 0 },
			{ owed: 0, gap: 0 },
		]);
		expect(await transfers()).toEqual([{ ...cash, applied: 2000, settled: 2000, unused: 0 }]);
		for (const actor of [payer, recipient]) {
			const { agreement } = (await findAgreement(actor, settlementId, db)).unwrap()!;
			expect(agreement.paymentId).toBe(transferId);
			expect((await findTransferDetail(actor, transferId, db)).unwrap()).toMatchObject({
				redirectId: settlementId,
				redirectedMinor: 2000,
				unappliedMinor: 0,
				allocations: [],
			});
		}
		expect((await findAgreement(middle, settlementId, db)).unwrap()?.agreement).toMatchObject({
			amountMinor: 2000,
			paymentId: null,
		});
		expect((await findTransferDetail(middle, transferId, db)).unwrap()).toBeNull();
		expect((await listTransfers(middle, { filter: "all", page: 1 }, db)).unwrap().total).toBe(0);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM reimbursement_allocations").first("n")).toBe(
			0,
		);
		await expect(
			db
				.prepare("UPDATE reimbursements SET voided_at = ? WHERE id = ?")
				.bind(later, transferId)
				.run(),
		).rejects.toThrow(/settlement_linked/);
		const direct = await owe(payer, recipient, 2000);
		await expect(
			db
				.prepare(
					`INSERT INTO reimbursement_allocations (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor)
			 SELECT ?, expense_id, id, 2000, 0 FROM expense_shares WHERE id = ?`,
				)
				.bind(transferId, direct)
				.run(),
		).rejects.toThrow(/exceed the transfer/);
		await writeAs(
			db,
			middle,
			later,
			prepareReversalProposal(db, middle, later, "undo", settlementId),
		);
		for (const actor of [payer, middle])
			await writeAs(db, actor, later, [prepareAgreement(db, actor, later, "undo")]);
		await expect(
			writeAs(db, middle, later, [prepareApplication(db, middle, later, "undo")]),
		).rejects.toThrow(/settlement_changed/);
		await writeAs(db, recipient, later, [
			prepareAgreement(db, recipient, later, "undo"),
			prepareApplication(db, recipient, later, "undo"),
		]);
		expect(await balances()).toEqual([
			{ owed: 3000, gap: 0 },
			{ owed: 2000, gap: 0 },
		]);
		expect(await transfers()).toEqual([{ ...cash, applied: 0, settled: 0, unused: 2000 }]);
		expect((await findTransferDetail(payer, transferId, db)).unwrap()).toMatchObject({
			redirectId: settlementId,
			redirectedMinor: 0,
			creditMinor: 0,
			unappliedMinor: 2000,
		});
		const replacement = await approveTestRedirect(db, shareIds, 2000, later);
		await expect(
			writeAs(db, payer, later, [
				prepareRedirectResolution(db, replacement, later, "applied", transferId),
			]),
		).rejects.toThrow(/settlement_changed/);
	});

	it("keeps a stale payment unapplied, rolls back an invalid confirmation and refuses a second decision", async () => {
		const id = await approveTestRedirect(db, shareIds, 2000, at);
		await db.prepare("UPDATE expenses SET name = 'Cambio', version = version + 1").run();
		expect(await pendingRedirect(payer, db)).toEqual({ id });
		expect(await pendingRedirect(recipient, db)).toBeNull();
		expect(await pendingRedirect({ ...payer, userId: middle.userId }, db)).toBeNull();
		const confirm = (resolution: "applied" | "unapplied") =>
			writeAs(db, payer, later, [
				prepareRedirectPayment(db, id, "money", later, paidOn),
				prepareRedirectResolution(db, id, later, resolution, "money"),
			]);
		await expect(confirm("applied")).rejects.toThrow(/settlement_changed/);
		expect(await transfers()).toEqual([]);
		await confirm("unapplied");
		expect(await pendingRedirect(payer, db)).toBeNull();
		expect(
			await db
				.prepare("SELECT close_reason FROM settlements WHERE id = ?")
				.bind(id)
				.first("close_reason"),
		).toBe("outdated");
		await expect(
			writeAs(db, payer, later, [prepareRedirectResolution(db, id, later, "not_sent", null)]),
		).rejects.toThrow(/settlement_changed/);
		expect(await transfers()).toMatchObject([
			{ id: "money", applied: 0, settled: 0, unused: 2000 },
		]);
		expect(await balances()).toEqual([
			{ owed: 3000, gap: 0 },
			{ owed: 2000, gap: 0 },
		]);
	});
});
