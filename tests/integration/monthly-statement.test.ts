import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paymentReview } from "@/lib/const/payment-proofs";
import { expenseActorBatch } from "@/lib/db/expense-history";
import { authorizeSharePaymentProofUpload, updateShareStatus } from "@/lib/db/expense-shares";
import { createExpense, updateExpense } from "@/lib/db/expenses";
import {
	getMonthlyStatement,
	InconsistentStatementCreditor,
	UnsupportedStatementCurrency,
} from "@/lib/db/monthly-statement";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import {
	applyTransfer,
	previewTransferApplication,
	releaseAllocation,
	voidTransfer,
} from "@/lib/db/transfers";
import { paymentEvents } from "@/lib/util/monthly-statement";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { applyTestOffset, reverseTestOffset } from "../fixtures/offset";
import { applyTestRedirect, reverseTestRedirect } from "../fixtures/redirects";

const member = { householdId: home, participantId: "participant_alvaro", userId: "alvaro" };
const payer = { householdId: home, participantId: "participant_camila", userId: "camila" };
const fields = {
	amountMinor: 20002,
	currency: "CLP" as const,
	expenseDate: "2025-11-30",
	kindId: "kind-other",
	name: "Gas",
	paidByParticipantId: payer.participantId,
	participantIds: [member.participantId, payer.participantId],
};

