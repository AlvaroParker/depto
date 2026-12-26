import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordBillObservation } from "@/lib/db/bill-observations";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { updateShareStatus } from "@/lib/db/expense-shares";
import { createExpense, findExpenseById, softDeleteExpense } from "@/lib/db/expenses";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { changeMonthlyBudget, getMonthlyBudget } from "@/lib/db/monthly-budgets";
import { getMonthlyStatement } from "@/lib/db/monthly-statement";
import { createGrantAndAuthorizationCode, createOAuthClient } from "@/lib/db/oauth";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { changeSplitPreset } from "@/lib/db/split-presets";
import { type BillRule, ExpectationInput } from "@/lib/types/household-bills";
import { BudgetChange, type BudgetQuery } from "@/lib/types/monthly-budgets";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import {
	applyMigrations,
	createTestBindings,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const admin = { householdId: home, userId: "ana", participantId: "participant_alvaro" };
const member = { householdId: home, userId: "bea", participantId: "participant_camila" };
const month = "2024-02";
const kindId = "kind-water";
const limit: BudgetChange = { scope: "personal", month, kindId, amountMinor: 3000, revision: null };
const rule: BillRule = {
	id: "agua",
	label: "Agua",
	kindId,
	expenseName: "AGUA",
	startMonth: month,
	intervalMonths: 1,
	enabled: true,
	dueDay: 31,
	expectedAmountMinor: 8001,
	participantIds: [member.participantId, admin.participantId],
	updatedAt: null,
};
const expense = {
	name: "Agua",
	amountMinor: 9501,
	kindId,
	expenseDate: "2024-02-29",
	currency: "CLP" as const,
	paidByParticipantId: admin.participantId,
	participantIds: rule.participantIds,
	sendEmailNotifications: false,
};
const beforeMidnight = new Date("2024-03-01T02:59:59Z");

it("upgrades a populated bills database and keeps the previous reader working", async () => {
	const bindings = await createUnmigratedTestBindings();
	const db = bindings.database;
	try {
		const files = await migrationFiles();
		const index = files.indexOf("0038_monthly_budgets.sql");
		expect(index).toBeGreaterThan(0);
		await applyMigrations(db, files.slice(0, index));
		await insertTestHousehold(db, home, "Casa", "");
		await insertTestUser(db, {
			id: admin.userId,
			participantId: admin.participantId,
			role: "admin",
		});
		(
			await configureExpectation(
				home,
				{ ...rule, participantIds: [admin.participantId] },
				admin.userId,
				db,
			)
		).unwrap();
		const read = async () => (await listHouseholdBills(home, month, db)).unwrap();
		const bill = (await read()).bills[0];
		expect(
			(
				await changeHouseholdBill(
					admin,
					{ ...bill, action: "invoice", actualAmountMinor: 0, dueDate: null },
					db,
				)
			).unwrap(),
		).toBe(true);
		const previous = await read();
		await applyMigrations(db, files.slice(index));
		expect((await changeMonthlyBudget(admin, limit, db)).unwrap()).toBe(true);
		expect(await read()).toEqual(previous);
		expect(
			(await getMonthlyBudget(admin, limit, db, beforeMidnight)).unwrap()?.commitments[0],
		).toMatchObject({
			invoiceMinor: 0,
			estimatedShareMinor: 0,
			projection: "included",
			additionalMinor: 0,
		});
	} finally {
		await bindings.dispose();
	}
});

describe("monthly budgets", () => {
	let bindings: TestBindings;
	let db: D1Database;
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		await insertTestUser(db, {
			id: admin.userId,
			participantId: admin.participantId,
			role: "admin",
		});
		await insertTestUser(db, { id: member.userId, participantId: member.participantId });
	});
	afterEach(async () => bindings.dispose());
	const write = async (actor: typeof admin, change: Partial<BudgetChange> = {}) =>
		(await changeMonthlyBudget(actor, { ...limit, ...change }, db)).unwrap();
	const read = async (
		actor = member,
		scope: BudgetQuery["scope"] = "personal",
		period = month,
		now = beforeMidnight,
	) => (await getMonthlyBudget(actor, { month: period, scope }, db, now)).unwrap();
	const category = async (actor = member, scope: BudgetQuery["scope"] = "personal") =>
		(await read(actor, scope))!.categories.find((c) => c.kindId === kindId)!;

	it("binds limits to active owners, households and live admin rights even with stale revisions", async () => {
		await insertTestHousehold(db, "other", "Otra", "other-");
		const second = { ...member, householdId: "other", participantId: "other-bea" };
		await prepareTestMembership(db, second).run();
		expect(await write(second)).toBe(false);
		expect(await write(second, { kindId: "other-" + kindId, amountMinor: 1200 })).toBe(true);
		expect(await write(member)).toBe(true);
		expect((await category(admin)).limitMinor).toBeNull();
		expect((await read(second))!.categories.find((c) => c.limitMinor !== null)?.limitMinor).toBe(
			1200,
		);
		expect(await read({ ...admin, participantId: member.participantId })).toBeNull();
		const { revision } = await category();
		expect(await write(admin, { revision })).toBe(false);
		expect(await write(member, { scope: "household" })).toBe(false);
		const simultaneous = await Promise.all(
			[1, 2].map(() => write(admin, { scope: "household", amountMinor: 0 })),
		);
		expect(simultaneous.sort()).toEqual([false, true]);
		expect((await category(member, "household")).limitMinor).toBe(0);
		expect(
			(
				await Promise.all([1, 2].map((amountMinor) => write(member, { revision, amountMinor })))
			).sort(),
		).toEqual([false, true]);
		expect(await write(member, { revision, amountMinor: null })).toBe(false);
		const latest = (await category()).revision;
		expect(await write(member, { revision: latest, amountMinor: null })).toBe(true);
		expect(await write(member, { revision: latest })).toBe(false);
		await insertTestUser(db, { id: "cata", participantId: "participant_trinidad", role: "admin" });
		await db
			.prepare("UPDATE participants SET role='member' WHERE id=?")
			.bind(admin.participantId)
			.run();
		expect(
			await write(admin, {
				scope: "household",
				revision: (await category(member, "household")).revision,
			}),
		).toBe(false);
		await db
			.prepare("UPDATE participants SET active=0 WHERE id=?")
			.bind(member.participantId)
			.run();
		expect(await write(member)).toBe(false);
		expect(await read()).toBeNull();
		expect(await read(second)).not.toBeNull();
	});

	it("reconciles actual consumption, possible matches, late links, deletion and reimbursement independently", async () => {
		(await configureExpectation(home, rule, admin.userId, db)).unwrap();
		await write(member);
		const bill = async () => (await listHouseholdBills(home, month, db)).unwrap().bills[0];
		expect(await category(admin)).toMatchObject({
			actualMinor: 0,
			expectedMinor: 4001,
			projectedMinor: 4001,
		});
		expect(await category()).toMatchObject({
			actualMinor: 0,
			expectedMinor: 4000,
			projectedMinor: 4000,
		});
		const created = (await createExpense(home, expense, admin.userId, db)).unwrap();
		expect(await category()).toMatchObject({
			actualMinor: 4750,
			remainingMinor: -1750,
			projectedMinor: 4750,
			incomplete: true,
		});
		expect((await read())!.commitments[0]).toMatchObject({
			projection: "review",
			possibleMatches: 1,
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
		expect((await category()).actualMinor).toBe(4750);
		expect((await category(admin, "household")).actualMinor).toBe(9501);
		const updated = (await findExpenseById(home, created.id, db)).unwrap()!;
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...(await bill()), action: "link", expenseId: created.id, version: updated.version! },
					db,
				)
			).unwrap(),
		).toBe(true);
		expect(await category()).toMatchObject({ projectedMinor: 4750, incomplete: false });
		expect(
			(
				await softDeleteExpense(
					home,
					created.id,
					admin.userId,
					db,
					undefined,
					updated.version,
					"credit",
				)
			).unwrap().kind,
		).toBe("deleted");
		expect(await category()).toMatchObject({ actualMinor: 0, projectedMinor: 4000 });
		expect((await read())!.commitments[0].deleted).toBe(true);
		(await changeHouseholdBill(member, { ...(await bill()), action: "unlink" }, db)).unwrap();
		const late = (
			await createExpense(home, { ...expense, expenseDate: "2024-03-01" }, admin.userId, db)
		).unwrap();
		(
			await changeHouseholdBill(
				member,
				{ ...(await bill()), action: "link", expenseId: late.id, version: late.version! },
				db,
			)
		).unwrap();
		expect(await category()).toMatchObject({ actualMinor: 0, projectedMinor: 0 });
		// The late February expense is not a candidate for March's new bill.
		expect((await read(member, "personal", "2024-03"))!.totals).toMatchObject({
			actualMinor: 4750,
			projectedMinor: 8750,
			incomplete: false,
		});
	});

	it("matches the statement, counts a notice only once saved and never adds another currency", async () => {
		(await configureExpectation(home, rule, admin.userId, db)).unwrap();
		const bill = async () => (await listHouseholdBills(home, month, db)).unwrap().bills[0];
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...(await bill()), action: "payment", paidOn: "2024-02-10" },
					db,
				)
			).unwrap(),
		).toBe(true);
		const shopping = { ...expense, name: "Feria", kindId: "kind-groceries", amountMinor: 5001 };
		(await createExpense(home, shopping, admin.userId, db)).unwrap();
		const payment = {
			paidToParticipantId: admin.participantId,
			amountMinor: 500,
			idempotencyKey: "partial",
		};
		await recordReimbursement(payment, member, "hash", null, db);
		for (const [actor, actualMinor] of [
			[admin, 2501],
			[member, 2500],
		] as const) {
			const statement = (await getMonthlyStatement(actor, month, db)).unwrap()!;
			expect(statement.consumptionMinor).toBe(actualMinor);
			expect((await read(actor))!.totals.actualMinor).toBe(actualMinor);
		}

		const scopes = ["bills:observe" as const];
		const redirectUri = "https://example.com/callback";
		const client = (
			await createOAuthClient(
				{
					name: "Avisos",
					clientSecretHash: null,
					grantTypes: ["authorization_code"],
					redirectUris: [redirectUri],
					responseTypes: ["code"],
					tokenEndpointAuthMethod: "none",
					scopes,
				},
				db,
			)
		).unwrap();
		const grant = (
			await createGrantAndAuthorizationCode(
				{
					clientId: client.id,
					userId: member.userId,
					householdId: home,
					resource: "https://example.com",
					redirectUri,
					codeHash: "code",
					codeChallenge: "x".repeat(43),
					scopes,
				},
				db,
			)
		).unwrap()!;
		const notice = (
			await recordBillObservation(
				{
					...member,
					source: "oauth",
					clientId: client.id,
					grantId: grant.grantId,
					householdName: "Casa",
					householdRole: "member",
					username: "bea",
					displayName: "Bea",
					scopes: new Set(scopes),
					consentedScopes: new Set(scopes),
				},
				{ idempotencyKey: "boleta", version: 1, providerName: "Agua", amountMinor: 12000, month },
				db,
			)
		).unwrap()!;
		expect((await read())!.totals).toMatchObject({ additionalMinor: 4000, projectedMinor: 6500 });
		const { observationId } = notice;
		expect(
			(
				await changeHouseholdBill(
					member,
					{ ...(await bill()), action: "apply", observationId, replaceInvoice: false },
					db,
				)
			).unwrap(),
		).toBe(true);
		expect((await read())!.totals).toMatchObject({
			expectedMinor: 4000,
			additionalMinor: 6000,
			projectedMinor: 8500,
		});

		const foreign = (await createExpense(home, expense, admin.userId, db)).unwrap();
		await db.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(foreign.id).run();
		await db
			.prepare("UPDATE participants SET active=0 WHERE id=?")
			.bind(member.participantId)
			.run();
		const shared = (await read(admin, "household"))!;
		expect(shared).toMatchObject({
			otherCurrencyCount: 1,
			totals: { actualMinor: 5001, projectedMinor: 5001, incomplete: true },
		});
		expect(shared.commitments[0]).toMatchObject({ projection: "review", possibleMatches: 1 });
	});

	it("uses custom consumption without counting advances and refuses an unsafe CLP projection", async () => {
		(
			await createExpense(
				home,
				{
					...expense,
					name: "Compra",
					splitMode: "custom",
					shareAllocations: [
						{ participantId: admin.participantId, shareAmountMinor: 1 },
						{ participantId: member.participantId, shareAmountMinor: 9500 },
					],
				},
				admin.userId,
				db,
			)
		).unwrap();
		(
			await createExpense(
				home,
				{
					...expense,
					name: "Encargo",
					participantIds: [member.participantId],
				},
				admin.userId,
				db,
			)
		).unwrap();
		expect((await read(admin))!.totals.actualMinor).toBe(1);
		expect((await read(member))!.totals.actualMinor).toBe(19001);
		expect((await read(member, "household"))!.totals.actualMinor).toBe(19002);
		(
			await configureExpectation(
				home,
				{ ...rule, expectedAmountMinor: Number.MAX_SAFE_INTEGER },
				admin.userId,
				db,
			)
		).unwrap();
		const report = await getMonthlyBudget(
			member,
			{ month, scope: "household" },
			db,
			beforeMidnight,
		);
		expect(report.err).toBe(true);
	});

	it("uses the bill's saved division for both the expected and invoiced personal share", async () => {
		(await configureExpectation(home, rule, admin.userId, db)).unwrap();
		const division = (fixed: number) => ({
			defaults: { ruleKey: rule.id },
			name: "Agua por pieza",
			method: "fixed" as const,
			members: [
				{ participantId: admin.participantId, value: 6000 + fixed },
				{ participantId: member.participantId, value: null },
			],
		});
		const saved = (
			await changeSplitPreset(admin, { action: "create", input: division(0) }, db)
		).unwrap()!;
		const bill = (await listHouseholdBills(home, month, db)).unwrap().bills[0];
		expect(
			(
				await changeHouseholdBill(
					admin,
					{ ...bill, action: "invoice", actualAmountMinor: 10001, dueDate: null },
					db,
				)
			).unwrap(),
		).toBe(true);
		expect(
			(
				await changeSplitPreset(admin, { action: "update", ...saved, input: division(500) }, db)
			).unwrap(),
		).toBeTruthy();
		expect(await category(member)).toMatchObject({ expectedMinor: 2001, projectedMinor: 4001 });
		expect(await category(admin)).toMatchObject({ expectedMinor: 6000, projectedMinor: 6000 });
		expect(await category(member, "household")).toMatchObject({
			expectedMinor: 8001,
			projectedMinor: 10001,
		});
	});

	it("keeps an unconfigured bill split unknown after the rule gains an explicit split", async () => {
		(await configureExpectation(home, ExpectationInput.parse(rule), admin.userId, db)).unwrap();
		const inbox = (await listHouseholdBills(home, month, db)).unwrap();
		const bill = inbox.bills[0];
		expect(
			(
				await changeHouseholdBill(
					admin,
					{
						...bill,
						action: "invoice",
						actualAmountMinor: 10000,
						dueDate: null,
					},
					db,
				)
			).unwrap(),
		).toBe(true);
		const before = (await read())!.commitments[0];
		expect(before).toMatchObject({
			estimatedShareMinor: null,
			expectedShareMinor: null,
			projection: "unknown",
		});
		expect(
			(
				await configureExpectation(
					home,
					{
						...inbox.rules[0],
						participantIds: [admin.participantId],
					},
					admin.userId,
					db,
				)
			).unwrap(),
		).toBeTruthy();
		expect((await read())!.commitments[0]).toEqual(before);
		expect((await read(member, "personal", "2024-03"))!.commitments[0]).toMatchObject({
			estimatedShareMinor: 0,
			expectedShareMinor: 0,
			projection: "included",
		});
		expect((await category(admin, "household")).projectedMinor).toBe(10000);
	});

	it("respects Santiago midnight, invoice precedence, absent splits and unknown amounts", async () => {
		(await configureExpectation(home, rule, admin.userId, db)).unwrap();
		const bill = (await listHouseholdBills(home, month, db)).unwrap().bills[0];
		(
			await changeHouseholdBill(
				member,
				{ ...bill, action: "invoice", actualAmountMinor: 9999, dueDate: "2024-03-02" },
				db,
			)
		).unwrap();
		expect(await category()).toMatchObject({ expectedMinor: 4000, projectedMinor: 4999 });
		const closed = await read(member, "personal", month, new Date("2024-03-01T03:00:00Z"));
		expect(closed).toMatchObject({ historical: true, totals: { projectedMinor: 0 } });
		for (const [id, expectedAmountMinor] of [
			["legacy", 7000],
			["unknown", undefined],
		] as const) {
			(
				await configureExpectation(
					home,
					ExpectationInput.parse({ ...rule, id, expectedAmountMinor }),
					admin.userId,
					db,
				)
			).unwrap();
		}
		expect(await category()).toMatchObject({
			expectedMinor: null,
			projectedMinor: 4999,
			incomplete: true,
		});
		expect(await category(member, "household")).toMatchObject({
			expectedMinor: null,
			projectedMinor: 16999,
			incomplete: true,
		});
		await db
			.prepare("UPDATE participants SET active=0 WHERE id=?")
			.bind(member.participantId)
			.run();
		expect((await read(admin))!.commitments.every((c) => c.estimatedShareMinor === null)).toBe(
			true,
		);
	});
});
