import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExpense, updateExpense } from "@/lib/db/expenses";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { decideAgreement, proposeAgreement } from "@/lib/db/settlement-actions";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { findAgreement } from "@/lib/db/settlements";
import { updateOwnProfile } from "@/lib/db/users";
import type { MemberActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const members = ["alvaro", "camila", "trinidad"].map((name) => ({
	householdId,
	participantId: "participant_" + name,
	userId: "user_" + name,
}));
const [alvaro, camila, trinidad] = members;

function bill(debtor: MemberActor, creditor: MemberActor, name: string, share: number) {
	return {
		amountMinor: share * 2,
		currency: "CLP" as const,
		expenseDate: "2026-10-05",
		kindId: "kind-other",
		name,
		paidByParticipantId: creditor.participantId,
		participantIds: [debtor.participantId, creditor.participantId],
	};
}

describe("settlement actions", () => {
	let bindings: TestBindings;
	let db: D1Database;
	let internetId: string;
	const internet = bill(alvaro, camila, "Internet", 3_000);

	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		for (const { userId, participantId } of members) {
			await insertTestUser(db, { id: userId, participantId });
		}
		internetId = (await createExpense(householdId, internet, camila.userId, db)).unwrap().id;
		(
			await createExpense(householdId, bill(camila, trinidad, "Luz", 2_000), trinidad.userId, db)
		).unwrap();
		(
			await createExpense(householdId, bill(trinidad, alvaro, "Gas", 5_000), alvaro.userId, db)
		).unwrap();
	});
	afterEach(async () => bindings.dispose());

	const read = async (actor = alvaro) => (await getSettlementSimulation(actor, db)).unwrap()!;
	const detail = async (id: string) => (await findAgreement(alvaro, id, db)).unwrap()!;
	const offset = async () => ({
		kind: "offset" as const,
		token: (await read()).plan!.offsets[0].token!,
		idempotencyKey: crypto.randomUUID(),
	});

	async function propose(input: Parameters<typeof proposeAgreement>[1]) {
		const result = (await proposeAgreement(alvaro, input, db)).unwrap();
		if (result.kind !== "saved") throw new Error(`Proposal failed: ${result.kind}`);
		return result.id;
	}

	const decide = async (
		actor: MemberActor,
		id: string,
		decision: Parameters<typeof decideAgreement>[2] = "agree",
	) => (await decideAgreement(actor, id, decision, db)).unwrap();

	// Each person owes one bill, in order: Internet, Luz and Gas.
	async function balances() {
		const { debts } = await read();
		return members.map(
			({ participantId }) => debts.find((d) => d.debtorId === participantId)?.remainingMinor ?? 0,
		);
	}

	it("recovers a lost proposal response even after competing final approvals used the offer", async () => {
		const request = await offset();
		// The proposer lost the response. Camila can still find and accept the proposal.
		await propose(request);
		// Renaming an account cannot make the same debts eligible for a second open proposal.
		expect(
			(
				await updateOwnProfile(trinidad.userId, { displayName: "Trini", username: "trinidad" }, db)
			).unwrap(),
		).toBe("updated");
		const pending = await read(camila);
		expect(pending.names.get(trinidad.participantId)).toBe("Trini");
		expect(pending.agreements).toMatchObject([
			{ amountMinor: 2_000, agreedAt: null, appliedAt: null },
		]);
		const [{ id }] = pending.agreements;
		expect(pending.plan?.offsets).toMatchObject([{ agreementId: id }]);
		expect(
			(await detail(id)).participants.filter((p) => p.agreedAt).map((p) => p.participantId),
		).toEqual([alvaro.participantId]);
		expect(await decide(camila, id)).toMatchObject({ kind: "saved", replayed: false });
		expect(await balances()).toEqual([3_000, 2_000, 5_000]);

		const responses = await Promise.all([decide(trinidad, id), decide(trinidad, id)]);
		expect(responses).toEqual(
			expect.arrayContaining([
				{ kind: "saved", id, replayed: false },
				{ kind: "saved", id, replayed: true },
			]),
		);
		expect((await proposeAgreement(alvaro, request, db)).unwrap()).toEqual({
			kind: "saved",
			id,
			replayed: true,
		});
		expect((await read()).agreements).toMatchObject([{ id, appliedAt: expect.any(String) }]);
		expect(await balances()).toEqual([1_000, 0, 3_000]);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM reimbursements").first("n")).toBe(0);
	});

	it("requires fresh consent to reverse an offset and leaves a subsequent payment in place", async () => {
		const id = await propose(await offset());
		await decide(camila, id);
		await decide(trinidad, id);
		const payment = await recordReimbursement(
			{
				amountMinor: 700,
				paidToParticipantId: camila.participantId,
				idempotencyKey: crypto.randomUUID(),
			},
			alvaro,
			"internet-payment",
			null,
			db,
		);
		expect(payment.kind).toBe("recorded");
		const reversal = await propose({
			kind: "reversal",
			reversesId: id,
			token: (await detail(id)).reversalToken!,
			idempotencyKey: crypto.randomUUID(),
		});
		await decide(trinidad, reversal);
		expect(await balances()).toEqual([300, 0, 3_000]);
		expect((await detail(id)).agreement.reversedAt).toBeNull();
		expect(await decide(camila, reversal)).toMatchObject({ kind: "saved", id: reversal });
		expect((await detail(id)).agreement).toMatchObject({
			reversalId: reversal,
			reversedAt: expect.any(String),
		});
		expect(await balances()).toEqual([2_300, 2_000, 5_000]);
	});

	it("rejects an edited bill before proposal and before final consent even when amounts match", async () => {
		async function rename(name: string) {
			const edited = await updateExpense(
				householdId,
				internetId,
				{ ...internet, name, resetPaidReimbursements: false },
				{ source: "session", userId: camila.userId, householdRole: "member" },
				db,
			);
			expect(edited.unwrap().kind).toBe("updated");
		}
		const stale = await offset();
		await rename("Internet de octubre");
		expect((await proposeAgreement(alvaro, stale, db)).unwrap().kind).toBe("changed");
		expect((await read()).agreements).toEqual([]);
		const request = await offset();
		const id = await propose(request);
		await decide(camila, id);
		await rename("Internet hogar");
		expect((await decide(trinidad, id)).kind).toBe("changed");
		expect((await read(trinidad)).agreements).toMatchObject([
			{ id, agreedAt: null, appliedAt: null, blocker: "expense_changed" },
		]);
		expect((await decide(trinidad, id, "close")).kind).toBe("saved");
		expect((await detail(id)).agreement.closeReason).toBe("outdated");
		const corrected = { ...(await offset()), idempotencyKey: request.idempotencyKey };
		expect((await proposeAgreement(alvaro, corrected, db)).unwrap().kind).toBe("changed");
		expect(await balances()).toEqual([3_000, 2_000, 5_000]);
	});

	it("keeps a declined agreement closed when a delayed approval arrives", async () => {
		const id = await propose(await offset());
		expect((await decide(camila, id, "decline")).kind).toBe("saved");
		expect((await decide(trinidad, id)).kind).toBe("changed");
		expect((await detail(id)).agreement).toMatchObject({
			closedBy: camila.participantId,
			closeReason: "declined",
			appliedAt: null,
		});
		expect(await balances()).toEqual([3_000, 2_000, 5_000]);
	});

	it("binds proposals, retries and decisions to the selected membership and the people involved", async () => {
		const other = { ...camila, householdId: "other", participantId: "other_camila" };
		await insertTestHousehold(db, other.householdId, "Otra casa", "other-");
		await db.batch([prepareTestMembership(db, other)]);
		const neighbor = { householdId, userId: "user_dani", participantId: "participant_dani" };
		await insertTestUser(db, { id: neighbor.userId, participantId: neighbor.participantId });
		const request = await offset();
		expect((await proposeAgreement(neighbor, request, db)).unwrap().kind).toBe("changed");
		const id = await propose(request);
		const forged = { ...camila, userId: neighbor.userId };
		for (const actor of [other, neighbor, forged]) {
			expect((await decide(actor, id)).kind).toBe("not_found");
			expect((await findAgreement(actor, id, db)).unwrap()).toBeNull();
		}
		expect((await read(camila)).agreements).toMatchObject([{ id, agreedAt: null }]);
		await db
			.prepare("UPDATE participants SET active=0 WHERE id=?")
			.bind(alvaro.participantId)
			.run();
		expect((await proposeAgreement(alvaro, request, db)).unwrap().kind).toBe("forbidden");
	});
});
