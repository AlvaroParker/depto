import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense } from "@/lib/db/expenses";
import { getRedirectReview, resolveRedirect } from "@/lib/db/redirect-payment";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { decideAgreement, proposeAgreement } from "@/lib/db/settlement-actions";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { findAgreement } from "@/lib/db/settlements";
import { listTransfers } from "@/lib/db/transfer-history";
import type { MemberActor } from "@/lib/types/actor";
import { addDays, santiagoDate } from "@/lib/util/calendar";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const people = ["alvaro", "camila", "trinidad"].map((name) => ({
	householdId,
	participantId: "participant_" + name,
	userId: "user_" + name,
}));
const [payer, middle, recipient] = people;
const paidOn = addDays(santiagoDate(), -1);

describe("redirect actions", () => {
	let bindings: TestBindings;
	let db: D1Database;

	async function owe(debtor: MemberActor, creditor: MemberActor, amount: number) {
		(
			await createExpense(
				householdId,
				{
					amountMinor: 2 * amount,
					currency: "CLP",
					expenseDate: paidOn,
					kindId: "kind-other",
					name: "Cuenta",
					paidByParticipantId: creditor.participantId,
					participantIds: [debtor.participantId, creditor.participantId],
				},
				creditor.userId,
				db,
			)
		).unwrap();
	}

	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const { userId, participantId } of people)
			await insertTestUser(db, { id: userId, participantId });
		await owe(payer, middle, 3_000);
		await owe(middle, recipient, 2_000);
	});
	afterEach(async () => bindings.dispose());

	const read = async (actor = payer) => (await getSettlementSimulation(actor, db)).unwrap()!;
	const paths = async (actor = payer) =>
		(await read(actor)).plan!.transfers.flatMap((t) => t.paths);
	const detail = async (id: string) => (await findAgreement(payer, id, db)).unwrap()!;
	const review = async (id: string) => (await getRedirectReview(payer, id, db))!;
	const sent = async () =>
		(await listTransfers(payer, { filter: "sent", page: 1 }, db)).unwrap().transfers;
	const resolve = async (id: string, input: Parameters<typeof resolveRedirect>[2], actor = payer) =>
		(await resolveRedirect(actor, id, input, db)).unwrap();

	async function balances() {
		const { debts } = await read();
		return [payer, middle].map(
			({ participantId }) => debts.find((d) => d.debtorId === participantId)?.remainingMinor ?? 0,
		);
	}

	async function pay(actor: MemberActor, amountMinor: number) {
		const result = await recordReimbursement(
			{
				paidToParticipantId: recipient.participantId,
				amountMinor,
				paidOn,
				idempotencyKey: crypto.randomUUID(),
			},
			actor,
			"ordinary-payment",
			null,
			db,
		);
		if (result.kind !== "recorded") throw new Error(result.kind);
		return result.payment.id;
	}

	async function offer() {
		const path = (await paths()).find((p) => p.shareIds.length > 1)!;
		return { kind: "redirect" as const, token: path.token!, idempotencyKey: crypto.randomUUID() };
	}

	async function propose(input: Parameters<typeof proposeAgreement>[1]) {
		const result = (await proposeAgreement(payer, input, db)).unwrap();
		if (result.kind !== "saved") throw new Error(result.kind);
		return result.id;
	}

	async function agree(actor: MemberActor, id: string) {
		expect((await decideAgreement(actor, id, "agree", db)).unwrap().kind).toBe("saved");
	}

	async function approve() {
		const id = await propose(await offer());
		await agree(middle, id);
		await agree(recipient, id);
		return id;
	}

	it("offers only the payer an indirect path and leaves debts untouched after everyone agrees", async () => {
		const request = await offer();
		expect((await paths()).filter((p) => p.token)).toMatchObject([{ amountMinor: 2_000 }]);
		for (const actor of [middle, recipient]) {
			expect((await paths(actor)).some((p) => p.token)).toBe(false);
			expect((await proposeAgreement(actor, request, db)).unwrap().kind).toBe("changed");
		}
		const id = await propose(request);
		await agree(middle, id);
		expect(await getRedirectReview(payer, id, db)).toBeNull();
		await agree(recipient, id);
		expect((await detail(id)).agreement).toMatchObject({
			payerId: payer.participantId,
			recipientId: recipient.participantId,
			approvedAt: expect.any(String),
			appliedAt: null,
			paymentId: null,
		});
		expect((await proposeAgreement(payer, request, db)).unwrap()).toEqual({
			kind: "saved",
			id,
			replayed: true,
		});
		expect((await decideAgreement(payer, id, "withdraw", db)).unwrap().kind).toBe("changed");
		expect(await balances()).toEqual([3_000, 2_000]);
		expect(await sent()).toEqual([]);
	});

	it("allows one open proposal when two participants race for the same expense", async () => {
		await owe(recipient, payer, 1_000);
		const redirect = await offer();
		const offset = (await read(middle)).plan!.offsets[0];
		const answers = await Promise.all([
			proposeAgreement(payer, redirect, db),
			proposeAgreement(
				middle,
				{ kind: "offset", token: offset.token!, idempotencyKey: crypto.randomUUID() },
				db,
			),
		]);
		expect(answers.map((r) => r.unwrap().kind).sort()).toEqual(["changed", "saved"]);
		const after = await read();
		expect(after.agreements).toHaveLength(1);
		expect(after.plan!.offsets[0].token).toBeUndefined();
		expect((await paths()).some((p) => p.token)).toBe(false);
		expect(await sent()).toHaveLength(0);
	});

	it("reserves the same expenses for a live reversal and releases them on withdrawal or stale terms", async () => {
		await owe(middle, payer, 1_000);
		const offset = await propose({
			kind: "offset",
			token: (await read()).plan!.offsets[0].token!,
			idempotencyKey: crypto.randomUUID(),
		});
		await agree(middle, offset);
		const undo = {
			kind: "reversal" as const,
			reversesId: offset,
			token: (await detail(offset)).reversalToken!,
			idempotencyKey: crypto.randomUUID(),
		};
		const redirect = await offer();
		const reversal = await propose(undo);
		expect((await paths()).some((p) => p.token)).toBe(false);
		expect((await proposeAgreement(payer, redirect, db)).unwrap().kind).toBe("changed");
		expect((await decideAgreement(payer, reversal, "withdraw", db)).unwrap().kind).toBe("saved");
		const id = await propose(redirect);
		expect((await detail(offset)).reversalToken).toBeUndefined();
		expect(
			(await proposeAgreement(payer, { ...undo, idempotencyKey: crypto.randomUUID() }, db)).unwrap()
				.kind,
		).toBe("changed");
		await pay(middle, 500);
		expect((await detail(id)).agreement.blocker).toBe("expense_changed");
		expect((await detail(offset)).reversalToken).toBeTruthy();
		expect(await propose(await offer())).not.toBe(id);
	});

	it("shows separately confirmable amounts and refreshes overlapping paths after each payment", async () => {
		await owe(middle, recipient, 1_000);
		const transfers = (await read()).plan!.transfers;
		expect(transfers.map((t) => t.amountMinor).sort((a, b) => a - b)).toEqual([1000, 2000]);
		expect(transfers.every((t) => t.paths.length === 1)).toBe(true);
		const first = await propose(await offer());
		expect((await decideAgreement(middle, first, "decline", db)).unwrap().kind).toBe("saved");
		const choices = (await paths()).filter((p) => p.token);
		expect(choices).toHaveLength(2);
		const id = await propose({
			kind: "redirect",
			token: choices[1].token!,
			idempotencyKey: crypto.randomUUID(),
		});
		// The web plan links only the matching proposal. The other path stays payer-only.
		for (const actor of [middle, recipient]) {
			const offers = await paths(actor);
			expect(offers.filter((p) => p.agreementId)).toMatchObject([
				{ agreementId: id, amountMinor: choices[1].amountMinor },
			]);
			expect(offers.some((p) => p.token || p.blocked)).toBe(false);
		}
		await agree(middle, id);
		await agree(recipient, id);
		for (const actor of people) {
			const offers = await paths(actor);
			expect(offers.some((p) => p.token)).toBe(false);
			expect(offers.find((p) => p.agreementId === id)?.amountMinor).toBe(choices[1].amountMinor);
		}
		expect(
			(await resolve(id, { resolution: "applied", paidOn, token: (await review(id)).token })).kind,
		).toBe("saved");
		const next = await approve();
		expect(
			(await resolve(next, { resolution: "applied", paidOn, token: (await review(next)).token }))
				.kind,
		).toBe("saved");
		expect((await read()).debts).toEqual([]);
		expect((await sent()).map((t) => t.amountMinor).sort((a, b) => a - b)).toEqual([1000, 2000]);
	});

	it("records one dated payment on duplicate confirmation and preserves it after fresh consent to reverse", async () => {
		const id = await approve();
		const { token } = await review(id);
		const input = { resolution: "applied", paidOn, token } as const;
		const replies = await Promise.all([resolve(id, input), resolve(id, input)]);
		expect(replies).toEqual(
			expect.arrayContaining([
				{ kind: "saved", id, replayed: false },
				{ kind: "saved", id, replayed: true },
			]),
		);
		expect((await resolve(id, { ...input, paidOn: addDays(paidOn, -1) })).kind).toBe("changed");
		const { agreement, reversalToken } = await detail(id);
		const payment = {
			id: agreement.paymentId,
			paidOn,
			amountMinor: 2_000,
			counterparty: { id: recipient.participantId },
		};
		expect(await sent()).toMatchObject([{ ...payment, redirectedMinor: 2_000 }]);
		const undo = await propose({
			kind: "reversal",
			reversesId: id,
			token: reversalToken!,
			idempotencyKey: crypto.randomUUID(),
		});
		await agree(middle, undo);
		expect(await balances()).toEqual([1_000, 0]);
		await agree(recipient, undo);
		expect(await resolve(id, input)).toMatchObject({ kind: "saved", replayed: true });
		expect(await balances()).toEqual([3_000, 2_000]);
		expect(await sent()).toMatchObject([{ ...payment, redirectedMinor: 0, unappliedMinor: 2_000 }]);
	});

	it("accepts only one of two competing answers from the same review", async () => {
		const id = await approve();
		const { token } = await review(id);
		const applied = { resolution: "applied", paidOn, token } as const;
		const notSent = { resolution: "not_sent", token } as const;
		const replies = await Promise.all([resolve(id, applied), resolve(id, notSent)]);
		expect(replies.map((r) => r.kind).sort()).toEqual(["changed", "saved"]);
		const paid = replies[0].kind === "saved";
		expect(await sent()).toHaveLength(paid ? 1 : 0);
		expect(await balances()).toEqual(paid ? [1_000, 0] : [3_000, 2_000]);
	});

	it.each(["unapplied", "not_sent"] as const)(
		"requires a new review for %s after the middle person pays part of their bill",
		async (resolution) => {
			const id = await approve();
			const previous = await review(id);
			await pay(middle, 500);
			expect(
				(await resolve(id, { resolution: "applied", token: previous.token, paidOn })).kind,
			).toBe("changed");
			const { token, blocker } = await review(id);
			expect(blocker).toBe("expense_changed");
			const input =
				resolution === "not_sent" ? { resolution, token } : { resolution, token, paidOn };
			expect((await resolve(id, { ...input, token: previous.token })).kind).toBe("changed");
			expect(await sent()).toEqual([]);
			expect((await resolve(id, input)).kind).toBe("saved");
			expect(await resolve(id, input)).toMatchObject({ kind: "saved", replayed: true });
			expect((await detail(id)).agreement.closeReason).toBe("outdated");
			expect(await balances()).toEqual([3_000, 1_500]);
			expect(await sent()).toMatchObject(
				resolution === "not_sent" ? [] : [{ amountMinor: 2_000, paidOn, unappliedMinor: 2_000 }],
			);
		},
	);

	it("acknowledges a recent matching payment without moving or duplicating it", async () => {
		await owe(payer, recipient, 2_000);
		const transferId = await pay(payer, 2_000);
		const id = await approve();
		const { token, matches } = await review(id);
		expect(matches).toMatchObject([{ id: transferId }]);
		const input = { resolution: "recorded", transferId, token } as const;
		expect((await resolve(id, { ...input, transferId: crypto.randomUUID() })).kind).toBe("changed");
		expect((await resolve(id, input)).kind).toBe("saved");
		expect(await resolve(id, input)).toMatchObject({ kind: "saved", replayed: true });
		expect(await sent()).toMatchObject([{ id: transferId, expenseCount: 1, redirectedMinor: 0 }]);
		expect(await balances()).toEqual([3_000, 2_000]);
	});

	it("restricts the review, confirmation and replay to the payer in the selected household", async () => {
		const other = { ...payer, householdId: "other", participantId: "other_alvaro" };
		await insertTestHousehold(db, other.householdId, "Otra casa", "other-");
		await db.batch([prepareTestMembership(db, other)]);
		const id = await approve();
		const input = { resolution: "applied", paidOn, token: (await review(id)).token } as const;
		for (const actor of [other, middle, recipient, { ...payer, userId: middle.userId }]) {
			expect(await getRedirectReview(actor, id, db)).toBeNull();
			expect((await resolve(id, input, actor)).kind).toBe("not_found");
		}
		expect((await resolve(id, input)).kind).toBe("saved");
		expect((await resolve(id, input, other)).kind).toBe("not_found");
	});
});
