import { afterEach, beforeEach, expect, it } from "vitest";
import {
	dismissBillObservation,
	listBillObservations,
	recordBillObservation,
} from "@/lib/db/bill-observations";
import { configureExpectation, ExpectationInput } from "@/lib/db/expected-expenses";
import { findExpenseDraft } from "@/lib/db/expense-drafts";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { endHouseholdMembership } from "@/lib/db/households";
import { createGrantAndAuthorizationCode, createOAuthClient } from "@/lib/db/oauth";
import { changeSplitPreset } from "@/lib/db/split-presets";
import { updateOwnProfile } from "@/lib/db/users";
import { prepareBillExpense } from "@/lib/services/bill-expenses";
import { publishDraftForActor, saveDraftForActor } from "@/lib/services/expense-drafts";
import type { OAuthActor } from "@/lib/types/actor";
import type { MonthlyBill } from "@/lib/types/household-bills";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import {
	applyMigrations,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

let bindings: TestBindings;
let db: D1Database;
let actor: OAuthActor;
const reviewer = { householdId: home, userId: "bea", participantId: "p2" };
const input = {
	idempotencyKey: "water:12",
	version: 1,
	providerName: "Agua",
	amountMinor: 12000,
	month: "2026-12",
};
const month = "2027-01";
const bill = async () => (await listHouseholdBills(home, month, db)).unwrap().bills[0];
const pending = async () => (await listBillObservations(reviewer, month, db)).unwrap().items;

async function applyNotice(
	target: MonthlyBill,
	observationId: string,
	acknowledgePrevious?: Pick<MonthlyBill, "month" | "ruleId">,
) {
	const { month, ruleId, revision } = target;
	const review = {
		action: "apply" as const,
		month,
		ruleId,
		revision,
		observationId,
		acknowledgePrevious,
		replaceInvoice: target.actualAmountMinor !== null,
	};
	return (await changeHouseholdBill(reviewer, review, db)).unwrap();
}

async function grant(
	clientId: string,
	householdId = home,
	participantId = "p1",
): Promise<OAuthActor> {
	const result = (
		await createGrantAndAuthorizationCode(
			{
				clientId,
				userId: "ana",
				householdId,
				resource: "https://example.com",
				redirectUri: "https://example.com/callback",
				codeHash: crypto.randomUUID(),
				codeChallenge: "x".repeat(43),
				scopes: ["bills:observe"],
			},
			db,
		)
	).unwrap()!;
	return {
		source: "oauth",
		clientId,
		householdId,
		householdName: householdId === home ? "Casa" : "Otra",
		grantId: result.grantId,
		userId: "ana",
		username: "ana",
		displayName: "Ana",
		participantId,
		householdRole: "member",
		consentedScopes: new Set(["bills:observe"]),
		scopes: new Set(["bills:observe"]),
	};
}

async function client() {
	return (
		await createOAuthClient(
			{
				name: "Avisos",
				clientSecretHash: null,
				grantTypes: ["authorization_code"],
				redirectUris: ["https://example.com/callback"],
				responseTypes: ["code"],
				tokenEndpointAuthMethod: "none",
				scopes: ["bills:observe"],
			},
			db,
		)
	).unwrap().id;
}

beforeEach(async () => {
	bindings = await createUnmigratedTestBindings();
	db = bindings.database;
	const files = await migrationFiles();
	const index = files.findIndex((f) => f.endsWith("_bill_observations.sql"));
	expect(index).toBeGreaterThan(0);
	await applyMigrations(db, files.slice(0, index));
	await insertTestHousehold(db, home, "Casa", "");
	await insertTestUser(db, { id: "ana", displayName: "Ana", participantId: "p1" });
	await insertTestUser(db, { id: "bea", displayName: "Bea", participantId: "p2" });
	actor = await grant(await client());
	const rule = ExpectationInput.parse({
		id: "agua",
		label: "Agua",
		merchantName: "Agua",
		startMonth: month,
		dueDay: 15,
	});
	(await configureExpectation(home, rule, "ana", db)).unwrap();
	// This fixture runs on 0035. Keep the pre-notification bill shape as the writer evolves.
	const { label, expectedAmountMinor, allocation, criteria, dueDate } = await bill();
	await db
		.prepare(
			`INSERT INTO household_bills
		(household_id,period,rule_key,snapshot,revision,paid_on,due_date,updated_by,updated_at)
		VALUES (?,?,'agua',?,'old-paid','2026-01-02',?,'bea','2026-01-02T13:00:00.000Z')`,
		)
		.bind(
			home,
			month,
			JSON.stringify({ label, expectedAmountMinor, allocation, criteria }),
			dueDate,
		)
		.run();
	const paid = await bill();
	expect(paid.paidOn).toBe("2026-01-02");
	await applyMigrations(db, files.slice(index));
	expect(await bill()).toEqual(paid);
	expect(
		await db.prepare("SELECT amount_changed_at FROM household_bills").first("amount_changed_at"),
	).toBeNull();
});
afterEach(async () => bindings.dispose());

it("keeps each household's participant names for pending and applied notices after departure", async () => {
	await insertTestUser(db, { id: "cam", participantId: "p3", role: "admin" });
	await insertTestHousehold(db, "other", "Otra", "other-");
	const { observationId } = (await recordBillObservation(actor, input, db)).unwrap()!;
	expect(await applyNotice(await bill(), observationId)).toBe(true);
	const correction = { ...input, version: 2 };
	(await recordBillObservation(actor, correction, db)).unwrap();
	for (const userId of ["ana", "bea"]) {
		await prepareTestMembership(db, {
			householdId: "other",
			participantId: "other-" + userId,
			userId,
		}).run();
		expect((await endHouseholdMembership(home, userId, db)).unwrap().kind).toBe("updated");
		const profile = { username: userId, displayName: "Nueva " + userId };
		expect((await updateOwnProfile(userId, profile, db)).unwrap()).toBe("updated");
	}
	const other = await grant(actor.clientId, "other", "other-ana");
	(await recordBillObservation(other, input, db)).unwrap();
	(await recordBillObservation(other, correction, db)).unwrap();
	const current = { householdId: home, userId: "cam", participantId: "p3" };
	const inbox = (await listBillObservations(current, month, db)).unwrap();
	expect(inbox.items).toMatchObject([{ submitter: "Ana", previous: { month, ruleId: "agua" } }]);
	expect(inbox.applied).toMatchObject([
		{ submitter: "Ana", submitterId: "p1", reviewer: "Bea", reviewerId: "p2" },
	]);
	expect((await listBillObservations(other, month, db)).unwrap().items).toMatchObject([
		{ submitter: "Nueva ana", version: 2, previous: null },
	]);
});

it("requires acknowledgement of the last applied rule and month, skipping dismissed corrections", async () => {
	const nextMonth = "2027-02";
	const send = async (version: number) => {
		const notice = { ...input, month: nextMonth, version, amountMinor: version * 1000 };
		return (await recordBillObservation(actor, notice, db)).unwrap()!;
	};
	const first = await send(1);
	expect(await applyNotice(await bill(), first.observationId)).toBe(true);
	const original = await bill();
	const dismissed = await send(2);
	expect((await dismissBillObservation(reviewer, dismissed.observationId, db)).unwrap()).toBe(true);
	for (const id of ["agua", "otra"]) {
		const rule = ExpectationInput.parse({
			id,
			label: "Nueva " + id,
			merchantName: "Agua",
			startMonth: month,
		});
		expect((await configureExpectation(home, rule, "ana", db)).unwrap()).toBe(id);
	}
	actor = await grant(actor.clientId);
	const third = await send(3);
	const read = async () => (await listHouseholdBills(home, nextMonth, db)).unwrap().bills;
	const [water, other] = await read();
	expect(await applyNotice(water, third.observationId)).toBe(false);
	expect(await pending()).toMatchObject([{ previous: { month, ruleId: "agua", label: "Agua" } }]);
	expect(await read()).toEqual([water, other]);
	const previous = { month, ruleId: "agua" };
	expect(await applyNotice(water, third.observationId, previous)).toBe(true);
	expect(await send(3)).toEqual({ ...third, replayed: true });
	expect(await applyNotice(water, third.observationId, previous)).toBe(false);
	expect(await bill()).toEqual(original);
	const fourth = await send(4);
	expect(await pending()).toMatchObject([
		{ previous: { month: nextMonth, ruleId: "agua", label: "Nueva agua" } },
	]);
	expect(await applyNotice(other, fourth.observationId)).toBe(false);
	expect(await applyNotice(other, fourth.observationId, previous)).toBe(false);
	const current = { month: nextMonth, ruleId: "agua" };
	expect(await applyNotice(other, fourth.observationId, { ...current, ruleId: "otra" })).toBe(
		false,
	);
	expect(await applyNotice(other, fourth.observationId, current)).toBe(true);
	expect(await read()).toMatchObject([{ actualAmountMinor: 3000 }, { actualAmountMinor: 4000 }]);
	expect(await pending()).toEqual([]);
});

it("reviews only the latest version once, against the exact monthly snapshot, preserving prior payments", async () => {
	const first = (await recordBillObservation(actor, input, db)).unwrap()!;
	const second = (
		await recordBillObservation(actor, { ...input, version: 2, amountMinor: 0 }, db)
	).unwrap()!;
	expect(await pending()).toMatchObject([
		{ id: second.observationId, clientName: "Avisos", submitter: "Ana", month: input.month },
	]);
	const current = await bill();
	const review = {
		...current,
		action: "apply" as const,
		observationId: second.observationId,
		replaceInvoice: false,
	};
	expect(
		(
			await changeHouseholdBill(reviewer, { ...review, observationId: first.observationId }, db)
		).unwrap(),
	).toBe(false);
	expect((await dismissBillObservation(reviewer, first.observationId, db)).unwrap()).toBe(false);
	expect(await bill()).toEqual(current);
	const results = await Promise.all(
		[
			review,
			{
				...review,
				month: "2027-02",
				revision: (await listHouseholdBills(home, "2027-02", db)).unwrap().bills[0].revision,
			},
		].map((change) => changeHouseholdBill(reviewer, change, db)),
	);
	expect(results.map((r) => r.unwrap()).sort()).toEqual([false, true]);
	const period = results[0].unwrap() ? month : "2027-02";
	// A reviewed notice, including a zero bill, is the arrival of the real amount.
	expect(
		await db
			.prepare("SELECT amount_changed_at FROM household_bills WHERE period=?")
			.bind(period)
			.first("amount_changed_at"),
	).toBeTruthy();
	const saved = async () => (await listHouseholdBills(home, period, db)).unwrap().bills[0];
	expect(await saved()).toMatchObject({
		actualAmountMinor: 0,
		dueDate: period + "-15",
		expense: null,
	});
	expect((await bill()).paidOn).toBe("2026-01-02");
	expect(await pending()).toEqual([]);
	expect((await listBillObservations(reviewer, period, db)).unwrap().applied).toMatchObject([
		{ ruleId: "agua", submitter: "Ana", amountMinor: 0 },
	]);
	const correction = (
		await recordBillObservation(actor, { ...input, version: 3, dueDate: "2027-03-01" }, db)
	).unwrap()!;
	const next = {
		...review,
		month: period,
		observationId: correction.observationId,
		replaceInvoice: true,
	};
	expect((await changeHouseholdBill(reviewer, next, db)).unwrap()).toBe(false);
	expect((await saved()).actualAmountMinor).toBe(0);
	next.revision = (await saved()).revision;
	expect(
		(await changeHouseholdBill(reviewer, { ...next, replaceInvoice: false }, db)).unwrap(),
	).toBe(false);
	expect((await changeHouseholdBill(reviewer, next, db)).unwrap()).toBe(true);
	expect(await saved()).toMatchObject({
		actualAmountMinor: 12000,
		dueDate: "2027-03-01",
		expense: null,
	});
	expect(await db.prepare("SELECT count(*) FROM expenses").first("count(*)")).toBe(0);
	expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});

it("takes a reviewed notice to its expense, and a later correction never rewrites what it led to", async () => {
	const period = "2027-02";
	const saved = async () => (await listHouseholdBills(home, period, db)).unwrap().bills[0];
	const admin = { householdId: home, userId: "ana", participantId: "p1" };
	const divide = async (value: number, current?: { id: string; version: number }) => {
		const input = {
			defaults: { ruleKey: "agua" },
			members: [
				{ participantId: "p1", value },
				{ participantId: "p2", value: null },
			],
			method: "fixed" as const,
			name: "Casa",
		};
		return (
			await changeSplitPreset(
				admin,
				current ? { action: "update", ...current, input } : { action: "create", input },
				db,
			)
		).unwrap()!;
	};
	const apply = async (version: number, amountMinor: number, viewed?: MonthlyBill) => {
		const { observationId } = (
			await recordBillObservation(actor, { ...input, version, amountMinor }, db)
		).unwrap()!;
		const { actualAmountMinor, month, revision, ruleId } = viewed ?? (await saved());
		const review = {
			action: "apply" as const,
			month,
			observationId,
			replaceInvoice: actualAmountMinor !== null,
			revision,
			ruleId,
		};
		return (await changeHouseholdBill(reviewer, review, db)).unwrap();
	};
	await db.prepare("UPDATE participants SET role='admin' WHERE id='p1'").run();

	// The first action keeps a copy of the division, so it has to be the one the person saw.
	const preset = await divide(5000);
	const viewed = await saved();
	const current = await divide(7000, preset);
	expect(await apply(1, 12000, viewed)).toBe(false);
	expect(await pending()).toHaveLength(1);
	expect(await apply(2, 12000)).toBe(true);
	await divide(1000, current);
	const received = await saved();
	expect(received).toMatchObject({
		division: { version: 2 },
		proposal: {
			shares: [
				{ participantId: "p1", shareAmountMinor: 7000 },
				{ participantId: "p2", shareAmountMinor: 5000 },
			],
		},
	});

	const person = {
		...reviewer,
		displayName: "Bea",
		householdRole: "member" as const,
		source: "session" as const,
		username: "bea",
	};
	const prepared = await prepareBillExpense(person, received, bindings);
	if (prepared.kind !== "ready") throw new Error(prepared.kind);
	expect(await apply(3, 13000)).toBe(true);
	expect(await saved()).toMatchObject({
		actualAmountMinor: 13000,
		draft: { id: prepared.draftId },
		expense: null,
	});
	const { draft } = (await findExpenseDraft(person, prepared.draftId, db)).unwrap()!;
	expect(draft.content.amountMinor).toBe(12000);
	const updated = await saveDraftForActor(
		person,
		draft.id,
		{ kindId: "kind-other", paidByParticipantId: "p1", sendEmailNotifications: false },
		draft.version,
		{ database: db },
	);
	if (updated.kind !== "updated") throw new Error(updated.kind);
	const published = await publishDraftForActor(person, draft.id, updated.draft.version, bindings);
	if (published.kind !== "published") throw new Error(published.kind);

	expect(await apply(4, 14000)).toBe(true);
	expect(await saved()).toMatchObject({
		actualAmountMinor: 14000,
		division: { version: 2 },
		draft: null,
		expense: { amountMinor: 12000, changed: false, id: published.expenseId, remainingMinor: 5000 },
		paidOn: null,
	});
	expect(await db.prepare("SELECT count(*) FROM expenses").first("count(*)")).toBe(1);
});

it("scopes a source to the house, user and client across reconnects and rejects stale actors", async () => {
	const original = (await recordBillObservation(actor, input, db)).unwrap()!;
	const renewed = await grant(actor.clientId);
	expect((await recordBillObservation(renewed, input, db)).unwrap()).toEqual({
		...original,
		replayed: true,
	});
	expect((await recordBillObservation(actor, input, db)).unwrap()).toBeNull();
	const otherClient = await grant(await client());
	expect((await recordBillObservation(otherClient, input, db)).unwrap()?.replayed).toBe(false);
	await insertTestHousehold(db, "other", "Otra", "other-");
	await prepareTestMembership(db, {
		householdId: "other",
		participantId: "other-p",
		userId: "ana",
	}).run();
	const other = await grant(actor.clientId, "other", "other-p");
	expect((await recordBillObservation(other, input, db)).unwrap()?.replayed).toBe(false);
	expect((await listBillObservations(other, month, db)).unwrap().items).toHaveLength(1);
	expect(await pending()).toHaveLength(2);
	expect((await dismissBillObservation(other, original.observationId, db)).unwrap()).toBe(false);
	expect((await dismissBillObservation(reviewer, original.observationId, db)).unwrap()).toBe(true);
	expect((await recordBillObservation(renewed, input, db)).unwrap()?.replayed).toBe(true);
	const remaining = await pending();
	expect(remaining).toHaveLength(1);
	await db.prepare("UPDATE participants SET active=0 WHERE household_id=?").bind(home).run();
	expect((await recordBillObservation(renewed, { ...input, version: 2 }, db)).unwrap()).toBeNull();
	expect(await pending()).toEqual([]);
	expect((await dismissBillObservation(reviewer, remaining[0].id, db)).unwrap()).toBe(false);
	expect(
		(await recordBillObservation(other, { ...input, version: 2 }, db)).unwrap()?.replayed,
	).toBe(false);
});
