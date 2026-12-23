import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	configureExpectation,
	ExpectationInput,
	listExpectedExpenses,
} from "@/lib/db/expected-expenses";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import {
	changeHouseholdBill,
	findBillInvoice,
	listBillCandidates,
	listHouseholdBills,
} from "@/lib/db/household-bills";
import {
	archiveHouseholdInformation,
	createHouseholdInformation,
} from "@/lib/db/household-information";
import { answerCharge, proposeCharge } from "@/lib/db/departure-charges";
import { getAccounts, getAccountsForMembers } from "@/lib/db/departure-accounts";
import { cancelDeparture, setDepartureDay } from "@/lib/db/departures";
import { endHouseholdMembership } from "@/lib/db/households";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { changeSplitPreset } from "@/lib/db/split-presets";
import { prepareBillExpense, proposeBillCharge } from "@/lib/services/bill-expenses";
import { replaceBillInvoice } from "@/lib/services/bill-invoices";
import { publishDraftForActor, saveDraftForActor } from "@/lib/services/expense-drafts";
import type { ChargeInput } from "@/lib/types/departure";
import type { AcknowledgedDuplicate } from "@/lib/types/expense-review";
import { prorateBill, withCreditor } from "@/lib/util/departure";
import { type BillRule, type BillTarget, santiagoDate } from "@/lib/types/household-bills";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import {
	applyMigrations,
	createTestBindings,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const admin = { householdId: home, userId: "ana", participantId: "participant_alvaro" };
const member = { householdId: home, userId: "bea", participantId: "participant_camila" };
const rule: BillRule = {
	id: "water",
	label: "Agua",
	expenseName: "Agua",
	enabled: true,
	startMonth: "2024-02",
	intervalMonths: 1,
	dueDay: 31,
	expectedAmountMinor: 8000,
	responsibleId: member.participantId,
	participantIds: [admin.participantId, member.participantId],
	updatedAt: null,
};
const month = rule.startMonth;
const expense = {
	name: "Agua",
	amountMinor: 9600,
	currency: "CLP" as const,
	expenseDate: "2024-03-06",
	kindId: "kind-other",
	paidByParticipantId: admin.participantId,
	participantIds: rule.participantIds,
	sendEmailNotifications: false,
};
function target({ month, ruleId, revision }: BillTarget) {
	return { month, ruleId, revision };
}

it("upgrades populated expectations, keeps the previous reader and never materializes on read", async () => {
	const bindings = await createUnmigratedTestBindings();
	const db = bindings.database;
	try {
		const files = await migrationFiles();
		const index = files.findIndex((f) => f.endsWith("_household_bills.sql"));
		expect(index).toBeGreaterThan(0);
		await applyMigrations(db, files.slice(0, index));
		await insertTestHousehold(db, home, "Casa", "");
		await insertTestUser(db, {
			id: admin.userId,
			participantId: admin.participantId,
			role: "admin",
		});
		await db
			.prepare(
				`INSERT INTO expense_expectations (id,rule_key,household_id,label,start_month,interval_months,due_day,expense_name,enabled,updated_by_user_id,updated_at)
 VALUES ('legacy','water',?,'Agua','2024-02',2,31,'Agua',1,'ana','2024-01-01')`,
			)
			.bind(home)
			.run();
		const read = async () =>
			(await listExpectedExpenses(home, { month, page: 1, pageSize: 25 }, db)).unwrap();
		const before = await read();
		await applyMigrations(db, files.slice(index));
		expect(await read()).toEqual(before);
		expect((await listHouseholdBills(home, month, db)).unwrap().bills).toMatchObject([
			{ dueDate: "2024-02-29", actualAmountMinor: null, expense: null, paidOn: null },
		]);
		expect((await listHouseholdBills(home, "2024-03", db)).unwrap().bills).toEqual([]);
		expect(await db.prepare("SELECT count(*) FROM household_bills").first("count(*)")).toBe(0);
	} finally {
		await bindings.dispose();
	}
});

describe("household bills", () => {
	let bindings: TestBindings;
	let db: D1Database;
	let providerId: string;
	const inbox = async () => (await listHouseholdBills(home, month, db)).unwrap();
	const bill = async () => (await inbox()).bills[0];
	const configure = async (input: BillRule, userId = admin.userId) =>
		(await configureExpectation(home, input, userId, db)).unwrap();
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		await insertTestUser(db, {
			id: admin.userId,
			participantId: admin.participantId,
			role: "admin",
		});
		await insertTestUser(db, { id: member.userId, participantId: member.participantId });
		providerId = (
			await createHouseholdInformation(
				home,
				{
					title: "Agua",
					notes: undefined,
					iconKey: "water",
					fields: [],
					providerName: "Aguas",
					customerReference: "0004",
					paymentUrl: "https://example.com/agua",
				},
				admin.userId,
				db,
			)
		).unwrap()!.id;
		expect(await configure({ ...rule, providerId })).toBe(rule.id);
	});
	afterEach(async () => bindings.dispose());

	it("separates actual invoices, external payments, explicit late matches and live reimbursements", async () => {
		const first = await bill();
		expect(first).toMatchObject({
			expectedAmountMinor: 8000,
			actualAmountMinor: null,
			paidOn: null,
			expense: null,
			dueDate: "2024-02-29",
		});
		const receive = {
			...target(first),
			action: "invoice" as const,
			actualAmountMinor: 9600,
			dueDate: "2024-03-08",
		};
		const attempts = await Promise.all(
			[member, admin].map((actor) => changeHouseholdBill(actor, receive, db)),
		);
		expect(attempts.map((r) => r.unwrap()).sort()).toEqual([false, true]);
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...target(await bill()), action: "payment", paidOn: "2024-03-05" },
					db,
				)
			).unwrap(),
		).toBe(true);
		expect(await bill()).toMatchObject({
			expectedAmountMinor: 8000,
			actualAmountMinor: 9600,
			paidOn: "2024-03-05",
			expense: null,
			dueDate: "2024-03-08",
		});
		expect(await db.prepare("SELECT count(*) FROM expenses").first("count(*)")).toBe(0);
		const created = (await createExpense(home, expense, admin.userId, db)).unwrap();
		(await createExpense(home, expense, admin.userId, db)).unwrap();
		const choices = (await listBillCandidates(home, first, "2024-03", 1, db)).unwrap();
		expect(choices?.expenses).toMatchObject([{ suggested: true }, { suggested: true }]);
		expect((await bill()).expense).toBeNull();
		expect(await configure({ ...rule, id: "second", label: "Otra" })).toBe("second");
		const links = await Promise.all(
			(await inbox()).bills.map((b) =>
				changeHouseholdBill(
					member,
					{ ...target(b), action: "link", expenseId: created.id, version: created.version! },
					db,
				),
			),
		);
		expect(links.map((r) => r.unwrap()).sort()).toEqual([false, true]);
		const linked = async () => (await inbox()).bills.find((b) => b.expense || b.deletedExpenseId)!;
		expect((await linked()).expense).toMatchObject({
			changed: false,
			remainingMinor: 4800,
			reimbursedMinor: 0,
		});
		const share = created.shares.find((s) => s.participant.id === member.participantId)!;
		(
			await updateShareStatus(
				home,
				share.id,
				"paid",
				{ id: member.userId, participantId: member.participantId },
				db,
			)
		).unwrap();
		expect((await linked()).expense).toMatchObject({ remainingMinor: 0, reimbursedMinor: 4800 });
		const edited = (
			await updateExpense(
				home,
				created.id,
				{ ...expense, name: "Agua corregida", resetPaidReimbursements: false },
				{ householdRole: "admin", source: "session", userId: admin.userId },
				db,
			)
		).unwrap();
		expect((await linked()).expense).toMatchObject({ changed: true, name: "Agua corregida" });
		if (edited.kind !== "updated") throw new Error(edited.kind);
		// Deleting a reimbursed expense requires an explicit decision about that money.
		expect(
			(
				await softDeleteExpense(
					home,
					created.id,
					admin.userId,
					db,
					undefined,
					edited.expense.version,
					"credit",
				)
			).unwrap().kind,
		).toBe("deleted");
		expect(await linked()).toMatchObject({ expense: null, deletedExpenseId: created.id });
		expect(
			(
				await changeHouseholdBill(member, { ...target(await linked()), action: "unlink" }, db)
			).unwrap(),
		).toBe(true);
		expect(await linked()).toBeUndefined();
		expect((await inbox()).bills.find((b) => b.ruleId === first.ruleId)?.paidOn).toBe("2024-03-05");
	});

	it("retains the period snapshot and rejects stale, archived and foreign references", async () => {
		await insertTestHousehold(db, "other", "Otra", "other-");
		await insertTestUser(db, {
			householdId: "other",
			id: "eve",
			participantId: "outside",
			role: "admin",
		});
		const foreign = (
			await createExpense(
				"other",
				{
					...expense,
					paidByParticipantId: "outside",
					participantIds: ["outside"],
					kindId: "other-kind-other",
				},
				"eve",
				db,
			)
		).unwrap();
		expect(
			(
				await changeHouseholdBill(
					member,
					{
						...target(await bill()),
						action: "link",
						expenseId: foreign.id,
						version: foreign.version!,
					},
					db,
				)
			).unwrap(),
		).toBe(false);
		expect(await configure({ ...rule, id: "x", participantIds: ["outside"] })).toBeNull();
		expect(await configure({ ...rule, id: "x", responsibleId: "outside" })).toBeNull();
		expect(await configure({ ...rule, id: "x" }, member.userId)).toBeNull();
		expect(
			(await configureExpectation(home, ExpectationInput.parse(rule), member.userId, db)).unwrap(),
		).toBeNull();
		const old = (await inbox()).rules[0];
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...target(await bill()), action: "payment", paidOn: "2024-02-14" },
					db,
				)
			).unwrap(),
		).toBe(true);
		await archiveHouseholdInformation(home, providerId, admin.userId, db);
		await db
			.prepare("UPDATE participants SET active=0 WHERE id=?")
			.bind(member.participantId)
			.run();
		expect(await configure(old)).toBeNull();
		const next = {
			...old,
			enabled: false,
			providerId: undefined,
			responsibleId: undefined,
			participantIds: [admin.participantId],
			expectedAmountMinor: 30,
		};
		expect(await configure(next)).toBe(rule.id);
		expect(await configure(next)).toBeNull();
		expect(await bill()).toMatchObject({
			providerName: "Aguas",
			customerReference: "0004",
			paymentUrl: "https://example.com/agua",
			expectedAmountMinor: 8000,
			actualAmountMinor: null,
			allocation: { participantIds: rule.participantIds },
			responsibleId: member.participantId,
		});
		expect((await listHouseholdBills(home, "2024-03", db)).unwrap().bills).toHaveLength(0);
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...target(await bill()), action: "payment", paidOn: null },
					db,
				)
			).unwrap(),
		).toBe(false);
	});

	it("allows pausing a legacy rule with its departed payer, never assigning one anew", async () => {
		const legacy = ExpectationInput.parse({
			...rule,
			id: "gas",
			paidByParticipantId: member.participantId,
		});
		const save = async (changes: Partial<typeof legacy>) =>
			(await configureExpectation(home, { ...legacy, ...changes }, admin.userId, db)).unwrap();
		expect(await save({})).toBe("gas");
		await endHouseholdMembership(home, member.userId, db);
		expect(await save({ enabled: false })).toBe("gas");
		expect(await save({ enabled: true })).toBeNull();
		expect(await save({ id: "new", enabled: false })).toBeNull();
		expect(await save({ id: rule.id, enabled: false })).toBeNull();
	});

	describe("with a boleta", () => {
		const preset = (members: number[], name = "Casa") => ({
			defaults: { ruleKey: rule.id },
			members: rule.participantIds.map((participantId, i) => ({
				participantId,
				value: members[i] || null,
			})),
			method: "fixed" as const,
			name,
		});
		const drafting = {
			...admin,
			displayName: "Ana",
			householdRole: "admin" as const,
			source: "session" as const,
			username: "ana",
		};
		const other = { ...drafting, ...member, householdRole: "member" as const };
		const savePreset = async (
			input: ReturnType<typeof preset>,
			current?: { id: string; version: number },
		) =>
			(
				await changeSplitPreset(
					admin,
					current ? { action: "update", ...current, input } : { action: "create", input },
					db,
				)
			).unwrap()!;
		const receive = async (actualAmountMinor: number) =>
			(
				await changeHouseholdBill(
					admin,
					{ ...target(await bill()), action: "invoice", actualAmountMinor, dueDate: null },
					db,
				)
			).unwrap();
		const leaveOn = async (departureOn: string) => {
			const change = (
				await setDepartureDay(
					admin,
					{ departureOn, participantId: member.participantId, version: null },
					db,
				)
			).unwrap();
			if (change.kind !== "done") throw new Error(change.kind);
			return change.departure;
		};
		const shares = (a: number, b: number) =>
			rule.participantIds.map((participantId, i) => ({
				participantId,
				shareAmountMinor: [a, b][i],
			}));
		const count = (table: string) => db.prepare(`SELECT count(*) AS n FROM ${table}`).first("n");

		it("divides with a copy of the saved division and asks for help when it no longer fits", async () => {
			expect((await bill()).proposal).toMatchObject({
				basis: "expected",
				shares: shares(4000, 4000),
			});
			const saved = await savePreset(preset([6000, 0]));
			const before = await bill();
			expect(before).toMatchObject({
				division: { name: "Casa", version: 1 },
				proposal: { basis: "expected", amountMinor: 8000, shares: shares(6000, 2000) },
			});
			// The division changed under an open page, so its first action is refused.
			const second = await savePreset(preset([5000, 0]), saved);
			const stale = { ...target(before), action: "payment" as const, paidOn: "2024-02-10" };
			expect((await changeHouseholdBill(admin, stale, db)).unwrap()).toBe(false);
			expect(await receive(9601)).toBe(true);
			await savePreset(preset([1000, 0], "Nueva"), second);
			expect(await bill()).toMatchObject({
				division: { name: "Casa", version: 2 },
				expectedAmountMinor: 8000,
				proposal: { basis: "actual", amountMinor: 9601, problem: null, shares: shares(5000, 4601) },
			});

			await receive(4000);
			expect((await bill()).proposal).toMatchObject({ problem: { kind: "amount" }, shares: [] });
			await db
				.prepare("UPDATE participants SET active=0 WHERE id=?")
				.bind(member.participantId)
				.run();
			expect((await bill()).proposal).toMatchObject({ problem: { kind: "members" }, shares: [] });
			const result = await prepareBillExpense(drafting, target(await bill()), bindings);
			if (result.kind !== "ready") throw new Error(result.kind);
			const { draft } = (await findExpenseDraft(drafting, result.draftId, db)).unwrap()!;
			expect(draft.content).toMatchObject({
				amountMinor: 4000,
				participantIds: [admin.participantId],
				shareAllocations: [],
				splitMode: "custom",
			});
			expect(await publishDraftForActor(drafting, draft.id, draft.version, bindings)).toMatchObject(
				{
					kind: "invalid",
				},
			);
			expect(await count("expenses")).toBe(0);
		});

		it("can be prepared again after the bill could not be saved", async () => {
			await receive(9600);
			const ref = target(await bill());
			await db
				.prepare(
					"CREATE TRIGGER fail_bill BEFORE UPDATE ON household_bills BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END",
				)
				.run();
			expect(await prepareBillExpense(drafting, ref, bindings)).toEqual({ kind: "failed" });
			await db.prepare("DROP TRIGGER fail_bill").run();
			expect(await prepareBillExpense(drafting, ref, bindings)).toMatchObject({ kind: "ready" });
			expect(await count("expense_drafts")).toBe(1);
		});

		it("links the expense of its one draft when it is published, and not before", async () => {
			await savePreset(preset([5000, 0]));
			// An equal purchase recorded apart stays apart.
			const today = { ...expense, expenseDate: santiagoDate() };
			const lookalike = (await createExpense(home, today, admin.userId, db)).unwrap();
			await receive(9600);
			const ref = target(await bill());
			const attempts = await Promise.all([
				prepareBillExpense(drafting, ref, bindings),
				prepareBillExpense(drafting, ref, bindings),
				prepareBillExpense(other, ref, bindings),
			]);
			expect(attempts.filter(({ kind }) => kind === "conflict").length).toBeGreaterThan(0);
			expect(
				await db.prepare("SELECT count(*) AS n FROM expense_drafts WHERE status='open'").first("n"),
			).toBe(1);
			const started = await bill();
			const actor = started.draft!.createdBy.id === admin.participantId ? drafting : other;
			const { draft } = (await findExpenseDraft(actor, started.draft!.id, db)).unwrap()!;
			expect(started).toMatchObject({ draft: { visibility: "private" }, expense: null });
			expect(draft.content).toMatchObject({
				amountMinor: 9600,
				shareAllocations: shares(5000, 4600),
			});
			// Nobody can link another expense, nor propose it in a departure, meanwhile.
			const link = {
				...target(started),
				action: "link" as const,
				expenseId: lookalike.id,
				version: lookalike.version!,
			};
			expect((await changeHouseholdBill(admin, link, db)).unwrap()).toBe(false);

			const updated = await saveDraftForActor(
				actor,
				draft.id,
				{
					kindId: "kind-other",
					paidByParticipantId: admin.participantId,
					sendEmailNotifications: false,
				},
				draft.version,
				{ database: db },
			);
			if (updated.kind !== "updated") throw new Error(updated.kind);
			const publish = (reviewed: AcknowledgedDuplicate[]) =>
				publishDraftForActor(actor, draft.id, updated.draft.version, bindings, reviewed);
			const warning = await publish([]);
			if (warning.kind !== "possible_duplicate") throw new Error(warning.kind);
			const reviewed = warning.duplicates.map(({ expenseId, reason, version }) => ({
				expenseId,
				reason,
				version,
			}));
			expect(reviewed).toMatchObject([{ expenseId: lookalike.id, version: lookalike.version }]);
			expect((await bill()).expense).toBeNull();
			const outcomes = await Promise.all([publish(reviewed), publish(reviewed)]);
			const published = outcomes[0];
			if (published.kind !== "published") throw new Error(published.kind);
			expect(await count("expenses")).toBe(2);
			const linked = await bill();
			expect(linked).toMatchObject({
				draft: null,
				expense: {
					amountMinor: 9600,
					changed: false,
					id: published.expenseId,
					remainingMinor: 4600,
				},
			});
			expect(linked.revision).not.toBe(started.revision);

			// A reimbursement does not ask to review the link. Correcting the expense does.
			const share = published.expense!.shares.find(
				(s) => s.participant.id === member.participantId,
			)!;
			(
				await updateShareStatus(
					home,
					share.id,
					"paid",
					{ id: member.userId, participantId: member.participantId },
					db,
				)
			).unwrap();
			expect((await bill()).expense).toMatchObject({
				changed: false,
				reimbursedMinor: 4600,
				settledMinor: 0,
			});
		});

		it("refuses to link an old expense in another currency", async () => {
			await receive(9600);
			const dollars = (await createExpense(home, expense, admin.userId, db)).unwrap();
			await db.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(dollars.id).run();
			const [row] = (await listBillCandidates(home, await bill(), "2024-03", 1, db)).unwrap()!
				.expenses;
			expect(row).toMatchObject({ currency: "USD", id: dollars.id });
			const link = { ...target(await bill()), action: "link" as const, expenseId: row.id };
			expect(
				(await changeHouseholdBill(admin, { ...link, version: row.version }, db)).unwrap(),
			).toBe(false);
		});

		it("lets the remaining household dismiss an empty bill after a cancelled departure", async () => {
			const departure = await leaveOn("2024-02-10");
			const proposed = (
				await proposeBillCharge(
					member,
					{
						...target(await bill()),
						departureId: departure.id,
						charge: {
							kind: "expected",
							label: "Agua",
							periodStart: "2024-02-01",
							periodEnd: "2024-02-29",
							requestKey: "water",
						},
					},
					db,
				)
			).unwrap();
			if (proposed.kind !== "done") throw new Error(proposed.kind);
			expect(
				(
					await cancelDeparture(
						admin,
						{ departureId: departure.id, version: departure.version },
						db,
					)
				).unwrap().kind,
			).toBe("done");
			await endHouseholdMembership(home, member.userId, db);
			expect((await bill()).charge).toMatchObject({ state: "outdated", totalMinor: null });
			expect((await answerCharge(admin, proposed.chargeId, "decline", db)).unwrap().kind).toBe(
				"done",
			);
			expect((await bill()).charge).toBeNull();
			expect(await receive(9600)).toBe(true);
		});

		it("becomes the expense everyone agreed on when someone left during the bill", async () => {
			const departure = await leaveOn("2024-02-10");
			const period = { periodEnd: "2024-02-29", periodStart: "2024-02-01" };
			const propose = async (charge: ChargeInput, ref?: BillTarget) =>
				(
					await proposeBillCharge(
						admin,
						{ ...(ref ?? target(await bill())), charge, departureId: departure.id },
						db,
					)
				).unwrap();
			expect((await bill()).departures).toEqual([
				{ departureOn: "2024-02-10", id: departure.id, participantId: member.participantId },
			]);
			// Two people at once. The one who loses leaves no proposal without its bill.
			const untouched = target(await bill());
			const attempts = await Promise.all(
				["0", "1"].map((requestKey) =>
					propose({ ...period, kind: "expected", label: "Agua", requestKey }, untouched),
				),
			);
			expect(attempts.filter(({ kind }) => kind === "changed")).toHaveLength(1);
			const waiting = attempts.find((attempt) => attempt.kind === "done")!;
			const expected = await bill();
			expect(expected.charge).toMatchObject({ id: waiting.chargeId, state: "expected" });
			await receive(9600);
			expect((await bill()).proposal).toMatchObject({ problem: { kind: "departure" }, shares: [] });

			const terms = (totalMinor: number, requestKey: string, replacesId?: string): ChargeInput => ({
				...period,
				creditorId: admin.participantId,
				expenseOn: "2024-03-05",
				kind: "bill",
				label: "Agua",
				othersIds: [admin.participantId],
				parts: withCreditor(
					prorateBill({
						...period,
						departingId: member.participantId,
						departureOn: "2024-02-10",
						othersIds: [admin.participantId],
						totalMinor,
					})!.parts,
					admin.participantId,
				),
				replacesId,
				requestKey,
				totalMinor,
			});
			// Not the amount of the boleta, a page from before it arrived, and a second proposal.
			expect(await propose(terms(9000, "2", waiting.chargeId))).toEqual({ kind: "changed" });
			expect(await propose(terms(9600, "3", waiting.chargeId), target(expected))).toEqual({
				kind: "changed",
			});
			expect(await propose(terms(9600, "4"))).toEqual({ kind: "changed" });
			expect(await count("departure_charges")).toBe(1);
			const proposed = await propose(terms(9600, "5", waiting.chargeId));
			if (proposed.kind !== "done") throw new Error(proposed.kind);
			expect(await bill()).toMatchObject({
				charge: { id: proposed.chargeId, pendingCount: 1, state: "proposed", totalMinor: 9600 },
				expense: null,
			});
			expect(await prepareBillExpense(drafting, target(await bill()), bindings)).toEqual({
				kind: "conflict",
			});
			const unlink = { ...target(await bill()), action: "unlink" as const };
			expect((await changeHouseholdBill(admin, unlink, db)).unwrap()).toBe(false);

			// An open signature page cannot accept stale terms, even after the signer left.
			expect(await receive(9000)).toBe(true);
			const account = (await getAccountsForMembers(admin, member.participantId, db)).unwrap();
			expect(account?.charges.find((c) => c.id === proposed.chargeId)?.state).toBe("outdated");
			expect((await answerCharge(member, proposed.chargeId, "agree", db)).unwrap().kind).toBe(
				"changed",
			);
			await endHouseholdMembership(home, member.userId, db);
			const former = { ...member, former: true as const };
			const limited = (await getAccounts(former, db)).unwrap();
			expect(limited?.charges.find((c) => c.id === proposed.chargeId)?.state).toBe("outdated");
			expect((await answerCharge(former, proposed.chargeId, "agree", db)).unwrap().kind).toBe(
				"changed",
			);
			expect(await count("expenses")).toBe(0);

			// Correcting it from the departure keeps the bill on the proposal in force.
			const corrected = (
				await proposeCharge(admin, departure.id, terms(9000, "6", proposed.chargeId), db)
			).unwrap();
			if (corrected.kind !== "done") throw new Error(corrected.kind);
			expect((await bill()).charge?.id).toBe(corrected.chargeId);
			expect(await count("expenses")).toBe(0);

			expect((await answerCharge(former, corrected.chargeId, "agree", db)).unwrap().kind).toBe(
				"done",
			);
			const agreed = await db
				.prepare("SELECT expense_id AS id FROM departure_charges WHERE id=?")
				.bind(corrected.chargeId)
				.first<{ id: string }>();
			expect(await bill()).toMatchObject({
				charge: null,
				expense: { amountMinor: 9000, changed: false, id: agreed!.id, remainingMinor: 1552 },
			});
			expect(await count("expenses")).toBe(1);
		});
	});

	it("keeps the invoice readable if the bill write completes after a timeout", async () => {
		await changeHouseholdBill(
			member,
			{ ...target(await bill()), action: "invoice", actualAmountMinor: 9600, dueDate: null },
			db,
		);
		let commit!: () => Promise<unknown>;
		const database = new Proxy(db, {
			get(target, key) {
				if (key === "prepare")
					return (sql: string) => {
						const statement = target.prepare(sql);
						if (!sql.includes("INSERT INTO household_bills")) return statement;
						return {
							bind: (...values: unknown[]) => {
								const bound = statement.bind(...values);
								commit = () => bound.run();
								return {
									run: async () => {
										throw new Error("Timeout before the write completed");
									},
								};
							},
						};
					};
				const value = Reflect.get(target, key) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const upload = {
			input: { contentType: "image/png", filename: "agua.png", sizeBytes: PNG_BYTES.length },
			stream: new Blob([new Uint8Array(PNG_BYTES)]).stream(),
		};
		expect(
			await replaceBillInvoice(member, target(await bill()), upload, { ...bindings, database }),
		).toBe("failed");
		await commit();
		const stored = (await findBillInvoice(home, target(await bill()), db)).unwrap()!;
		const object = await bindings.receipts.get(stored.objectKey);
		expect(object).not.toBeNull();
		expect(new Uint8Array(await object!.arrayBuffer())).toEqual(PNG_BYTES);
	});

	it("validates invoice bytes and releases discarded R2 objects without exposing keys", async () => {
		(
			await changeHouseholdBill(
				member,
				{ ...target(await bill()), action: "invoice", actualAmountMinor: 0, dueDate: null },
				db,
			)
		).unwrap();
		const ref = target(await bill());
		const upload = (bytes: Uint8Array) =>
			replaceBillInvoice(
				member,
				ref,
				{
					input: {
						contentType: "image/png",
						sizeBytes: PNG_BYTES.length,
						filename: "/tmp/agua.png",
					},
					stream: new Blob([new Uint8Array(bytes)]).stream(),
				},
				bindings,
			);
		expect(await upload(new Uint8Array(PNG_BYTES.length))).toBe("invalid");
		expect(await upload(PNG_BYTES.slice(1))).toBe("invalid");
		expect((await Promise.all([upload(PNG_BYTES), upload(PNG_BYTES)])).sort()).toEqual([
			"conflict",
			"saved",
		]);
		expect((await bindings.receipts.list()).objects).toHaveLength(1);
		expect((await findBillInvoice("other", ref, db)).unwrap()).toBeNull();
		expect((await findBillInvoice(home, ref, db)).unwrap()).toBeNull();
		expect((await findBillInvoice(home, target(await bill()), db)).unwrap()?.filename).toBe(
			"agua.png",
		);
		expect((await bill()).invoice).toEqual({
			filename: "agua.png",
			contentType: "image/png",
			sizeBytes: PNG_BYTES.length,
		});
		expect(await replaceBillInvoice(member, target(await bill()), null, bindings)).toBe("saved");
		expect((await bindings.receipts.list()).objects).toHaveLength(0);
	});
});
