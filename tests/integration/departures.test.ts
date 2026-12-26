import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
	userId: null as string | null,
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database!,
}));
vi.mock("@/auth", () => ({
	auth: async () =>
		state.userId && {
			user: { displayName: state.userId, id: state.userId, username: state.userId },
		},
}));

import { POST as answerUndo } from "@/app/api/former/[participantId]/agreements/[agreementId]/decision/route";
import { POST as requestUndo } from "@/app/api/former/[participantId]/agreements/[agreementId]/reversal/route";
import { POST as accountForPayment } from "@/app/api/former/[participantId]/agreements/[agreementId]/payment/route";
import { POST as answerFormer } from "@/app/api/former/[participantId]/charges/[chargeId]/answer/route";
import { PUT as dateFormer } from "@/app/api/former/[participantId]/departure/route";
import { POST as issueFormer } from "@/app/api/former/[participantId]/statements/route";
import { POST as applyFormer } from "@/app/api/former/[participantId]/transfers/[transferId]/application/route";
import { POST as previewApplication } from "@/app/api/former/[participantId]/transfers/[transferId]/application/preview/route";
import { GET as proofFormer } from "@/app/api/former/[participantId]/transfers/[transferId]/proofs/[proofId]/route";
import { POST as voidFormer } from "@/app/api/former/[participantId]/transfers/[transferId]/void/route";
import { POST as previewFormer } from "@/app/api/former/[participantId]/transfers/preview/route";
import { POST as recordFormer } from "@/app/api/former/[participantId]/transfers/route";
import { GET as readExpense } from "@/app/api/expenses/[id]/route";
import {
	getAccounts,
	getAccountsForMembers,
	getDepartureDetails,
	issueFinalStatement,
	reviewFinalStatement,
} from "@/lib/db/departure-accounts";
import { answerCharge, proposeCharge } from "@/lib/db/departure-charges";
import {
	cancelDeparture,
	findCurrentDeparture,
	findFormerActor,
	listDepartureEvents,
	listFormerHouseholds,
	listWaitingDepartures,
	setDepartureDay,
} from "@/lib/db/departures";
import { expenseActorBatch } from "@/lib/db/expense-history";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { restoreExpense } from "@/lib/db/restore-expense";
import {
	createExpense,
	findExpenseById,
	softDeleteExpense,
	updateExpense,
} from "@/lib/db/expenses";
import {
	acceptInvitation,
	createHouseholdInvitation,
	endHouseholdMembership,
	removeHouseholdMember,
	setHouseholdMemberRole,
} from "@/lib/db/households";
import { decideAgreement, proposeAgreement } from "@/lib/db/settlement-actions";
import { getSettlementSimulation } from "@/lib/db/settlement-simulation";
import { getRedirectReview, resolveRedirect } from "@/lib/db/redirect-payment";
import { previewTransferApplication, releaseAllocation } from "@/lib/db/transfers";
import { reviewExpenseCorrection, reviewExpenseDeletion } from "@/lib/services/expense-review";
import { recordActorTransfer, reviewActorTransfer } from "@/lib/services/transfers";
import type { MemberActor } from "@/lib/types/actor";
import type { ChargeInput, Departure } from "@/lib/types/departure";
import { prorateBill, withCreditor } from "@/lib/util/departure";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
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
const ANA = member("ana");
const BETO = member("beto");
const SOL = member("sol");

const LEDGER_TABLES = [
	"expenses",
	"expense_shares",
	"reimbursements",
	"reimbursement_allocations",
	"expense_history",
];

