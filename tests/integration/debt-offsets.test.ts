import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database!,
}));

import { paymentReview } from "@/lib/const/payment-proofs";
import { updateOpenShareAmount } from "@/lib/db/expense-shares";
import { createExpense, softDeleteExpense } from "@/lib/db/expenses";
import { findAgreement } from "@/lib/db/settlements";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { releaseAllocation } from "@/lib/db/transfers";
import { resolveActorShare, setActorPaymentStatus } from "@/lib/services/reimbursements";
import type { MemberActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import {
	prepareAgreement,
	prepareApplication,
	prepareClosing,
	prepareLine,
	prepareOffsetProposal,
	prepareReversalProposal,
	writeAs,
} from "../fixtures/debt-offsets";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import {
	applyMigrations,
	createTestBindings,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const member = (name: string): MemberActor => ({
	householdId: TEST_HOUSEHOLD_ID,
	participantId: `participant_${name}`,
	userId: `user_${name}`,
});
const ALVARO = member("alvaro");
const CAMILA = member("camila");
const TRINIDAD = member("trinidad");
const PEOPLE = [ALVARO, CAMILA, TRINIDAD];

let clock = 0;
/** Every write happens a second after the previous one. */
const tick = () => new Date(Date.UTC(2026, 6, 20, 12, 0, clock++)).toISOString();

describe("debt offsets", () => {
	let bindings: TestBindings;
	let database: D1Database;
	/** Alvaro owes Camila 3.000, Camila owes Trinidad 2.000 and Trinidad owes Alvaro 5.000. */
	let path: { expenseId: string; shareId: string }[];

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		for (const actor of PEOPLE)
			await insertTestUser(database, { id: actor.userId, participantId: actor.participantId });
		path = [
			await owe(ALVARO, CAMILA, 3_000, "Internet"),
			await owe(CAMILA, TRINIDAD, 2_000, "Luz"),
			await owe(TRINIDAD, ALVARO, 5_000, "Gas"),
		];
	});

	afterEach(async () => {
		// Whatever happened, what every share shows as paid is backed exactly once.
		const uncovered = await database
			.prepare("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")
			.all();
		expect(uncovered.results).toEqual([]);
		const overdrawn = await database
			.prepare("SELECT * FROM reimbursement_totals WHERE unapplied_minor < 0")
			.all();
		expect(overdrawn.results).toEqual([]);
		await bindings.dispose();
	});

	async function owe(debtor: MemberActor, creditor: MemberActor, shareMinor: number, name: string) {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor: shareMinor * 2,
				currency: "CLP",
				expenseDate: "2026-07-12",
				initialPaidParticipantIds: [],
				kindId: "kind-other",
				name,
				paidByParticipantId: creditor.participantId,
				participantIds: [debtor.participantId, creditor.participantId],
			},
			creditor.userId,
		);
		const expenseId = created.unwrap().id;
		const share = await database
			.prepare("SELECT id FROM expense_shares WHERE expense_id = ? AND participant_id = ?")
			.bind(expenseId, debtor.participantId)
			.first<{ id: string }>();
		return { expenseId, shareId: share!.id };
	}

	const shareIds = () => path.map(({ shareId }) => shareId);

	const propose = (id = "offset", amountMinor = 2_000, shares = shareIds(), by = CAMILA) => {
		const at = tick();
		return writeAs(
			database,
			by,
			at,
			prepareOffsetProposal(database, by, at, { amountMinor, id, shareIds: shares }),
		);
	};

	const agree = (actor: MemberActor, id = "offset") => {
		const at = tick();
		return writeAs(database, actor, at, [prepareAgreement(database, actor, at, id)]);
	};

	const apply = (actor: MemberActor, id = "offset") => {
		const at = tick();
		return writeAs(database, actor, at, [prepareApplication(database, actor, at, id)]);
	};

	async function agreeAll(id = "offset") {
		for (const actor of PEOPLE) await agree(actor, id);
	}

	async function shares() {
		const rows = await database
			.prepare(
				`SELECT s.id, s.status, s.partial_paid_minor AS partial, s.remaining_minor AS remaining
				 FROM expense_shares s WHERE s.id IN (SELECT value FROM json_each(?))
				 ORDER BY s.id`,
			)
			.bind(JSON.stringify(shareIds()))
			.all();
		return rows.results;
	}

	const remaining = async () => {
		const rows = await database
			.prepare(
				"SELECT remaining_minor AS remaining FROM expense_shares s JOIN json_each(?) j ON j.value = s.id ORDER BY j.key",
			)
			.bind(JSON.stringify(shareIds()))
			.all<{ remaining: number }>();
		return rows.results.map(({ remaining }) => remaining);
	};

	/** What each person is owed minus what they owe, over every pending share. */
	async function netPositions() {
		const rows = await database
			.prepare(
				`SELECT p.id, COALESCE((SELECT SUM(remaining_minor) FROM expense_shares
				   WHERE paid_to_participant_id = p.id), 0) - COALESCE((SELECT SUM(remaining_minor)
				   FROM expense_shares WHERE participant_id = p.id AND paid_to_participant_id IS NOT NULL), 0) AS net
				 FROM participants p WHERE p.household_id = ? ORDER BY p.id`,
			)
			.bind(TEST_HOUSEHOLD_ID)
			.all();
		return rows.results;
	}

	const blockers = async (id = "offset") =>
		(
			await database
				.prepare(
					"SELECT reason, share_id AS shareId, participant_id AS participantId FROM settlement_blockers WHERE settlement_id = ? ORDER BY reason",
				)
				.bind(id)
				.all()
		).results;

	const history = async (action: string) =>
		(
			await database
				.prepare(
					"SELECT id, expense_id AS expenseId, after_json AS after FROM expense_history WHERE action = ? ORDER BY id",
				)
				.bind(action)
				.all<{ after: string; expenseId: string; id: number }>()
		).results.map((row) => ({ ...row, after: JSON.parse(row.after) }));

	const count = async (table: string) =>
		(await database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n"))!;

	/** Marks the actor's share of the expense as paid, or pending, through the Worker's own flow. */
	async function mark(actor: MemberActor, expenseId: string, status: "paid" | "pending") {
		const share = (await resolveActorShare(expenseId, actor)).unwrap();
		return setActorPaymentStatus(
			expenseId,
			status,
			actor,
			undefined,
			undefined,
			share ? paymentReview(share) : undefined,
		);
	}

	async function applyOffset() {
		await propose();
		await agreeAll();
		await apply(ALVARO);
	}

	it("lowers every debt of a closed path by the same amount without moving money", async () => {
		const before = await netPositions();
		await applyOffset();
		const detail = (await findAgreement(ALVARO, "offset")).unwrap()!;
		expect(detail.lines.map((line) => line.shareId)).toEqual(shareIds());
		expect(detail.participants.every((p) => p.agreedAt)).toBe(true);
		expect((await getSettlementSimulation(CAMILA)).unwrap()?.agreements).toMatchObject([
			{ id: "offset", amountMinor: 2000 },
		]);
		expect(
			(await findAgreement({ ...ALVARO, userId: CAMILA.userId }, "offset")).unwrap(),
		).toBeNull();

		expect(await remaining()).toEqual([1_000, 0, 3_000]);
		expect(await netPositions()).toEqual(before);
		// Camila's share is now paid in full, by the offset alone. No transfer was invented for it.
		expect(await count("reimbursements")).toBe(0);
		expect(await count("reimbursement_allocations")).toBe(0);
		const settled = await database
			.prepare("SELECT share_id, settled_minor FROM expense_share_settlements ORDER BY share_id")
			.all();
		expect(settled.results).toEqual(
			shareIds()
				.toSorted()
				.map((share_id) => ({ settled_minor: 2_000, share_id })),
		);

		// Each settlement_applied event names the exact share update it caused, and that update
		// names the offset, so reports never have to match events by time.
		const applied = await history("settlement_applied");
		expect(applied.map(({ after }) => [after.step, after.shareId, after.amountMinor])).toEqual(
			shareIds().map((shareId, index) => [index + 1, shareId, 2_000]),
		);
		const updates = await history("share_updated");
		for (const event of applied) {
			const update = updates.find(({ id }) => id === event.after.shareEventId);
			expect(update).toMatchObject({
				after: { settlementId: "offset", shareId: event.after.shareId },
				expenseId: event.expenseId,
			});
		}
	});

	it("refuses paths that are broken, unequal, repeated or proposed for someone else", async () => {
		const [ac, ct, ta] = shareIds();
		const refuse = async (attempt: Promise<unknown>, message: RegExp) =>
			expect(attempt).rejects.toThrow(message);
		// Trinidad owes Alvaro, not Camila: the path does not continue.
		await refuse(propose("broken", 2_000, [ac, ta]), /settlement_invalid/);
		await refuse(propose("repeated", 2_000, [ac, ac]), /settlement_invalid|UNIQUE/);
		await refuse(propose("overdrawn", 3_500, [ac, ct, ta]), /CHECK constraint/);
		await refuse(propose("fractional", 123.5), /CHECK constraint/);
		const forged = tick();
		await refuse(
			writeAs(
				database,
				CAMILA,
				forged,
				prepareOffsetProposal(database, ALVARO, forged, {
					amountMinor: 1_000,
					id: "forged",
					shareIds: [ac, ct, ta],
				}),
			),
			/settlement_invalid/,
		);
		const unequal = tick();
		await refuse(
			writeAs(database, CAMILA, unequal, [
				...prepareOffsetProposal(database, CAMILA, unequal, {
					amountMinor: 2_000,
					id: "unequal",
					shareIds: [ac],
				}),
				prepareLine(database, "unequal", 2, ct, 1_000),
			]),
			/settlement_invalid/,
		);
		// A path that never closes can be proposed but nobody can agree to it.
		await propose("open", 1_000, [ac, ct]);
		expect(await blockers("open")).toEqual([
			{ participantId: null, reason: "incomplete_terms", shareId: null },
		]);
		await refuse(agree(CAMILA, "open"), /settlement_changed/);
		expect(await count("settlements")).toBe(1);
	});

	it("needs every participant's own agreement, the proposer's included", async () => {
		await propose();
		await expect(apply(CAMILA)).rejects.toThrow(/settlement_changed/);
		// Nobody can agree for somebody else.
		const at = tick();
		await expect(
			writeAs(database, CAMILA, at, [prepareAgreement(database, ALVARO, at, "offset")]),
		).rejects.toThrow(/settlement_changed/);
		await agree(ALVARO);
		await agree(TRINIDAD);
		// The proposer counts only once they accept explicitly.
		await expect(apply(ALVARO)).rejects.toThrow(/settlement_changed/);
		await agree(CAMILA);
		await expect(agree(CAMILA)).rejects.toThrow(/settlement_changed/);
		await apply(TRINIDAD);
		await expect(apply(TRINIDAD)).rejects.toThrow(/settlement_changed/);
		expect(await remaining()).toEqual([1_000, 0, 3_000]);
		await expect(
			database.prepare("UPDATE settlement_lines SET amount_minor = 1").run(),
		).rejects.toThrow(/cannot change/);
		await expect(
			database.prepare("UPDATE settlement_participants SET agreed_at = NULL").run(),
		).rejects.toThrow(/settlement_changed/);
	});

	it("refuses consent that a later change made stale, and changes nothing", async () => {
		await propose();
		await propose("overlapping");
		await agreeAll();
		await agreeAll("overlapping");
		// Trinidad pays Alvaro part of the gas after everyone agreed.
		const payment = await recordReimbursement(
			{ amountMinor: 500, idempotencyKey: "gas", paidToParticipantId: ALVARO.participantId },
			TRINIDAD,
			"hash:gas",
			null,
		);
		expect(payment.kind).toBe("recorded");
		const before = await shares();
		expect(await blockers()).toEqual([
			{ participantId: null, reason: "expense_changed", shareId: path[2].shareId },
		]);
		// The last agreement and the application stand or fall together.
		await expect(apply(CAMILA)).rejects.toThrow(/settlement_changed/);
		expect(await shares()).toEqual(before);
		const at = tick();
		await writeAs(database, ALVARO, at, [
			prepareClosing(database, ALVARO, at, "offset", "outdated"),
		]);

		// A fresh proposal over the new balances applies. The overlapping one cannot overwrite it.
		await propose("fresh", 1_500);
		await agreeAll("fresh");
		await apply(TRINIDAD, "fresh");
		expect(await remaining()).toEqual([1_500, 500, 3_000]);
		await expect(apply(TRINIDAD, "overlapping")).rejects.toThrow(/settlement_changed/);
		expect(await remaining()).toEqual([1_500, 500, 3_000]);
	});

	it("applies all shares or none in one transaction", async () => {
		await propose();
		await agree(ALVARO);
		await agree(TRINIDAD);
		const before = await shares();
		// Camila leaves before agreeing and applying in the same batch.
		await database
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(CAMILA.participantId)
			.run();
		const at = tick();
		await expect(
			writeAs(database, TRINIDAD, at, [prepareApplication(database, TRINIDAD, at, "offset")]),
		).rejects.toThrow(/settlement_changed/);
		expect(await blockers()).toEqual([
			{ participantId: CAMILA.participantId, reason: "member_inactive", shareId: null },
		]);
		expect(await shares()).toEqual(before);
		const agreed = await database
			.prepare("SELECT COUNT(*) AS n FROM settlement_participants WHERE agreed_at IS NOT NULL")
			.first<number>("n");
		expect(agreed).toBe(2);
		expect(await count("expense_history WHERE action LIKE 'settlement%'")).toBe(0);
	});

	it("lets the rest be paid and guards what the offset lowered", async () => {
		const [internet, luz, gas] = path;
		await database
			.prepare("UPDATE expenses SET split_mode='open' WHERE id=?")
			.bind(internet.expenseId)
			.run();
		await applyOffset();
		expect(
			(
				await updateOpenShareAmount(TEST_HOUSEHOLD_ID, internet.shareId, 1_500, {
					id: ALVARO.userId,
					participantId: ALVARO.participantId,
				})
			).unwrap(),
		).toEqual({ kind: "settlement_linked" });

		// Paying what is left records only the residual, once, as a real payment.
		expect((await mark(ALVARO, internet.expenseId, "paid")).unwrap()).toMatchObject({
			kind: "updated",
		});
		const exact = await recordReimbursement(
			{ amountMinor: 1_000, idempotencyKey: "gas", paidToParticipantId: ALVARO.participantId },
			TRINIDAD,
			"hash:gas",
			null,
		);
		expect(exact.kind).toBe("recorded");
		expect(await remaining()).toEqual([0, 0, 2_000]);
		const transfers = await database
			.prepare("SELECT source, amount_minor AS amount FROM reimbursements ORDER BY rowid")
			.all();
		expect(transfers.results).toEqual([
			{ amount: 1_000, source: "mark" },
			{ amount: 1_000, source: "exact" },
		]);

		// Reopening the mark undoes only the mark.
		expect((await mark(ALVARO, internet.expenseId, "pending")).unwrap()).toMatchObject({
			kind: "updated",
		});
		expect(await remaining()).toEqual([1_000, 0, 2_000]);

		// Undoing what the offset paid, or the expense behind it, waits for a reversal.
		expect((await mark(CAMILA, luz.expenseId, "pending")).unwrap()).toEqual({
			kind: "settlement_linked",
		});
		await expect(
			database
				.prepare("UPDATE expenses SET expense_date='2026-10-19' WHERE id=?")
				.bind(gas.expenseId)
				.run(),
		).rejects.toThrow(/settlement_linked/);
		await expect(
			database
				.prepare("UPDATE expenses SET deleted_at=? WHERE id=?")
				.bind(tick(), luz.expenseId)
				.run(),
		).rejects.toThrow(/settlement_linked/);

		// Releasing real money restores only that amount. The agreement remains in force.
		const allocation = await database
			.prepare(
				"SELECT id, reimbursement_id AS transferId FROM reimbursement_allocations WHERE share_id = ?",
			)
			.bind(gas.shareId)
			.first<{ id: number; transferId: string }>();
		expect(
			(
				await releaseAllocation(TRINIDAD, {
					allocationId: allocation!.id,
					remainingMinor: 2_000,
					transferId: allocation!.transferId,
				})
			).unwrap().kind,
		).toBe("done");
		expect(await remaining()).toEqual([1_000, 0, 3_000]);
	});

	it("reverses with a fresh unanimous agreement and keeps the payments made since", async () => {
		await applyOffset();
		const [internet, luz] = path;
		await mark(ALVARO, internet.expenseId, "paid");
		const proofAt = tick();
		await writeAs(database, ALVARO, proofAt, [
			database
				.prepare(
					`INSERT INTO expense_share_payment_proofs
					 (share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
					 VALUES (?, 'proofs/internet', 'internet.png', 'image/png', 10, ?, ?)`,
				)
				.bind(internet.shareId, ALVARO.userId, proofAt),
		]);
		await recordReimbursement(
			{ amountMinor: 1_000, idempotencyKey: "gas", paidToParticipantId: ALVARO.participantId },
			TRINIDAD,
			"hash:gas",
			null,
		);

		const at = tick();
		await writeAs(
			database,
			TRINIDAD,
			at,
			prepareReversalProposal(database, TRINIDAD, at, "undo", "offset"),
		);
		// Agreeing to the offset was not agreeing to undo it.
		await expect(apply(TRINIDAD, "undo")).rejects.toThrow(/settlement_changed/);
		await agree(ALVARO, "undo");
		await agree(CAMILA, "undo");
		await expect(apply(CAMILA, "undo")).rejects.toThrow(/settlement_changed/);
		await agree(TRINIDAD, "undo");
		await apply(CAMILA, "undo");

		// Every debt is back by exactly 2.000. The mark and the exact payment still count.
		expect(await remaining()).toEqual([2_000, 2_000, 4_000]);
		const kept = await database
			.prepare(
				`SELECT r.source, a.amount_minor AS amount, a.by_mark AS byMark,
				        a.counted_as_partial AS counted, a.reversed_at AS reversedAt
				 FROM reimbursement_allocations a JOIN reimbursements r ON r.id = a.reimbursement_id
				 ORDER BY a.id`,
			)
			.all();
		expect(kept.results).toEqual([
			{ amount: 1_000, byMark: 1, counted: 1, reversedAt: null, source: "mark" },
			{ amount: 1_000, byMark: 0, counted: 0, reversedAt: null, source: "exact" },
		]);
		// The proof left the reopened share but stays in its history and keeps its file.
		const proofs = await database
			.prepare(
				"SELECT share_id AS shareId FROM expense_share_payment_proofs WHERE object_key = 'proofs/internet'",
			)
			.all();
		expect(proofs.results).toEqual([{ shareId: null }]);
		expect(
			await count(
				`reimbursement_proofs WHERE object_key = 'proofs/internet' AND share_id = '${internet.shareId}'`,
			),
		).toBe(1);
		const offset = await database
			.prepare("SELECT reversed_at FROM settlements WHERE id = 'offset'")
			.first<string>("reversed_at");
		expect(offset).not.toBeNull();
		const reversed = await history("settlement_reversed");
		expect(
			reversed.map(({ after }) => [after.shareId, after.reversalId, after.amountMinor]),
		).toEqual(shareIds().map((shareId) => [shareId, "undo", 2_000]));
		const updates = await history("share_updated");
		for (const event of reversed)
			expect(updates.find(({ id }) => id === event.after.shareEventId)?.after).toMatchObject({
				reversed: true,
				settlementId: "offset",
				shareId: event.after.shareId,
			});

		// Undone once, for good. The shares are free to change again.
		await expect(apply(CAMILA, "undo")).rejects.toThrow(/settlement_changed/);
		const again = tick();
		await expect(
			writeAs(
				database,
				ALVARO,
				again,
				prepareReversalProposal(database, ALVARO, again, "again", "offset"),
			),
		).rejects.toThrow(/settlement_invalid/);
		const version = await database
			.prepare("SELECT version FROM expenses WHERE id = ?")
			.bind(luz.expenseId)
			.first<number>("version");
		expect(
			(
				await softDeleteExpense(
					TEST_HOUSEHOLD_ID,
					luz.expenseId,
					TRINIDAD.userId,
					database,
					undefined,
					version!,
				)
			).unwrap().kind,
		).toBe("deleted");
	});

	it("keeps offsets inside one household", async () => {
		await insertTestHousehold(database, "household_other", "Otra casa", "other-");
		const outsider: MemberActor = {
			householdId: "household_other",
			participantId: "participant_outsider",
			userId: "user_outsider",
		};
		await insertTestUser(database, {
			householdId: "household_other",
			id: outsider.userId,
			participantId: outsider.participantId,
		});
		// An outsider can neither propose over this household's shares nor agree to its proposals.
		const at = tick();
		await expect(
			writeAs(database, outsider, at, [
				...prepareOffsetProposal(database, outsider, at, {
					amountMinor: 1_000,
					householdId: "household_other",
					id: "foreign",
					shareIds: shareIds(),
				}),
			]),
		).rejects.toThrow(/settlement_changed/);
		await propose();
		const agreeAt = tick();
		const [agreement] = await writeAs(database, outsider, agreeAt, [
			prepareAgreement(database, outsider, agreeAt, "offset"),
		]);
		expect(agreement.meta.changes).toBe(0);
		await expect(
			writeAs(database, CAMILA, tick(), [
				database
					.prepare(
						"INSERT INTO settlement_participants (settlement_id, participant_id, joined_at) SELECT 'offset', id, joined_at FROM participants WHERE id = ?",
					)
					.bind(outsider.participantId),
			]),
		).rejects.toThrow(/settlement_invalid/);
		// Acting in this household with the outsider's account is refused before anything runs.
		const forgedAt = tick();
		await expect(
			writeAs(database, { ...ALVARO, userId: outsider.userId }, forgedAt, [
				prepareAgreement(database, ALVARO, forgedAt, "offset"),
			]),
		).rejects.toThrow(/active_expense_actor/);
	});
});