describe("monthly statements", () => {
	let bindings: TestBindings;
	let db: D1Database;
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const actor of [member, payer])
			await insertTestUser(db, { id: actor.userId, participantId: actor.participantId });
	});
	afterEach(() => bindings.dispose());

	const statement = async (month: string, actor = member) =>
		(await getMonthlyStatement(actor, month, db)).unwrap()!;
	const buy = async () =>
		(await createExpense(home, fields, payer.userId, db, new Date("2025-12-01T01:00Z"))).unwrap();
	const debt = async (
		debtor: typeof member,
		creditor: typeof member,
		name: string,
		amountMinor: number,
		expenseDate: string,
	) => {
		const input = {
			...fields,
			name,
			amountMinor,
			expenseDate,
			participantIds: [debtor.participantId],
			paidByParticipantId: creditor.participantId,
		};
		return (
			await createExpense(home, input, creditor.userId, db, new Date("2026-10-20T15:00Z"))
		).unwrap();
	};
	async function pay(
		amountMinor: number,
		details: { expenseIds?: string[]; paidOn?: string } = {},
	) {
		const result = await recordReimbursement(
			{
				amountMinor,
				paidOn: "2025-12-01",
				paidToParticipantId: payer.participantId,
				idempotencyKey: "transfer" + amountMinor,
				...details,
			},
			member,
			"hash",
			null,
			db,
		);
		if (result.kind !== "recorded") throw new Error(result.kind);
		return result.payment.id;
	}

	it("separates purchases, actual payments and today's directional debts across months", async () => {
		const bill = await buy();
		await pay(7000);
		(
			await createExpense(
				home,
				{
					...fields,
					paidByParticipantId: member.participantId,
					participantIds: [payer.participantId],
					expenseDate: "2025-12-02",
					amountMinor: 3001,
				},
				member.userId,
				db,
			)
		).unwrap();
		const november = await statement("2025-11");
		expect(november).toMatchObject({
			consumptionMinor: 10001,
			paidUpfrontMinor: 0,
			cash: [],
			owed: { opening: { amountMinor: 0 }, incurredMinor: 10001, closing: { amountMinor: 10001 } },
		});
		expect(november.counterparties[0].lines[0].applications).toMatchObject([
			{ paidOn: "2025-12-01", amountMinor: 7000 },
		]);
		const december = await statement("2025-12");
		expect(december).toMatchObject({
			consumptionMinor: 0,
			paidUpfrontMinor: 3001,
			owed: { opening: november.owed.closing, appliedMinor: 7000, closing: { amountMinor: 3001 } },
			due: { closing: { amountMinor: 3001 } },
			cash: [
				{ paidOn: "2025-12-01", allocations: [{ expenseId: bill.id, expenseDate: "2025-11-30" }] },
			],
			sent: { datedMinor: 7000 },
		});
		expect(await statement("2025-11", payer)).toMatchObject({
			consumptionMinor: 10001,
			paidUpfrontMinor: 20002,
		});
		expect(await statement("2025-12", payer)).toMatchObject({
			received: { datedMinor: 7000 },
			owed: december.due,
			due: december.owed,
		});
	});

	it("dates a cycle together and restates a reversal without erasing a real payment", async () => {
		const third = { householdId: home, userId: "trinidad", participantId: "participant_trinidad" };
		const other = { householdId: home, userId: "ines", participantId: "participant_ines" };
		for (const { userId, participantId } of [third, other])
			await insertTestUser(db, { id: userId, participantId });

		const gas = await debt(member, payer, "Gas", 10001, "2026-10-12");
		const water = await debt(payer, third, "Agua", 6000, "2026-11-02");
		const bread = await debt(third, member, "Pan", 9000, "2026-10-17");
		const appliedAt = "2026-11-01T02:30:00.000Z";
		const settlementId = await applyTestOffset(
			db,
			[gas.shares[0].id, water.shares[0].id, bread.shares[0].id],
			6000,
			appliedAt,
		);
		const october = await statement("2026-10");
		expect(october).toMatchObject({
			consumptionMinor: 10001,
			paidUpfrontMinor: 9000,
			owed: { offsetMinor: 0, closing: { amountMinor: 10001 } },
			due: { offsetMinor: 0, closing: { amountMinor: 9000 } },
			cash: [],
			undated: [],
			changes: [],
			offsetChanges: [
				{ settlementId, expenseId: gas.id, effectiveOn: "2026-11-02" },
				{ settlementId, expenseId: bread.id, effectiveOn: "2026-11-02" },
			],
		});
		expect(JSON.stringify(october)).not.toContain(water.id);
		expect(october.counterparties.flatMap((c) => c.lines)).toMatchObject([
			{ laterOffsets: [{ settlementId }], uncoveredMinor: 0 },
			{ laterOffsets: [{ settlementId }], uncoveredMinor: 0 },
		]);
		expect((await statement("2026-10", other)).offsetChanges).toEqual([]);

		const payment = await pay(4001, { expenseIds: [gas.id], paidOn: "2026-11-14" });
		const november = await statement("2026-11");
		expect(november).toMatchObject({
			owed: {
				opening: october.owed.closing,
				appliedMinor: 4001,
				offsetMinor: 6000,
				closing: { amountMinor: 0 },
			},
			due: {
				opening: october.due.closing,
				appliedMinor: 0,
				offsetMinor: 6000,
				closing: { amountMinor: 3000 },
			},
			explanation: {
				owed: { paid: { thisMonthMinor: 4001 }, offsets: [{ expenseId: gas.id }] },
				due: { applied: [], offsets: [{ expenseId: bread.id }] },
			},
			sent: { datedMinor: 4001 },
			received: { datedMinor: 0 },
			cash: [{ id: payment }],
			undated: [],
			offsetChanges: [],
		});
		expect((await statement("2026-11", payer)).due).toEqual(november.owed);

		const reversedAt = "2026-12-03T18:00:00.000Z";
		await reverseTestOffset(db, settlementId, reversedAt);
		const restated = await statement("2026-11");
		expect(restated).toMatchObject({
			owed: { appliedMinor: 4001, offsetMinor: 0, closing: { amountMinor: 6000 } },
			due: { offsetMinor: 0, closing: { amountMinor: 9000 } },
			cash: november.cash,
			offsetChanges: [],
		});
		const history = october.offsetChanges.map((line) => ({ ...line, reversedAt }));
		expect((await statement("2026-10")).offsetChanges).toEqual(history);
		expect(await statement("2026-12")).toMatchObject({
			owed: { opening: restated.owed.closing, closing: restated.owed.closing },
			due: { opening: restated.due.closing, closing: restated.due.closing },
			offsetChanges: history,
			adjustments: [],
			changes: [],
			cash: [],
			undated: [],
		});
	});

	it("keeps direct cash between the endpoints and restates the whole chain after reversal", async () => {
		const recipient = {
			householdId: home,
			userId: "trinidad",
			participantId: "participant_trinidad",
		};
		await insertTestUser(db, { id: recipient.userId, participantId: recipient.participantId });
		const gas = await debt(member, payer, "Gas", 10001, "2026-10-12");
		const water = await debt(payer, recipient, "Agua", 6000, "2026-11-04");
		const paidOn = "2026-10-31";
		const { settlementId, transferId } = await applyTestRedirect(
			db,
			[gas.shares[0].id, water.shares[0].id],
			6000,
			"2026-11-01T15:00:00.000Z",
			paidOn,
		);
		const october = await statement("2026-10");
		expect(october).toMatchObject({
			sent: { datedMinor: 6000, undatedMinor: 0 },
			cash: [
				{
					id: transferId,
					paidOn,
					redirectId: settlementId,
					redirectedMinor: 6000,
					allocations: [],
				},
			],
			owed: { redirectedMinor: 0, closing: { amountMinor: 10001 } },
			explanation: {
				owed: {
					redirectCashMinor: 6000,
					redirects: [],
					cashElsewhere: { otherMonthsMinor: 0, retiredMinor: 0, unappliedMinor: 0 },
				},
			},
			undated: [],
			reserved: [],
			offsetChanges: [],
		});
		expect(await statement("2026-10", recipient)).toMatchObject({
			received: { datedMinor: 6000 },
			cash: october.cash,
			explanation: { due: { redirectCashMinor: 6000 } },
		});
		const november = await statement("2026-11");
		expect(november).toMatchObject({
			owed: {
				opening: october.owed.closing,
				appliedMinor: 0,
				offsetMinor: 0,
				redirectedMinor: 6000,
				closing: { amountMinor: 4001 },
			},
			cash: [],
			offsetChanges: [{ settlementId, redirectRole: "payer", effectiveOn: "2026-11-04" }],
			explanation: { owed: { redirectCashMinor: 0, redirects: [{ expenseId: gas.id }] } },
		});
		const final = await statement("2026-11", recipient);
		expect(final).toMatchObject({
			due: { redirectedMinor: 6000, closing: { amountMinor: 0 } },
			cash: [],
			offsetChanges: [{ settlementId, redirectRole: "recipient" }],
		});
		const middle = await statement("2026-11", payer);
		expect(middle).toMatchObject({
			due: november.owed,
			owed: final.due,
			cash: [],
			undated: [],
			reserved: [],
			offsetChanges: [{ redirectRole: "intermediary" }, { redirectRole: "intermediary" }],
		});
		const privateView = JSON.stringify([await statement("2026-10", payer), middle]);
		expect(privateView).not.toContain(transferId);
		expect(privateView).not.toContain(paidOn);

		const reversedAt = "2026-12-03T17:00:00.000Z";
		await reverseTestRedirect(db, settlementId, reversedAt);
		expect(await statement("2026-10")).toMatchObject({
			sent: { datedMinor: 6000, unappliedMinor: 6000 },
			cash: [{ id: transferId, paidOn, redirectedMinor: 0, redirectId: null }],
			explanation: { owed: { redirectCashMinor: 0, cashElsewhere: { unappliedMinor: 6000 } } },
		});
		expect(await statement("2026-11", payer)).toMatchObject({
			owed: { redirectedMinor: 0, closing: { amountMinor: 6000 } },
			due: { redirectedMinor: 0, closing: { amountMinor: 10001 } },
			cash: [],
			changes: [],
			offsetChanges: [{ reversedAt }, { reversedAt }],
		});
		expect(await statement("2026-12", recipient)).toMatchObject({
			cash: [],
			changes: [],
			offsetChanges: [{ settlementId, reversedAt }],
			reserved: [{ id: transferId, unappliedMinor: 6000 }],
		});
	});

	it("bounds an undated payment by when it was reported without putting it in cash flow", async () => {
		(
			await createExpense(
				home,
				{ ...fields, initialPaidParticipantIds: [member.participantId] },
				payer.userId,
				db,
				new Date("2025-12-01T03:00:00Z"),
			)
		).unwrap();
		const november = await statement("2025-11");
		const december = await statement("2025-12");
		const january = await statement("2026-01");
		expect(november.owed.closing).toMatchObject({
			amountMinor: null,
			minimumMinor: 0,
			beforeUndatedMinor: 10_001,
		});
		expect(december.owed.opening).toEqual(november.owed.closing);
		expect(december).toMatchObject({
			owed: { appliedMinor: 10_001, closing: { amountMinor: 0 } },
			explanation: { owed: { paid: { undatedMinor: 10_001 }, undated: [] } },
			undated: [{ amountMinor: 10_001, paidOn: null }],
		});
		expect((await statement("2025-12", payer)).due).toEqual(december.owed);
		expect(january.owed.opening).toEqual(december.owed.closing);
		expect(january.counterparties).toEqual([]);
		expect([november, december, january].flatMap((s) => s.cash)).toEqual([]);
	});

	it("explains applied, transferred and undated amounts exactly, and what changed after the close", async () => {
		const gas = await buy();
		const owe = async (name: string, expenseDate: string, amountMinor: number) => {
			const input = {
				...fields,
				amountMinor,
				expenseDate,
				name,
				participantIds: ["participant_alvaro"],
			};
			return (await createExpense(home, input, payer.userId, db)).unwrap();
		};
		const mark = async (expense: Awaited<ReturnType<typeof owe>>, ...days: string[]) => {
			const actor = { id: member.userId, participantId: member.participantId };
			const id = expense.shares.find((s) => s.participant.id === member.participantId)!.id;
			for (const [i, day] of days.entries()) {
				const access = (await authorizeSharePaymentProofUpload(home, id, actor, db)).unwrap();
				if (access.kind !== "allowed") throw new Error(access.kind);
				const { share } = access.target;
				const result = await updateShareStatus(
					home,
					id,
					i % 2 ? "pending" : "paid",
					actor,
					db,
					new Date(day + "T15:00Z"),
					share.remainingMinor,
					paymentReview(share),
				);
				expect(result.unwrap().kind).toBe("updated");
			}
		};
		const heater = await owe("Estufa", "2025-12-09", 9000);
		const rent = await owe("Arriendo", "2026-01-05", 8000);
		// Paid before the purchase, and then in December for a debt of another month.
		await pay(3000, { expenseIds: [heater.id], paidOn: "2025-11-20" });
		await pay(7000, { expenseIds: [gas.id] });
		await pay(1200, { expenseIds: [rent.id] });
		const unused = await pay(800, { expenseIds: [heater.id] });
		const [{ id: allocationId }] = (await statement("2025-12")).cash.find(
			({ id }) => id === unused,
		)!.allocations;
		(
			await releaseAllocation(
				member,
				{ transferId: unused, allocationId, remainingMinor: 5200 },
				db,
			)
		).unwrap();
		// The same payment, reopened twice. Only its last application has a known day.
		await mark(
			await owe("Aseo", "2025-12-07", 13750),
			...["2025-12-08", "2025-12-09", "2025-12-10", "2025-12-11", "2025-12-12"],
		);
		await mark(await owe("Feria", "2025-12-02", 5000), "2025-12-08");
		// A share paid before the ledger, without a transfer that backs it.
		const legacy = await owe("Agua", "2025-12-03", 900);
		await mark(legacy, "2025-12-08");
		const transfer =
			"(SELECT reimbursement_id FROM reimbursement_allocations WHERE expense_id = ?)";
		const row = await db
			.prepare("SELECT id FROM reimbursements WHERE id = " + transfer)
			.bind(legacy.id)
			.first<{ id: string }>();
		await db.batch([
			db.prepare("DELETE FROM reimbursement_allocations WHERE expense_id = ?").bind(legacy.id),
			db.prepare("DELETE FROM reimbursements WHERE id = ?").bind(row!.id),
		]);

		const november = await statement("2025-11");
		expect(november.counterparties[0].lines).toMatchObject([
			{
				closing: { amountMinor: 10001 },
				later: [{ amountMinor: 7000, paidOn: "2025-12-01" }],
				share: { remainingMinor: 3001 },
			},
		]);
		const december = await statement("2025-12");
		expect(december).toMatchObject({
			due: { closing: { amountMinor: 0 } },
			explanation: {
				due: { applied: [], cashElsewhere: { otherMonthsMinor: 0 }, undated: [] },
				owed: {
					cashElsewhere: { heldMinor: 0, otherMonthsMinor: 1200, unappliedMinor: 800 },
					paid: { earlierMinor: 3000, laterMinor: 0, thisMonthMinor: 7000, undatedMinor: 18750 },
					undated: [
						{ closing: { undatedMinor: 900 }, share: { name: "Agua" }, uncoveredMinor: 900 },
					],
				},
			},
			owed: {
				appliedMinor: 28750,
				closing: { amountMinor: null, minimumMinor: 9001, beforeUndatedMinor: 9901 },
				opening: { amountMinor: 10001 },
			},
			sent: { datedMinor: 9000 },
		});
		expect(
			december.explanation.owed.applied.map((a) => [a.share.name, a.paidOn, a.effectiveOn]),
		).toEqual([
			["Estufa", "2025-11-20", "2025-12-09"],
			["Aseo", null, "2025-12-12"],
			["Feria", null, null],
			["Gas", "2025-12-01", "2025-12-01"],
		]);
		const { due, owed } = (await statement("2025-12", payer)).explanation;
		expect({ due: owed, owed: due }).toEqual(december.explanation);

		const aseo = december.adjustments.find(({ source }) => source === "mark")!;
		expect(paymentEvents(aseo).map(({ at, kind }) => [at.slice(0, 10), kind])).toEqual([
			["2025-12-08", "applied"],
			["2025-12-09", "released"],
			["2025-12-10", "reapplied"],
			["2025-12-11", "released"],
			["2025-12-12", "reapplied"],
		]);
	});

	it("reconciles released, reapplied, held and voided money without creating more cash", async () => {
		const bill = await buy();
		const transferId = await pay(4000);
		const allocationId = (await statement("2025-12")).cash[0].allocations[0].id;
		(
			await releaseAllocation(
				member,
				{ transferId, allocationId, remainingMinor: 6001 },
				db,
				new Date("2026-01-01T02:00Z"),
			)
		).unwrap();
		expect(await statement("2025-12")).toMatchObject({
			owed: { closing: { amountMinor: 10001 } },
			sent: { datedMinor: 4000, unappliedMinor: 4000 },
			adjustments: [{ allocations: [{ id: allocationId, releaseReason: "released" }] }],
		});
		const preview = (await previewTransferApplication(member, { transferId }, db)).unwrap();
		if (preview.kind !== "preview") throw new Error(preview.kind);
		(
			await applyTransfer(
				member,
				{ transferId, confirmationToken: preview.confirmationToken! },
				db,
				new Date("2026-01-02T15:00Z"),
			)
		).unwrap();
		const january = await statement("2026-01");
		expect(january).toMatchObject({
			cash: [],
			owed: { opening: { amountMinor: 10001 }, appliedMinor: 4000, closing: { amountMinor: 6001 } },
		});
		// Simulate the old Worker that kept a paid share on a deleted expense.
		await expenseActorBatch(db, home, payer.userId, "2026-01-03T12:00:00Z", [
			db
				.prepare("UPDATE expenses SET deleted_at=? WHERE id=?")
				.bind("2026-01-03T12:00:00Z", bill.id),
		]);
		expect(await statement("2025-12")).toMatchObject({
			owed: { closing: { amountMinor: 0 } },
			sent: { datedMinor: 4000, heldMinor: 4000, unappliedMinor: 0 },
		});
		expect((await statement("2026-01")).changes).toMatchObject([
			{ action: "deleted", expenseId: bill.id },
		]);
		(await restoreExpense(home, bill.id, payer.userId, false, db)).unwrap();
		expect((await statement("2026-01")).owed).toEqual(january.owed);
		const activeAllocations = [
			{ id: january.adjustments[0].allocations[1].id, remainingMinor: 6001, reimbursedMinor: 4000 },
		];
		(
			await voidTransfer(
				member,
				{ transferId, activeAllocations },
				db,
				new Date("2026-02-03T12:00Z"),
			)
		).unwrap();
		expect((await statement("2025-12")).cash).toEqual([]);
		expect(await statement("2026-02")).toMatchObject({
			adjustments: [{ id: transferId, voidedAt: "2026-02-03T12:00:00.000Z" }],
			owed: { closing: { amountMinor: 10001 } },
			reserved: [],
		});
	});

	it("restates corrected shares once and dates their audit entries in Santiago", async () => {
		const bill = await buy();
		(
			await updateExpense(
				home,
				bill.id,
				{ ...fields, amountMinor: 25000, resetPaidReimbursements: false },
				{
					householdRole: "member",
					source: "session",
					userId: payer.userId,
				},
				db,
				new Date("2026-01-01T01:30:00Z"),
			)
		).unwrap();
		expect((await statement("2025-11")).consumptionMinor).toBe(12500);
		const december = await statement("2025-12");
		expect(december.changes).toMatchObject([
			{
				action: "share_updated",
				participantId: member.participantId,
				beforeMinor: 10_001,
				afterMinor: 12_500,
			},
			{ action: "expense_updated", beforeMinor: 20002, afterMinor: 25000 },
		]);
		expect(december.owed.opening.amountMinor).toBe(12500);
		expect(december.owed.closing).toEqual(december.owed.opening);
		expect((await statement("2026-01")).changes).toEqual([]);
	});

	it("keeps past changes with the participants on both sides of each correction", async () => {
		const bill = await buy();
		const next = { householdId: home, userId: "trinidad", participantId: "participant_trinidad" };
		const last = { householdId: home, userId: "ines", participantId: "participant_ines" };
		for (const { userId, participantId } of [next, last])
			await insertTestUser(db, { id: userId, participantId });

		const change = async (person: typeof member, amountMinor: number, month: string) => {
			const result = await updateExpense(
				home,
				bill.id,
				{
					...fields,
					amountMinor,
					participantIds: [person.participantId, payer.participantId],
					resetPaidReimbursements: false,
				},
				{ householdRole: "member", source: "session", userId: payer.userId },
				db,
				new Date(month + "-10T13:00Z"),
			);
			expect(result.unwrap().kind).toBe("updated");
		};
		await change(member, 21_000, "2025-12");
		await change(next, 22_000, "2026-01");
		await change(last, 23_000, "2026-02");

		const participants = [member, next, last, payer];
		const sawCorrection = (month: string) =>
			Promise.all(
				participants.map(async (person) =>
					(await statement(month, person)).changes.some((c) => c.action === "expense_updated"),
				),
			);
		expect(await sawCorrection("2025-12")).toEqual([true, false, false, true]);
		expect(await sawCorrection("2026-01")).toEqual([true, true, false, true]);
		expect(await sawCorrection("2026-02")).toEqual([false, true, true, true]);
		expect((await statement("2025-11", last)).consumptionMinor).toBe(11_500);
	});

	it("refuses to assign a legacy share to a different creditor from the one recorded", async () => {
		const other = { householdId: home, participantId: "participant_ines", userId: "ines" };
		await insertTestUser(db, { id: other.userId, participantId: other.participantId });
		const bill = await buy();
		await db
			.prepare(
				"UPDATE expense_shares SET paid_to_participant_id = ? WHERE expense_id = ? AND participant_id = ?",
			)
			.bind(other.participantId, bill.id, member.participantId)
			.run();
		for (const person of [member, payer, other]) {
			const result = await getMonthlyStatement(person, "2025-11", db);
			expect(result.err && result.val.cause).toBeInstanceOf(InconsistentStatementCreditor);
		}
	});

	it("checks a legacy foreign deletion in its Santiago month, not the previous month", async () => {
		await buy();
		const foreign = await buy();
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(foreign.id).run();
		const before = await getMonthlyStatement(member, "2025-11", db);
		expect(before.err && before.val.cause).toBeInstanceOf(UnsupportedStatementCurrency);

		// An older Worker could remove a non-CLP expense. Midnight on December 1 in Santiago.
		const at = "2025-12-01T03:00:00.000Z";
		await expenseActorBatch(db, home, payer.userId, at, [
			db.prepare("UPDATE expenses SET deleted_at = ? WHERE id = ?").bind(at, foreign.id),
		]);
		expect((await statement("2025-11")).consumptionMinor).toBe(10_001);
		const december = await getMonthlyStatement(member, "2025-12", db);
		expect(december.err && december.val.cause).toBeInstanceOf(UnsupportedStatementCurrency);
	});

	it("refuses to report legacy amounts in pesos, including payments held on deleted expenses", async () => {
		const expense = await buy();
		await pay(4000);
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(expense.id).run();
		const unsupported = async (month: string) => {
			const result = await getMonthlyStatement(member, month, db);
			expect(result.err && result.val.cause).toBeInstanceOf(UnsupportedStatementCurrency);
		};
		await unsupported("2025-11");
		await db
			.prepare("UPDATE expenses SET deleted_at = '2026-01-02' WHERE id = ?")
			.bind(expense.id)
			.run();
		await unsupported("2025-12");
	});

	it("retains former counterparties and denies stale, disabled or crossed memberships", async () => {
		await buy();
		const transfer = await pay(10);
		const admin = { householdId: home, participantId: "participant_trinidad", userId: "trinidad" };
		await insertTestUser(db, {
			id: admin.userId,
			participantId: admin.participantId,
			role: "admin",
		});
		await db
			.prepare("UPDATE participants SET name = 'Camila' WHERE id = ?")
			.bind(admin.participantId)
			.run();
		const unrelated = await statement("2025-12", admin);
		expect(unrelated).toMatchObject({
			cash: [],
			counterparties: [],
			adjustments: [],
			reserved: [],
		});
		expect(JSON.stringify(unrelated)).not.toContain(transfer);
		expect(
			unrelated.people.filter(({ name }) => name.startsWith("Camila")).map(({ name }) => name),
		).toEqual(["Camila (1)", "Camila (2)"]);
		await insertTestHousehold(db, "cabin", "Sur", "south-");
		const cabin = { ...member, householdId: "cabin", participantId: "south" };
		await prepareTestMembership(db, { ...cabin, role: "admin" }).run();
		expect(await statement("2025-12", cabin)).toMatchObject({
			cash: [],
			counterparties: [],
			changes: [],
			people: [{ id: "south" }],
		});
		expect(await statement("2025-12", { ...member, householdId: "cabin" })).toBeNull();
		await db.prepare("UPDATE participants SET active=0 WHERE id=?").bind(payer.participantId).run();
		expect(await statement("2025-12", payer)).toBeNull();
		const retained = await statement("2025-12");
		expect(retained.owed.closing.amountMinor).toBe(9991);
		expect(retained.people.find(({ id }) => id === payer.participantId)).toMatchObject({
			active: false,
			name: "Camila (ya no está en la casa)",
		});
		await db
			.prepare("UPDATE app_users SET disabled_at=? WHERE id=?")
			.bind(new Date().toISOString(), member.userId)
			.run();
		expect(await statement("2025-12")).toBeNull();
	});
});