describe("departures", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		state.userId = SOL.userId;
		await insertMembers();
	});

	afterEach(() => bindings.dispose());

	async function insertMembers() {
		for (const [actor, displayName, role] of [
			[ANA, "Ana", "admin"],
			[BETO, "Beto", "member"],
			[SOL, "Sol", "member"],
			[member("zoe"), "Zoe", "member"],
		] as const)
			await insertTestUser(database, {
				displayName,
				id: actor.userId,
				participantId: actor.participantId,
				role,
			});
	}

	async function buy(payer: MemberActor, people: MemberActor[], amountMinor: number, name: string) {
		const created = await createExpense(
			TEST_HOUSEHOLD_ID,
			{
				amountMinor,
				currency: "CLP",
				expenseDate: "2026-06-05",
				kindId: "kind-other",
				name,
				paidByParticipantId: payer.participantId,
				participantIds: people.map(({ participantId }) => participantId),
			},
			payer.userId,
		);
		return created.unwrap().id;
	}

	const leave = async (actor = SOL) =>
		expect((await endHouseholdMembership(TEST_HOUSEHOLD_ID, actor.userId)).unwrap().kind).toBe(
			"updated",
		);

	async function rejoin(actor = SOL) {
		const invitation = (
			await createHouseholdInvitation(TEST_HOUSEHOLD_ID, ANA.userId, "member")
		).unwrap()!;
		const joined = await acceptInvitation(invitation.token, {
			displayName: "Sol",
			id: actor.userId,
		});
		expect(joined.unwrap().kind).toBe("joined");
	}

	async function depart(departureOn = "2026-06-12", actor = SOL) {
		const change = await setDepartureDay(
			actor,
			{ departureOn, participantId: SOL.participantId, version: null },
			database,
		);
		const { departure } = change.unwrap() as { departure: { id: string; version: number } };
		return departure;
	}

	const former = async () => (await findFormerActor(SOL.userId, SOL.participantId)).unwrap()!;

	async function reviewed(actor: MemberActor, departure: Departure) {
		const review = (await reviewFinalStatement(actor, departure)).unwrap();
		if (review?.kind !== "review") throw new Error("Expected a reviewable statement.");
		return review;
	}

	/** A June bill of 30.000 that Ana paid: 12 of 30 days for Sol, and Beto stayed. */
	function juneBill(requestKey: string, over: Partial<{ departureOn: string }> = {}): ChargeInput {
		const others = [ANA.participantId, BETO.participantId];
		const { parts } = prorateBill({
			departingId: SOL.participantId,
			departureOn: over.departureOn ?? "2026-06-12",
			othersIds: others,
			periodEnd: "2026-06-30",
			periodStart: "2026-06-01",
			totalMinor: 30_000,
		})!;
		return {
			creditorId: ANA.participantId,
			expenseOn: "2026-06-30",
			kind: "bill",
			label: "Luz de junio",
			othersIds: others,
			parts: withCreditor(parts, ANA.participantId),
			periodEnd: "2026-06-30",
			periodStart: "2026-06-01",
			requestKey,
			totalMinor: 30_000,
		};
	}

	const ledger = async () => {
		const tables = await database.batch(
			LEDGER_TABLES.map((table) => database.prepare(`SELECT * FROM ${table} ORDER BY id`)),
		);
		return tables.map(({ results }) => results);
	};

	type Handler = (request: Request, context: never) => Promise<Response>;
	const call = (
		handler: Handler,
		body: unknown = undefined,
		params: Record<string, string> = {},
		headers: Record<string, string> = {},
	) =>
		handler(
			new Request("https://depto.test/api", {
				body:
					body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
				headers,
				method: body === undefined ? "GET" : "POST",
			}),
			{ params: Promise.resolve({ participantId: SOL.participantId, ...params }) } as never,
		);

	function transferForm(transfer: object, proof?: Uint8Array) {
		const form = new FormData();
		form.set("transfer", JSON.stringify(transfer));
		if (proof) form.set("proof", new File([proof as BlobPart], "banco.png", { type: "image/png" }));
		return form;
	}

	async function reviewedTransfer(amountMinor: number, idempotencyKey: string, to = ANA) {
		const input = { amountMinor, paidOn: "2026-07-01", paidToParticipantId: to.participantId };
		const { confirmationToken } = (await (await call(previewFormer, input)).json()) as {
			confirmationToken: string;
		};
		return { ...input, confirmationToken, idempotencyKey };
	}

	it("lets someone reconcile and settle after leaving, without any other access", async () => {
		const rent = await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		const own = await buy(SOL, [BETO, SOL], 6_000, "Feria");
		const unrelated = await buy(ANA, [ANA, member("zoe")], 8_000, "Regalo secreto");
		await leave();

		expect(
			(
				await readExpense(new Request("https://depto.test/api"), {
					params: Promise.resolve({ id: rent }),
				})
			).status,
		).toBe(403);
		const before = await ledger();
		expect((await call(dateFormer, { departureOn: "2026-06-12", version: null })).status).toBe(200);

		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const actor = await former();
		expect(departure).toMatchObject({ accessEndedAt: actor.accessEndedAt, returned: false });
		const review = await reviewed(actor, departure);
		expect(review.snapshot).toMatchObject({ dueMinor: 3_000, owedMinor: 10_000 });
		const issued = await call(issueFormer, { reviewToken: review.reviewToken });
		expect(await issued.json()).toMatchObject({ number: 1 });
		const details = (await getDepartureDetails(actor, departure)).unwrap();
		expect(details?.review).toEqual(review);
		expect(details?.statements).toMatchObject([{ number: 1, snapshot: review.snapshot }]);
		expect(details?.events.length).toBeGreaterThan(0);
		expect(JSON.stringify(details)).not.toMatch(new RegExp(`Zoe|Regalo|${unrelated}`));
		// Stating a day and keeping a statement move no money and touch no debt.
		expect(await ledger()).toEqual(before);

		const accounts = await accountsOf(SOL);
		expect(accounts.lines.map(({ expenseId }) => expenseId).sort()).toEqual([rent, own].sort());
		expect(accounts.people.map(({ name }) => name).sort()).toEqual([
			"Ana",
			"Beto",
			"Sol (ya no está en la casa)",
		]);
		expect(JSON.stringify([accounts, review])).not.toMatch(new RegExp(`Zoe|Regalo|${unrelated}`));

		const transfer = await reviewedTransfer(10_000, "pay-1");
		const recorded = await call(recordFormer, transferForm(transfer, PNG_BYTES));
		const { id } = (await recorded.json()) as { id: string };
		expect(recorded.status).toBe(200);
		const retried = await call(recordFormer, transferForm(transfer, PNG_BYTES));
		expect(await retried.json()).toEqual({ id, replayed: true });
		// The same key with other data is refused instead of looking like a success.
		expect((await call(recordFormer, transferForm(transfer))).status).toBe(409);

		const settled = await accountsOf(SOL);
		expect(settled.lines.find(({ expenseId }) => expenseId === rent)).toMatchObject({
			paidMinor: 10_000,
			remainingMinor: 0,
		});
		expect(settled.transfers).toMatchObject([{ amountMinor: 10_000, paidOn: "2026-07-01" }]);
		const proof = await call(proofFormer, undefined, {
			proofId: String(settled.transfers[0].proofIds[0]),
			transferId: id,
		});
		expect(new Uint8Array(await proof.arrayBuffer())).toEqual(new Uint8Array(PNG_BYTES));
		const statement = await database
			.prepare("SELECT snapshot ->> 'owedMinor' AS owed FROM departure_statements")
			.all();
		expect(statement.results).toEqual([{ owed: 10_000 }]);
		await rejoin();
		expect((await getAccounts(actor)).unwrap()).toBeNull();
		expect((await getDepartureDetails(actor, departure)).unwrap()).toBeNull();
		expect((await issueFinalStatement(actor, departure, review.reviewToken)).unwrap().kind).toBe(
			"changed",
		);
		expect(
			(
				await call(proofFormer, undefined, {
					proofId: String(settled.transfers[0].proofIds[0]),
					transferId: id,
				})
			).status,
		).toBe(404);
	});

	async function payBeforeLeaving(expenseId: string, amountMinor: number) {
		const payment = await recordReimbursement(
			{
				amountMinor,
				paidToParticipantId: ANA.participantId,
				expenseIds: [expenseId],
				idempotencyKey: expenseId,
			},
			SOL,
			expenseId,
			null,
			database,
		);
		if (payment.kind !== "recorded") throw new Error(payment.kind);
		return payment.payment.id;
	}

	it("keeps both installments when a share closes after leaving, without reviving older purchases", async () => {
		const unrelated = await payBeforeLeaving(await buy(ANA, [SOL], 900, "Ya pagada"), 900);
		const grocery = await buy(ANA, [SOL], 3_800, "Compra del sábado");
		const first = await payBeforeLeaving(grocery, 1_300);
		await depart();
		await leave();
		const actor = await former();
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const initial = await reviewed(actor, departure);
		expect(initial.snapshot.owedMinor).toBe(2_500);

		// Do not save an interim statement. It must not be necessary to keep the first payment.
		const end = await call(
			recordFormer,
			transferForm(await reviewedTransfer(2_500, "last"), PNG_BYTES),
		);
		expect(end.status).toBe(200);
		const { id: last } = (await end.json()) as { id: string };
		const details = (await getDepartureDetails(actor, departure)).unwrap()!;
		expect(details.accounts.transfers).toMatchObject([
			{ id: first, amountMinor: 1_300, canVoid: false },
			{ id: last, amountMinor: 2_500, canVoid: true },
		]);
		const final = await reviewed(actor, departure);
		expect(final.snapshot).toMatchObject({
			owedMinor: 0,
			lines: [],
			transfers: [{ id: first }, { id: last }],
		});
		expect(JSON.stringify(final.snapshot)).not.toMatch(
			/proofIds|canVoid|recordedByUserId|idempotencyKey/,
		);
		expect(JSON.stringify(details)).not.toContain(unrelated);
		expect((await call(issueFormer, { reviewToken: final.reviewToken })).status).toBe(200);
		const admin = (await getDepartureDetails(ANA, departure)).unwrap()!;
		expect(admin.statements[0].snapshot).toEqual(final.snapshot);
	});

	it("keeps a payment on its planned departure until cancellation", async () => {
		const expenseId = await buy(ANA, [SOL], 500, "Feria");
		await depart();
		const plan = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const initial = await reviewed(SOL, plan);
		expect((await issueFinalStatement(SOL, plan, initial.reviewToken)).unwrap().kind).toBe(
			"issued",
		);
		const id = await payBeforeLeaving(expenseId, 500);
		expect((await reviewed(SOL, plan)).snapshot.transfers).toMatchObject([{ id }]);

		expect(
			(await cancelDeparture(SOL, { departureId: plan.id, version: plan.version })).unwrap().kind,
		).toBe("done");
		await depart("2026-07-17");
		const next = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect((await reviewed(SOL, next)).snapshot.transfers).toEqual([]);
	});

	it("keeps old copies available without carrying a settled payment into a later stay", async () => {
		await buy(ANA, [SOL], 3_800, "Primera estadía");
		await depart();
		await leave();
		const first = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const initial = await reviewed(await former(), first);
		expect(initial.snapshot.owedMinor).toBe(3_800);
		expect((await call(issueFormer, { reviewToken: initial.reviewToken })).status).toBe(200);
		const paid = await call(recordFormer, transferForm(await reviewedTransfer(3_800, "old-stay")));
		expect(paid.status).toBe(200);
		const { id } = (await paid.json()) as { id: string };
		expect((await reviewed(await former(), first)).snapshot.transfers).toMatchObject([{ id }]);

		await rejoin();
		await depart("2026-07-17");
		await leave();
		const next = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect(next.id).not.toBe(first.id);
		const actor = await former();
		const final = await reviewed(actor, next);
		expect(final.snapshot).toMatchObject({ owedMinor: 0, lines: [], transfers: [] });
		expect((await call(issueFormer, { reviewToken: final.reviewToken })).status).toBe(200);
		const details = (await getDepartureDetails(actor, next)).unwrap()!;
		expect(details.statements).toMatchObject([
			{ departureId: next.id, snapshot: final.snapshot },
			{ departureId: first.id, snapshot: initial.snapshot },
		]);
		expect(details.accounts.lines).toMatchObject([
			{ shareId: initial.snapshot.lines[0].shareId, remainingMinor: 0 },
		]);
	});

	it("refuses anyone else, connected apps, and accounts without a former membership", async () => {
		await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		const body = {
			amountMinor: 10_000,
			paidOn: "2026-07-01",
			paidToParticipantId: ANA.participantId,
		};
		// Still a member: the member routes apply.
		expect((await call(previewFormer, body)).status).toBe(404);
		await leave();
		expect((await call(previewFormer, body)).status).toBe(200);
		expect(
			(await call(previewFormer, body, {}, { authorization: `Bearer ${"a".repeat(43)}` })).status,
		).toBe(401);
		expect((await call(previewFormer, body, {}, { origin: "https://example.test" })).status).toBe(
			401,
		);
		state.userId = BETO.userId;
		expect((await call(previewFormer, body)).status).toBe(404);
		state.userId = SOL.userId;
		const staleActor = await former();
		await database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), SOL.userId)
			.run();
		expect((await getAccounts(staleActor)).unwrap()).toBeNull();
		expect((await getDepartureDetails(staleActor, null)).unwrap()).toBeNull();
		expect((await call(previewFormer, body)).status).toBe(404);
	});

	it("stops the former path when access returns, even between the check and the write", async () => {
		const expenseId = await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		await depart();
		await leave();
		const actor = await former();
		const input = {
			amountMinor: 10_000,
			paidOn: "2026-07-01",
			paidToParticipantId: ANA.participantId,
		};
		const preview = (await reviewActorTransfer(actor, input)).unwrap();
		if (preview.kind !== "review") throw new Error("Expected a review.");
		const endedAt = actor.accessEndedAt;
		// Let the preview and proof upload both succeed before the membership changes.
		state.receipts = {
			delete: bindings.receipts.delete.bind(bindings.receipts),
			put: async (key: string, value: ArrayBuffer) => {
				const stored = await bindings.receipts.put(key, value);
				await rejoin();
				return stored;
			},
		} as unknown as R2Bucket;

		const recorded = await recordActorTransfer(
			actor,
			{ ...input, confirmationToken: preview.review.confirmationToken, idempotencyKey: "late" },
			{ bytes: new Uint8Array(PNG_BYTES), contentType: "image/png", filename: "banco.png" },
		);
		expect(recorded.err && recorded.val.kind).toBe("forbidden");
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
		expect((await reviewActorTransfer(actor, input)).unwrap().kind).toBe("not_found");
		expect((await former()) === null).toBe(true);
		const [past] = (await database.prepare("SELECT id, access_ended_at FROM departures").all())
			.results;
		expect(past.access_ended_at).toBe(endedAt);
		// The debt and the identity survive, and a new stay has no departure day yet.
		const share = (await findExpenseById(TEST_HOUSEHOLD_ID, expenseId))
			.unwrap()!
			.shares.find(({ participant }) => participant.id === SOL.participantId);
		expect(share).toMatchObject({ remainingMinor: 10_000 });
		expect((await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()).toBeNull();
	});

	it("still works after the household closes and its admins change", async () => {
		await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		await depart("2026-06-12", ANA);
		expect(
			(await removeHouseholdMember(TEST_HOUSEHOLD_ID, ANA.userId, SOL.userId)).unwrap().kind,
		).toBe("updated");
		await setHouseholdMemberRole(TEST_HOUSEHOLD_ID, ANA.userId, BETO.userId, "admin");
		for (const actor of [ANA, member("zoe"), BETO]) await leave(actor);
		const households = (await listFormerHouseholds(SOL.userId)).unwrap();
		expect(households).toMatchObject([{ householdName: "Casa de prueba", waitingCount: 0 }]);
		expect((await accountsOf(SOL)).lines).toMatchObject([{ remainingMinor: 10_000 }]);
		const transfer = await reviewedTransfer(10_000, "archived");
		expect((await call(recordFormer, transferForm(transfer))).status).toBe(200);
	});

	it("creates a prorated debt only once everyone with a part has agreed", async () => {
		const departure = await depart();
		const before = await ledger();
		await leave();
		const proposed = (await proposeCharge(ANA, departure.id, juneBill("k1"))).unwrap();
		const { chargeId } = proposed as { chargeId: string };
		expect((await proposeCharge(ANA, departure.id, juneBill("k1"))).unwrap()).toEqual({
			...proposed,
			replayed: true,
		});
		expect(
			(await proposeCharge(ANA, departure.id, { ...juneBill("k1"), label: "Gas" })).unwrap().kind,
		).toBe("conflict");
		expect((await listFormerHouseholds(SOL.userId)).unwrap()[0].waitingCount).toBe(1);
		// Someone without a part, admin or not, cannot answer for the others.
		expect((await answerCharge(member("zoe"), chargeId, "agree")).unwrap().kind).toBe("not_found");
		expect((await call(answerFormer, { answer: "agree" }, { chargeId })).status).toBe(200);
		expect(await ledger()).toEqual(before);

		// Two retries of the last agreement create one expense.
		await Promise.all([
			answerCharge(BETO, chargeId, "agree"),
			answerCharge(BETO, chargeId, "agree"),
		]);
		const expenses = await database
			.prepare("SELECT id, amount_minor, expense_date FROM expenses")
			.all<{ id: string }>();
		expect(expenses.results).toMatchObject([{ amount_minor: 30_000, expense_date: "2026-06-30" }]);
		const expense = (await findExpenseById(TEST_HOUSEHOLD_ID, expenses.results[0].id)).unwrap()!;
		expect(
			Object.fromEntries(expense.shares.map((s) => [s.participant.name, s.remainingMinor])),
		).toEqual({ Ana: 0, Beto: 13_000, Sol: 4_000 });

		// Nobody can change alone what the others agreed to.
		const fields = {
			amountMinor: 60_000,
			currency: "CLP" as const,
			expenseDate: "2026-06-30",
			kindId: "kind-other",
			name: "Luz",
			paidByParticipantId: ANA.participantId,
			participantIds: [ANA, BETO, SOL].map(({ participantId }) => participantId),
			resetPaidReimbursements: false,
			shareAllocations: [ANA, BETO, SOL].map(({ participantId }) => ({
				participantId,
				shareAmountMinor: 20_000,
			})),
			splitMode: "custom" as const,
		};
		const admin = {
			...ANA,
			displayName: "Ana",
			householdRole: "admin" as const,
			source: "session" as const,
			username: "ana",
		};
		const edit = async (patch: typeof fields) =>
			(await updateExpense(TEST_HOUSEHOLD_ID, expense.id, patch, admin)).unwrap();
		expect(await edit(fields)).toEqual({ kind: "departure_agreed" });
		const agreedTerms = {
			...fields,
			amountMinor: 30_000,
			shareAllocations: expense.shares.map(({ participant, shareAmountMinor }) => ({
				participantId: participant.id,
				shareAmountMinor,
			})),
		};
		expect(await edit({ ...agreedTerms, expenseDate: "2026-07-01" })).toEqual({
			kind: "departure_agreed",
		});
		// A review says so before showing figures that can never happen. A better name is fine.
		for (const review of [
			reviewExpenseCorrection(admin, expense.id, { details: { expenseDate: "2026-07-01" } }),
			reviewExpenseDeletion(admin, expense.id),
		])
			expect(await review).toEqual({ kind: "departure_agreed" });
		expect((await edit(agreedTerms)).kind).toBe("updated");
		const deleted = await softDeleteExpense(TEST_HOUSEHOLD_ID, expense.id, ANA.userId);
		expect(deleted.unwrap()).toEqual({ kind: "departure_agreed" });
	});

	it("uses prior credit once when the last signer creates a bill and never restores it twice", async () => {
		const old = await buy(ANA, [SOL], 3000, "Compra devuelta");
		const payment = await recordReimbursement(
			{
				amountMinor: 3000,
				expenseIds: [old],
				paidToParticipantId: ANA.participantId,
				idempotencyKey: "return",
			},
			SOL,
			"return",
			null,
			database,
		);
		expect(payment.kind).toBe("recorded");
		const read = async (id: string) =>
			(await findExpenseById(TEST_HOUSEHOLD_ID, id, database)).unwrap()!;
		const remove = async (id: string) =>
			(
				await softDeleteExpense(
					TEST_HOUSEHOLD_ID,
					id,
					ANA.userId,
					database,
					undefined,
					(await read(id)).version,
					"credit",
				)
			).unwrap().kind;
		expect(await remove(old)).toBe("deleted");
		const departure = await depart();
		const { chargeId } = (await proposeCharge(ANA, departure.id, juneBill("credit"))).unwrap() as {
			chargeId: string;
		};
		await answerCharge(SOL, chargeId, "agree");
		await Promise.all([
			answerCharge(BETO, chargeId, "agree"),
			answerCharge(BETO, chargeId, "agree"),
		]);
		const bill = await database
			.prepare("SELECT expense_id FROM departure_charges WHERE id=?")
			.bind(chargeId)
			.first<string>("expense_id");
		const share = async (id: string) =>
			(await read(id)).shares.find((s) => s.participant.id === SOL.participantId)!;
		expect(await share(bill!)).toMatchObject({ shareAmountMinor: 4000, remainingMinor: 1000 });
		expect(await remove(bill!)).toBe("departure_agreed");
		expect(
			(await restoreExpense(TEST_HOUSEHOLD_ID, old, ANA.userId, false, database)).unwrap()?.status,
		).toBe("restored");
		expect((await share(old)).remainingMinor).toBe(3000);
		expect((await share(bill!)).remainingMinor).toBe(1000);
	});

	it("qualifies reconstructed transfer details without exposing another account or payment key", async () => {
		await buy(SOL, [SOL, ANA], 5000, "Gasto antiguo");
		const result = await recordReimbursement(
			{
				amountMinor: 500,
				paidToParticipantId: SOL.participantId,
				idempotencyKey: "original-private-key",
			},
			ANA,
			"original",
			null,
			database,
		);
		if (result.kind !== "recorded") throw new Error(result.kind);
		await database
			.prepare("UPDATE reimbursements SET evidence='reconstructed_unverified' WHERE id=?")
			.bind(result.payment.id)
			.run();
		await depart();
		await leave();
		const actor = await former();
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const details = (await getDepartureDetails(actor, departure)).unwrap()!;
		const money = {
			amountMinor: 500,
			evidence: "reconstructed_unverified",
			originalAmountMinor: null,
		};
		expect(details.accounts.transfers).toMatchObject([{ ...money, canVoid: false }]);
		expect((await reviewed(actor, departure)).snapshot.transfers).toMatchObject([money]);
		expect(JSON.stringify(details)).not.toMatch(
			/user_ana|recordedByUserId|idempotencyKey|original-private-key/,
		);
		expect((await getAccountsForMembers(SOL, SOL.participantId)).unwrap()).toBeNull();
	});

	it("rejects a date from a replaced departure even at the same version", async () => {
		const old = await depart();
		expect(
			(await cancelDeparture(ANA, { departureId: old.id, version: old.version })).unwrap().kind,
		).toBe("done");
		const current = await depart("2026-06-18");
		expect(current.version).toBe(old.version);
		const edit = {
			departureId: old.id,
			departureOn: "2026-06-15",
			participantId: SOL.participantId,
			version: old.version,
		};
		expect((await setDepartureDay(SOL, edit)).unwrap().kind).toBe("changed");
		expect(
			(await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap(),
		).toMatchObject({ id: current.id, departureOn: "2026-06-18" });
	});

	it("distinguishes concurrent date corrections from a retry of the winning day", async () => {
		const old = await depart();
		const edit = { departureId: old.id, participantId: SOL.participantId, version: old.version };
		const replies = await Promise.all(
			["2026-06-14", "2026-06-18"].map((departureOn) =>
				setDepartureDay(SOL, { ...edit, departureOn }),
			),
		);
		expect(replies.map((r) => r.unwrap().kind).sort()).toEqual(["changed", "done"]);
		const current = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect(
			(await setDepartureDay(SOL, { ...edit, departureOn: current.departureOn })).unwrap().kind,
		).toBe("done");
		expect((await listDepartureEvents(old.id)).unwrap()).toHaveLength(2);
	});

	it("does not revive past consent when the same departure day is restored", async () => {
		const departure = await depart();
		const proposal = (await proposeCharge(ANA, departure.id, juneBill("before-change"))).unwrap();
		if (proposal.kind !== "done") throw new Error(proposal.kind);
		await answerCharge(BETO, proposal.chargeId, "agree");
		const edit = { departureId: departure.id, participantId: SOL.participantId };
		for (const [version, departureOn] of [
			[1, "2026-06-15"],
			[2, "2026-06-12"],
		] as const)
			expect((await setDepartureDay(SOL, { ...edit, departureOn, version })).unwrap().kind).toBe(
				"done",
			);
		expect((await listWaitingDepartures(SOL.participantId)).unwrap()).toHaveLength(0);
		expect((await answerCharge(SOL, proposal.chargeId, "agree")).unwrap().kind).toBe("changed");
		expect(await database.prepare("SELECT count(*) AS n FROM expenses").first("n")).toBe(0);
	});

	it("keeps unknown bill participants private even after they report another expected bill", async () => {
		await buy(ANA, [ANA, SOL], 4000, "Arriendo");
		const departure = await depart();
		await leave();
		const actor = await former();
		expect((await proposeCharge(ANA, departure.id, juneBill("anon"))).unwrap().kind).toBe("done");
		const request = {
			kind: "adjustment",
			debtorId: BETO.participantId,
			creditorId: SOL.participantId,
			label: "Garantía",
			amountMinor: 1200,
			requestKey: "bad-adjustment",
		} as const;
		for (const step of [1, 2]) {
			if (step === 2)
				expect(
					(
						await proposeCharge(BETO, departure.id, {
							kind: "expected",
							label: "Agua",
							periodStart: "2026-06-01",
							periodEnd: "2026-06-30",
							requestKey: "notice",
						})
					).unwrap().kind,
				).toBe("done");
			const account = await accountsOf(actor);
			expect(account.people.map((p) => p.id)).not.toContain(BETO.participantId);
			expect(account.charges.find((c) => c.label === "Luz de junio")?.otherParts).toMatchObject({
				count: 1,
				amountMinor: 13_000,
			});
			expect((await proposeCharge(actor, departure.id, request)).unwrap().kind).toBe("invalid");
		}
	});

	it("names the proposed counterparty only for that decision without adding a former contact", async () => {
		const departure = await depart();
		await leave();
		const actor = await former();
		const proposal = {
			kind: "adjustment",
			label: "Llaves",
			amountMinor: 50_000,
			debtorId: SOL.participantId,
			creditorId: BETO.participantId,
			requestKey: "llaves",
		} as const;
		expect((await proposeCharge(BETO, departure.id, proposal)).unwrap().kind).toBe("done");
		const account = await accountsOf(actor);
		expect(account.people.map((p) => p.id)).not.toContain(BETO.participantId);
		expect(account.charges[0]).toMatchObject({
			creditorId: BETO.participantId,
			counterparties: [{ id: BETO.participantId, name: "Beto" }],
		});
		expect(
			(await proposeCharge(actor, departure.id, { ...proposal, requestKey: "another" })).unwrap()
				.kind,
		).toBe("invalid");
		const current = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect(
			(await reviewed(actor, current)).snapshot.charges[0].counterparties?.map((p) => p.name),
		).toEqual(["Beto"]);
	});

	it("identifies each person reimbursing a former payer only within that bill", async () => {
		const departure = await depart();
		await leave();
		const actor = await former();
		const proposal = { ...juneBill("own"), creditorId: SOL.participantId };
		expect((await proposeCharge(ANA, departure.id, proposal)).unwrap().kind).toBe("done");
		const account = await accountsOf(actor);
		expect(account.people.map((p) => p.id)).toEqual([SOL.participantId]);
		const charge = account.charges[0];
		expect(charge.parts.map((p) => p.amountMinor)).toEqual([4000, 13000, 13000]);
		expect(charge.counterparties?.map((p) => p.name)).toEqual(["Ana", "Beto"]);
		expect(charge.otherParts.count).toBe(0);
		const current = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect((await reviewed(actor, current)).snapshot.charges[0].counterparties).toEqual(
			charge.counterparties,
		);
		expect(
			(await proposeCharge(actor, departure.id, { ...proposal, requestKey: "fresh" })).unwrap()
				.kind,
		).toBe("invalid");
	});

	it("needs a new agreement after the day, the terms, or the decision change", async () => {
		const departure = await depart();
		const first = (await proposeCharge(ANA, departure.id, juneBill("k1"))).unwrap() as {
			chargeId: string;
		};
		await answerCharge(BETO, first.chargeId, "agree");
		const moved = await setDepartureDay(SOL, {
			departureId: departure.id,
			departureOn: "2026-06-15",
			participantId: SOL.participantId,
			version: departure.version,
		});
		expect(moved.unwrap().kind).toBe("done");
		expect((await answerCharge(SOL, first.chargeId, "agree")).unwrap().kind).toBe("changed");
		// Parts worked out with the previous day are refused, so nobody agrees to a stale amount.
		expect((await proposeCharge(ANA, departure.id, juneBill("k2"))).unwrap().kind).toBe("changed");
		const second = (
			await proposeCharge(ANA, departure.id, {
				...juneBill("k3", { departureOn: "2026-06-15" }),
				replacesId: first.chargeId,
			})
		).unwrap() as { chargeId: string };
		await answerCharge(BETO, second.chargeId, "agree");
		expect((await answerCharge(SOL, second.chargeId, "decline")).unwrap().kind).toBe("done");
		expect((await answerCharge(SOL, second.chargeId, "agree")).unwrap().kind).toBe("changed");
		const accounts = (await getAccountsForMembers(ANA, SOL.participantId)).unwrap()!;
		expect(accounts.charges.map(({ state: charge }) => charge).sort()).toEqual([
			"declined",
			"replaced",
		]);
		expect((await database.prepare("SELECT id FROM expenses").all()).results).toEqual([]);
		expect((await listDepartureEvents(departure.id)).unwrap()).toMatchObject([
			{ action: "date_changed", afterOn: "2026-06-15", beforeOn: "2026-06-12" },
			{ action: "opened", afterOn: "2026-06-12", beforeOn: null },
		]);
	});

	it("notes a bill nobody can owe yet, and refuses a correction once everyone agreed", async () => {
		const departure = await depart();
		const noted = (
			await proposeCharge(ANA, departure.id, {
				kind: "expected",
				label: "Luz de junio",
				periodEnd: "2026-06-30",
				periodStart: "2026-06-01",
				requestKey: "noted",
			})
		).unwrap() as { chargeId: string };
		const charge = async (id: string) =>
			(await getAccountsForMembers(ANA, SOL.participantId))
				.unwrap()!
				.charges.find((found) => found.id === id);
		expect(await charge(noted.chargeId)).toMatchObject({
			creditorId: null,
			expenseOn: null,
			parts: [],
			state: "expected",
			totalMinor: null,
		});
		expect((await answerCharge(ANA, noted.chargeId, "agree")).unwrap().kind).toBe("not_found");

		const bill = (
			await proposeCharge(ANA, departure.id, { ...juneBill("bill"), replacesId: noted.chargeId })
		).unwrap() as { chargeId: string };
		for (const actor of [BETO, SOL])
			expect((await answerCharge(actor, bill.chargeId, "agree")).unwrap().kind).toBe("done");
		// Ana was still correcting it. Accepting this one too would charge the bill twice.
		const late = { ...juneBill("late"), label: "Luz corregida", replacesId: bill.chargeId };
		expect((await proposeCharge(ANA, departure.id, late)).unwrap().kind).toBe("changed");
		expect((await charge(bill.chargeId))?.state).toBe("applied");
		expect((await database.prepare("SELECT id FROM expenses").all()).results).toHaveLength(1);

		// Nothing can be proposed to someone who could never answer.
		await database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), BETO.userId)
			.run();
		expect((await proposeCharge(ANA, departure.id, juneBill("closed"))).unwrap().kind).toBe(
			"invalid",
		);
	});

	it("limits who states a day, and what someone who left can propose", async () => {
		const day = { departureOn: "2026-06-12", participantId: SOL.participantId, version: null };
		expect((await setDepartureDay(BETO, day)).unwrap().kind).toBe("not_found");
		const [first, second] = await Promise.all([
			setDepartureDay(SOL, day),
			setDepartureDay(ANA, { ...day, departureOn: "2026-06-20" }),
		]);
		expect([first.unwrap().kind, second.unwrap().kind].sort()).toEqual(["changed", "done"]);
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		await leave();
		const actor = await former();
		const adjustment = (debtorId: string): ChargeInput => ({
			amountMinor: 5_000,
			creditorId: actor.participantId,
			debtorId,
			kind: "adjustment",
			label: "Garantía",
			requestKey: `to-${debtorId}`,
		});
		// They can only reach people they already shared something with.
		expect(
			(await proposeCharge(actor, departure.id, adjustment("participant_zoe"))).unwrap().kind,
		).toBe("invalid");
		const proposed = (
			await proposeCharge(actor, departure.id, adjustment(ANA.participantId))
		).unwrap() as { chargeId: string };
		expect((await answerCharge(ANA, proposed.chargeId, "agree")).unwrap().kind).toBe("done");
		const accounts = await accountsOf(SOL);
		expect(accounts.lines).toMatchObject([
			{ creditorId: ANA.participantId, remainingMinor: 10_000 },
			{ chargeId: proposed.chargeId, debtorId: ANA.participantId, remainingMinor: 5_000 },
		]);
		// Cancelling is for someone who stays.
		expect(
			(
				await cancelDeparture(ANA, { departureId: departure.id, version: departure.version })
			).unwrap().kind,
		).toBe("changed");
	});

	it("keeps a final statement only if nothing changed since it was reviewed", async () => {
		await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		const { id } = await depart();
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const stale = await reviewed(SOL, departure);
		await buy(ANA, [ANA, SOL], 4_000, "Gas");
		expect((await issueFinalStatement(SOL, departure, stale.reviewToken)).unwrap().kind).toBe(
			"changed",
		);
		const current = await reviewed(SOL, departure);
		// A member who is neither the person nor an admin cannot issue it.
		expect((await issueFinalStatement(BETO, departure, current.reviewToken)).unwrap().kind).toBe(
			"changed",
		);
		const twice = await Promise.all([
			issueFinalStatement(SOL, departure, current.reviewToken),
			issueFinalStatement(ANA, departure, current.reviewToken),
		]);
		expect(twice.map((result) => result.unwrap().kind)).toEqual(["issued", "issued"]);
		expect((await getDepartureDetails(ANA, departure)).unwrap()?.review).toEqual(current);
		expect((await issueFinalStatement(BETO, departure, current.reviewToken)).unwrap().kind).toBe(
			"changed",
		);
		const statements = await database.prepare("SELECT number FROM departure_statements").all();
		expect(statements.results).toEqual([{ number: 1 }]);
		for (const sql of [
			"UPDATE departure_statements SET snapshot = '{}'",
			"DELETE FROM departure_statements",
			`DELETE FROM departures WHERE id = '${id}'`,
		])
			await expect(database.prepare(sql).run()).rejects.toThrow();
	});

	/**
	 * Sol owes Ana 10.000, Ana owes Beto 10.000, so Sol pays Beto 10.000 directly. Everyone agreed;
	 * Sol may not have confirmed the transfer yet.
	 */
	async function directPayment({ confirmed }: { confirmed: boolean }) {
		await buy(ANA, [SOL], 10_000, "Arriendo");
		await buy(BETO, [ANA], 10_000, "Regalo de Ana");
		const plan = (await getSettlementSimulation(SOL)).unwrap()!;
		const token = plan.plan!.transfers[0].paths[0].token!;
		const proposed = (
			await proposeAgreement(SOL, { kind: "redirect", token, idempotencyKey: crypto.randomUUID() })
		).unwrap();
		if (proposed.kind !== "saved") throw new Error("Expected a proposal");
		const { id } = proposed;
		for (const actor of [ANA, BETO])
			expect((await decideAgreement(actor, id, "agree")).unwrap().kind).toBe("saved");
		const review = (await getRedirectReview(SOL, id))!;
		if (confirmed)
			expect(
				(
					await resolveRedirect(SOL, id, {
						token: review.token,
						paidOn: "2026-06-10",
						resolution: "applied",
					})
				).unwrap().kind,
			).toBe("saved");
		return { id, review };
	}
	const accountsOf = async (actor: MemberActor) => (await getAccounts(actor)).unwrap()!;

	it("shows an agreement apart from payments, and undoes it only if the same people agree", async () => {
		const { id } = await directPayment({ confirmed: true });
		await leave();
		const actor = await former();
		await call(dateFormer, { departureOn: "2026-06-12", version: null });
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;

		const { agreements, lines, transfers } = await accountsOf(SOL);
		expect(lines).toEqual([]);
		expect(agreements).toMatchObject([
			{
				canUndo: true,
				lines: [{ amountMinor: 10_000, creditorId: ANA.participantId, expenseName: "Arriendo" }],
				otherDebts: 1,
				payment: { amountMinor: 10_000, recipientId: BETO.participantId },
				status: "applied",
			},
		]);
		// The same money appears once: as the payment of the agreement, not of an expense.
		expect(transfers).toMatchObject([{ settledMinor: 10_000, unappliedMinor: 0, uses: [] }]);
		const kept = await reviewed(actor, departure);
		expect(kept.snapshot).toMatchObject({
			agreements: [{ id, status: "applied" }],
			dueMinor: 0,
			month: { owed: { appliedMinor: 0 } },
			owedMinor: 0,
		});
		expect(JSON.stringify([agreements, kept])).not.toMatch(/Regalo|termsToken|user_ana/);
		expect(JSON.stringify(kept.snapshot)).not.toMatch(/recordedByUserId|proofIds/);

		const idempotencyKey = crypto.randomUUID();
		const undo = (agreementId: string) => call(requestUndo, { idempotencyKey }, { agreementId });
		expect((await undo(id)).status).toBe(200);
		const request = (await accountsOf(SOL)).agreements[0].undo!;
		expect(request.agreed.filter(({ agreedAt }) => agreedAt)).toMatchObject([
			{ id: SOL.participantId },
		]);
		// A lost response repeats the same request. The original agreement stays out of reach.
		expect(await (await undo(id)).json()).toMatchObject({ id: request.id });
		for (const decision of ["agree", "close"])
			expect((await call(answerUndo, { decision }, { agreementId: id })).status).toBe(404);
		expect(
			(
				await call(
					requestUndo,
					{},
					{ agreementId: id },
					{ authorization: `Bearer ${"a".repeat(43)}` },
				)
			).status,
		).toBe(401);

		await decideAgreement(ANA, request.id, "agree");
		expect((await accountsOf(SOL)).lines).toEqual([]);
		await decideAgreement(BETO, request.id, "agree");
		const undone = await accountsOf(SOL);
		expect(undone.lines).toMatchObject([
			{ creditorId: ANA.participantId, paidMinor: 0, remainingMinor: 10_000, settledMinor: 0 },
		]);
		expect(undone.agreements).toMatchObject([{ canUndo: false, status: "reversed" }]);
		// The money stays with Beto and pays nothing, which is different from owing it again.
		expect(undone.transfers).toMatchObject([
			{ creditorId: BETO.participantId, settledMinor: 0, settlementId: id, unappliedMinor: 10_000 },
		]);
	});

	it("leaves an agreed payment without effect when someone leaves, whoever already paid", async () => {
		const { id, review } = await directPayment({ confirmed: false });
		await leave();
		const sol = await former();
		const payment = { resolution: "applied", paidOn: "2026-06-10", token: review.token };
		expect((await call(accountForPayment, payment, { agreementId: id })).status).toBe(409);
		const { agreements, lines, transfers } = await accountsOf(SOL);
		expect(agreements).toMatchObject([{ canUndo: false, status: "stale", undo: null }]);
		expect(lines).toMatchObject([{ remainingMinor: 10_000, settledMinor: 0 }]);
		expect(transfers).toEqual([]);
		expect((await decideAgreement(ANA, id, "close")).unwrap().kind).toBe("changed");
		const input = {
			amountMinor: 10_000,
			paidOn: "2026-07-01",
			paidToParticipantId: ANA.participantId,
		};
		const blocked = await call(previewFormer, input);
		expect(blocked.status).toBe(409);
		expect(await blocked.json()).toMatchObject({ code: "REDIRECT_REVIEW_REQUIRED" });
		const pending = await getRedirectReview(sol, id);
		expect(pending?.blocker).toBe("member_inactive");
		for (const replayed of [false, true]) {
			const result = await call(
				accountForPayment,
				{ resolution: "unapplied", paidOn: payment.paidOn, token: pending!.token },
				{ agreementId: id },
			);
			expect(await result.json()).toMatchObject({ id, replayed });
		}
		expect((await accountsOf(SOL)).transfers).toMatchObject([
			{ unappliedMinor: 10_000, settledMinor: 0, creditMinor: 0 },
		]);
		expect(await getRedirectReview(sol, id)).toBeNull();
		// They settle it with an adjustment, so the money counts without paying twice.
		await call(dateFormer, { departureOn: "2026-06-12", version: null });
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		const returned = (
			await proposeCharge(sol, departure.id, {
				amountMinor: 10_000,
				creditorId: SOL.participantId,
				debtorId: BETO.participantId,
				kind: "adjustment",
				label: "Transferencia del acuerdo",
				requestKey: "returned",
			})
		).unwrap() as { chargeId: string };
		expect((await answerCharge(BETO, returned.chargeId, "agree")).unwrap().kind).toBe("done");
		expect((await accountsOf(SOL)).lines).toMatchObject([
			{ debtorId: SOL.participantId, remainingMinor: 10_000 },
			{ debtorId: BETO.participantId, remainingMinor: 10_000 },
		]);
		// An independent payment to Ana is still possible after checking the earlier transfer.
		const distinct = await reviewedTransfer(10_000, "separate");
		for (const replayed of [false, true]) {
			const result = await call(recordFormer, transferForm(distinct));
			expect(await result.json()).toMatchObject({ replayed });
		}
	});

	it("refuses to settle or document an old debt in another currency as pesos", async () => {
		const foreign = await buy(ANA, [ANA, SOL], 20_000, "Hotel");
		await database.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(foreign).run();
		await buy(BETO, [BETO, SOL], 6_000, "Feria");
		await leave();
		await call(dateFormer, { departureOn: "2026-06-12", version: null });
		const departure = (await findCurrentDeparture(TEST_HOUSEHOLD_ID, SOL.participantId)).unwrap()!;
		expect((await accountsOf(SOL)).lines).toMatchObject([
			{ currency: "USD", remainingMinor: 10_000 },
			{ currency: "CLP", remainingMinor: 3_000 },
		]);
		expect((await reviewFinalStatement(await former(), departure)).unwrap()).toEqual({
			kind: "unsupported_currency",
		});
		const pay = (to: MemberActor) =>
			call(previewFormer, {
				amountMinor: 1_000,
				paidOn: "2026-07-01",
				paidToParticipantId: to.participantId,
			});
		expect((await pay(ANA)).status).toBe(422);
		expect((await pay(BETO)).status).toBe(200);

		// Older versions allowed deleting foreign purchases. The removal still belongs to June.
		const at = "2026-06-11T14:00:00Z";
		await expenseActorBatch(database, TEST_HOUSEHOLD_ID, ANA.userId, at, [
			database.prepare("UPDATE expenses SET deleted_at = ? WHERE id = ?").bind(at, foreign),
		]);
		expect((await reviewFinalStatement(await former(), departure)).unwrap()).toEqual({
			kind: "unsupported_currency",
		});
	});

	it("corrects only transfers recorded after leaving, and reuses released money", async () => {
		await buy(ANA, [ANA, SOL], 20_000, "Arriendo");
		const input = {
			amountMinor: 4_000,
			paidOn: "2026-07-01",
			paidToParticipantId: ANA.participantId,
		};
		const preview = (await reviewActorTransfer(SOL, input)).unwrap();
		if (preview.kind !== "review") throw new Error("Expected a review.");
		const old = (
			await recordActorTransfer(
				SOL,
				{ ...input, confirmationToken: preview.review.confirmationToken, idempotencyKey: "old" },
				null,
			)
		).unwrap();
		if (old.kind !== "recorded") throw new Error("Expected a payment.");
		const oldId = old.payment.id;
		const allocation = await database
			.prepare("SELECT id FROM reimbursement_allocations")
			.first<{ id: number }>();
		await releaseAllocation(SOL, {
			allocationId: allocation!.id,
			remainingMinor: 6_000,
			transferId: oldId,
		});
		await leave();

		expect((await call(voidFormer, { activeAllocations: [] }, { transferId: oldId })).status).toBe(
			404,
		);
		const application = (await (
			await call(previewApplication, {}, { transferId: oldId })
		).json()) as { confirmationToken: string };
		expect((await call(applyFormer, application, { transferId: oldId })).status).toBe(200);

		const recorded = await call(recordFormer, transferForm(await reviewedTransfer(6_000, "new")));
		const { id } = (await recorded.json()) as { id: string };
		const uses = (await accountsOf(SOL)).transfers
			.find((transfer) => transfer.id === id)!
			.uses.map(({ allocationId: id, reimbursedMinor, remainingMinor }) => ({
				id,
				reimbursedMinor,
				remainingMinor,
			}));
		const voided = await call(voidFormer, { activeAllocations: uses }, { transferId: id });
		expect(voided.status).toBe(200);
		const accounts = await accountsOf(SOL);
		expect(accounts.lines).toMatchObject([{ remainingMinor: 6_000 }]);
		// The correction stays visible.
		expect(accounts.transfers.find((transfer) => transfer.id === id)!.voidedAt).not.toBeNull();
		const previous = await former();
		await rejoin();
		expect((await previewTransferApplication(previous, { transferId: oldId })).unwrap().kind).toBe(
			"not_found",
		);
	});

	it("migrates a household that already has agreements and someone who left", async () => {
		await bindings.dispose();
		bindings = await createUnmigratedTestBindings();
		database = bindings.database;
		state.database = database;
		const files = await migrationFiles();
		const own = files.indexOf("0034_household_departures.sql");
		await applyMigrations(database, files.slice(0, own));
		await insertTestHousehold(database, TEST_HOUSEHOLD_ID, "Casa de prueba", "");
		await insertMembers();
		const { id } = await directPayment({ confirmed: true });
		await leave();
		const tables = (
			await database
				.prepare(
					`SELECT name FROM sqlite_schema WHERE type = 'table'
					 AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
				)
				.all<{ name: string }>()
		).results;
		const everything = async () =>
			(
				await database.batch(
					tables.map(({ name }) => database.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`)),
				)
			).map(({ results }, index) => [tables[index].name, results]);
		const before = await everything();

		await applyMigrations(database, files.slice(own));
		expect(await everything()).toEqual(before);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
		// Nobody stated a last day, so none is invented. What was agreed can still be undone.
		expect((await database.prepare("SELECT * FROM departures").all()).results).toEqual([]);
		expect(
			(await call(requestUndo, { idempotencyKey: crypto.randomUUID() }, { agreementId: id }))
				.status,
		).toBe(200);
		const request = (await accountsOf(SOL)).agreements[0].undo!;
		for (const actor of [ANA, BETO]) await decideAgreement(actor, request.id, "agree");
		expect((await accountsOf(SOL)).lines).toMatchObject([{ remainingMinor: 10_000 }]);
	});
});