describe("0032 migration", () => {
	let bindings: TestBindings | undefined;

	afterEach(async () => bindings?.dispose());

	it("changes no existing financial data", async () => {
		bindings = await createUnmigratedTestBindings();
		const { database } = bindings;
		state.database = database;
		const files = await migrationFiles();
		await applyMigrations(
			database,
			files.filter((file) => file < "0032"),
		);
		await insertTestHousehold(database, TEST_HOUSEHOLD_ID, "Casa de prueba", "");
		for (const actor of [ALVARO, CAMILA])
			await insertTestUser(database, { id: actor.userId, participantId: actor.participantId });
		// Use only fields available on 0031, before the new readers are deployed.
		const at = tick();
		await writeAs(database, CAMILA, at, [
			database
				.prepare(
					`INSERT INTO expenses
				(id, household_id, name, amount_minor, expense_date, paid_by_participant_id, kind_id, created_by_user_id, created_at, updated_at)
				VALUES ('old',?,'Arriendo',4000,'2026-07-12',?,'kind-other',?,?,?)`,
				)
				.bind(TEST_HOUSEHOLD_ID, CAMILA.participantId, CAMILA.userId, at, at),
			database
				.prepare(
					`INSERT INTO expense_shares
				(id,expense_id,participant_id,share_amount_minor,status,paid_to_participant_id,paid_at,marked_by_user_id,created_at,updated_at)
				VALUES ('old-share','old',?,4000,'paid',?,?,?,?,?)`,
				)
				.bind(ALVARO.participantId, CAMILA.participantId, at, CAMILA.userId, at, at),
		]);
		const snapshot = () =>
			database.batch(
				[
					"SELECT * FROM expenses ORDER BY id",
					"SELECT * FROM expense_shares ORDER BY id",
					"SELECT * FROM reimbursements ORDER BY id",
					"SELECT * FROM reimbursement_allocations ORDER BY id",
					"SELECT * FROM expense_history ORDER BY id",
					"SELECT * FROM expense_share_coverage ORDER BY share_id",
					"SELECT * FROM reimbursement_totals ORDER BY reimbursement_id",
				].map((sql) => database.prepare(sql)),
			);
		const before = (await snapshot()).map(({ results }) => results);
		await applyMigrations(
			database,
			files.filter((file) => file.startsWith("0032")),
		);
		expect((await snapshot()).map(({ results }) => results)).toEqual(before);
	});
});
