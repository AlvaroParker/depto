import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordBillObservation } from "@/lib/db/bill-observations";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { updateOpenShareAmount } from "@/lib/db/expense-shares";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { createHouseholdInformation } from "@/lib/db/household-information";
import { endHouseholdMembership } from "@/lib/db/households";
import { HouseholdFacts } from "@/lib/db/notification-facts";
import {
	readNotificationSettings,
	saveNotificationDefaults,
	saveNotificationPreferences,
} from "@/lib/db/notification-settings";
import { changeSplitPreset } from "@/lib/db/split-presets";
import { sendDueHouseholdNotifications } from "@/lib/services/household-notifications";
import type { NotificationKind } from "@/lib/const/notifications";
import type { OAuthActor } from "@/lib/types/actor";
import type { BillRule } from "@/lib/types/household-bills";
import { everyKind, INITIAL_NOTIFICATION_CHOICES } from "@/lib/types/notifications";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { approveTestRedirect } from "../fixtures/redirects";
import {
	insertTestHousehold,
	insertTestUser,
	prepareTestMembership,
	type TestUserInput,
} from "../fixtures/households";
import {
	applyMigrations,
	createTestBindings,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const ana = { householdId: home, participantId: "participant_alvaro", userId: "ana" };
const bea = { householdId: home, participantId: "participant_camila", userId: "bea" };
const mail = {
	APP_BASE_URL: "https://depto.example.test",
	RESEND_API_KEY: "re_fictional",
	RESEND_FROM_EMAIL: "La cuenta <avisos@example.test>",
};
// Wednesday 10 June 2026 at 09:02 in Santiago, four hours behind UTC.
const wednesday = "2026-06-10T13:02:00.000Z";
const hour = 3_600_000;

interface Message {
	html: string;
	subject: string;
	text: string;
	to: string[];
}

/** Stands in for the provider. Nothing in this file can reach the network. */
function fakeMail(...answers: (number | "timeout")[]) {
	const requests: { body: string; key: string; message: Message }[] = [];
	const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		if (String(url) !== "https://api.resend.com/emails") throw new Error("Unexpected request.");
		const body = String(init?.body);
		const key = new Headers(init?.headers).get("Idempotency-Key") ?? "";
		requests.push({ body, key, message: JSON.parse(body) as Message });
		const answer = answers.shift() ?? 200;
		if (answer === "timeout") throw new DOMException("Timed out", "TimeoutError");
		return Response.json({}, { status: answer });
	});
	return { fetcher: fetcher as unknown as typeof fetch, requests };
}

let bindings: TestBindings;
let db: D1Database;

function at(iso: string, offset = 0) {
	return new Date(new Date(iso).getTime() + offset);
}

async function run(provider: ReturnType<typeof fakeMail>, now: Date, env = mail) {
	return (
		await sendDueHouseholdNotifications(db, env, { fetcher: provider.fetcher, now: () => now })
	).unwrap();
}

async function addUser(input: TestUserInput) {
	const email = `${input.id}@example.test`;
	await insertTestUser(db, { displayName: input.id, email, ...input });
	await db.prepare("UPDATE app_users SET verified_email=email WHERE id=?").bind(input.id).run();
}

type Actor = typeof ana;
async function optIn(actor: Actor, when: string, kinds?: NotificationKind[], leadDays = 3) {
	const current = (await readNotificationSettings(actor, db)).unwrap()!;
	expect(
		(
			await saveNotificationPreferences(
				actor,
				{
					...INITIAL_NOTIFICATION_CHOICES,
					enabled: true,
					followsHousehold: !kinds,
					kinds: everyKind((kind) => !kinds || kinds.includes(kind)),
					leadDays,
					revision: current.preferences.revision,
				},
				db,
				new Date(when),
			)
		).unwrap(),
	).toBe(true);
}

const water: BillRule = {
	dueDay: 12,
	enabled: true,
	expectedAmountMinor: 20_000,
	expenseName: "Agua",
	id: "water",
	intervalMonths: 1,
	label: "Agua",
	participantIds: [ana.participantId, bea.participantId],
	startMonth: "2026-06",
	updatedAt: null,
};

async function addRule(rule: Partial<BillRule> = {}, actor: Actor = ana) {
	const saved = await configureExpectation(
		actor.householdId,
		{ ...water, ...rule },
		actor.userId,
		db,
	);
	expect(saved.unwrap()).toBe(rule.id ?? water.id);
}

async function recordInvoice(month: string, amount: number, dueDate: string | null) {
	const inbox = (await listHouseholdBills(home, month, db)).unwrap();
	const { revision, ruleId } = inbox.bills[0];
	const saved = await changeHouseholdBill(
		ana,
		{ action: "invoice", actualAmountMinor: amount, dueDate, month, revision, ruleId },
		db,
	);
	expect(saved.unwrap()).toBe(true);
}

const groceries = {
	amountMinor: 10_000,
	currency: "CLP" as const,
	expenseDate: "2026-06-09",
	kindId: "kind-other",
	name: "Feria",
	paidByParticipantId: ana.participantId,
	participantIds: [ana.participantId, bea.participantId],
};

async function addExpense(when: string, input: Partial<typeof groceries> = {}) {
	return (
		await createExpense(home, { ...groceries, ...input }, ana.userId, db, new Date(when))
	).unwrap();
}

async function correct(id: string, when: string, input: Partial<typeof groceries>, actor = ana) {
	const result = await updateExpense(
		home,
		id,
		{ ...groceries, ...input, resetPaidReimbursements: false },
		{ householdRole: "admin", source: "session", userId: actor.userId },
		db,
		new Date(when),
	);
	expect(result.unwrap()).toMatchObject({ kind: "updated" });
}

beforeEach(async () => {
	vi.stubGlobal("fetch", () => {
		throw new Error("Tests must not use the network.");
	});
	bindings = await createTestBindings();
	db = bindings.database;
	await addUser({ id: ana.userId, participantId: ana.participantId, role: "admin" });
	await addUser({ id: bea.userId, participantId: bea.participantId });
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await bindings.dispose();
});

describe("who receives a summary", () => {
	it("notifies the people in the saved division attached to the bill", async () => {
		await addRule({ participantIds: [ana.participantId] });
		for (const actor of [ana, bea]) await optIn(actor, "2026-06-01T13:00:00.000Z", ["bill_due"]);
		const preset = (participantId: string) => ({
			defaults: { ruleKey: water.id },
			members: [{ participantId, value: null }],
			method: "equal" as const,
			name: "Agua",
		});
		const initial = (
			await changeSplitPreset(ana, { action: "create", input: preset(bea.participantId) }, db)
		).unwrap()!;
		await recordInvoice("2026-06", 18_000, "2026-06-12");
		expect(
			(
				await changeSplitPreset(
					ana,
					{ action: "update", ...initial, input: preset(ana.participantId) },
					db,
				)
			).unwrap(),
		).toBeTruthy();
		const provider = fakeMail();
		await run(provider, at(wednesday));
		expect(provider.requests.map(({ message }) => message.to)).toEqual([["bea@example.test"]]);
	});

	it("sends nothing to anyone until they ask for it, even after an admin sets the defaults", async () => {
		await addRule();
		await saveNotificationDefaults(
			ana,
			{ ...INITIAL_NOTIFICATION_CHOICES, leadDays: 14, revision: null },
			db,
		);
		const provider = fakeMail();
		expect(await run(provider, at(wednesday))).toEqual({
			empty: 0,
			failed: 0,
			sent: 0,
			skipped: 0,
		});
		expect(provider.requests).toEqual([]);

		await optIn(bea, "2026-06-10T13:00:00.000Z");
		await run(provider, at(wednesday));
		expect(provider.requests.map(({ message }) => message.to)).toEqual([["bea@example.test"]]);
	});

	it.each([
		["an unverified address", "UPDATE app_users SET verified_email=NULL WHERE id='bea'"],
		[
			"an address changed after verifying",
			"UPDATE app_users SET email='otra@example.test' WHERE id='bea'",
		],
		["a disabled account", "UPDATE app_users SET disabled_at='2026-06-10' WHERE id='bea'"],
		["a former member", "UPDATE participants SET active=0 WHERE user_id='bea'"],
		["a closed household", "UPDATE households SET archived_at='2026-06-10'"],
		["someone who turned mail off", "UPDATE notification_preferences SET enabled=0"],
	])("stops for %s, including a message already waiting for a retry", async (_, change) => {
		await addRule();
		await optIn(bea, "2026-06-10T13:00:00.000Z");
		const provider = fakeMail("timeout");
		await run(provider, at(wednesday));
		expect(provider.requests).toHaveLength(1);
		await db.prepare(change).run();
		for (const later of [1, 2, 24]) await run(provider, at(wednesday, later * hour));
		expect(provider.requests).toHaveLength(1);
		expect(
			await db
				.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE body IS NOT NULL")
				.first("n"),
		).toBe(0);
	});

	it("requires a new opt-in after leaving the household and coming back", async () => {
		await addRule();
		await optIn(bea, "2026-06-01T13:00:00.000Z");
		(await endHouseholdMembership(home, bea.userId, db, at(wednesday, -2 * hour))).unwrap();
		await db
			.prepare("UPDATE participants SET active=1,left_at=NULL,joined_at=? WHERE id=?")
			.bind(at(wednesday, -hour).toISOString(), bea.participantId)
			.run();
		const provider = fakeMail();
		await run(provider, at(wednesday));
		expect(provider.requests).toEqual([]);
		expect((await readNotificationSettings(bea, db)).unwrap()?.preferences.enabled).toBe(false);
	});

	it("never mixes households, even for someone who belongs to both", async () => {
		await insertTestHousehold(db, "beach", "Casa de playa", "beach-");
		await addUser({ householdId: "beach", id: "carla", participantId: "p-carla", role: "admin" });
		await prepareTestMembership(db, {
			householdId: "beach",
			participantId: "p-bea-beach",
			userId: bea.userId,
		}).run();
		const carla = { householdId: "beach", participantId: "p-carla", userId: "carla" };
		const beaBeach = { householdId: "beach", participantId: "p-bea-beach", userId: bea.userId };
		await addRule();
		await addRule(
			{ id: "gas", label: "Gas", participantIds: [carla.participantId, beaBeach.participantId] },
			carla,
		);
		for (const actor of [bea, carla, beaBeach]) await optIn(actor, "2026-06-10T13:00:00.000Z");
		const provider = fakeMail();
		await run(provider, at(wednesday));
		expect(
			provider.requests.map(({ message }) => [message.to[0], message.text.match(/Agua|Gas/g)]),
		).toEqual([
			["bea@example.test", ["Gas"]],
			["carla@example.test", ["Gas"]],
			["bea@example.test", ["Agua"]],
		]);
	});
});

describe("what a summary contains", () => {
	it("covers each kind with the member's own facts and leaves private data in the app", async () => {
		const provider = (
			await createHouseholdInformation(
				home,
				{
					customerReference: "99887766",
					fields: [],
					iconKey: "water",
					notes: "Clave del portal: azul",
					paymentUrl: "https://pagos.example.com/agua",
					providerName: "Aguas Privadas",
					title: "Agua",
				},
				ana.userId,
				db,
			)
		).unwrap()!;
		vi.useFakeTimers({ now: at(wednesday, -hour), toFake: ["Date"] });
		try {
			// One bill is due in two days and costs more than its estimate. Another was due on the 5th.
			await addRule({ label: "Agua N.º 99887766 www.example.com/pagar", providerId: provider.id });
			await optIn(bea, "2026-06-08T12:00:00.000Z");
			await recordInvoice("2026-06", 32_000, "2026-06-12");
			await addRule({ dueDay: 6, expenseName: "Luz", id: "power", label: "Luz" });
			await addRule({
				id: "ana-only",
				label: "Celular de Ana",
				participantIds: [ana.participantId],
			});
			await db.batch([
				db.prepare(
					`INSERT INTO oauth_clients (id,name,redirect_uris_json,grant_types_json,response_types_json,
					 token_endpoint_auth_method,created_at,updated_at,scopes)
					 VALUES ('client','Lector','[]','[]','[]','none','2026','2026','bills:observe')`,
				),
				db
					.prepare(
						`INSERT INTO oauth_grants (id,client_id,user_id,resource,scopes,created_at,updated_at,household_id)
						 VALUES ('grant','client','ana','r','bills:observe','2026','2026',?)`,
					)
					.bind(home),
			]);
			const reader = {
				...ana,
				clientId: "client",
				grantId: "grant",
				scopes: new Set(["bills:observe"]),
			};
			const observed = await recordBillObservation(
				reader as unknown as OAuthActor,
				{
					amountMinor: 15_000,
					idempotencyKey: "gas-junio",
					providerName: "Paga en estafa.example.com",
					reference: "FOLIO-778899",
					version: 1,
				},
				db,
			);
			expect(observed.unwrap()).toMatchObject({ replayed: false });
		} finally {
			vi.useRealTimers();
		}
		const expense = await addExpense("2026-06-08T13:00:00.000Z");
		await correct(expense.id, "2026-06-09T13:00:00.000Z", { amountMinor: 16_000 });

		const sent = fakeMail();
		await run(sent, at(wednesday));
		expect(sent.requests).toHaveLength(1);
		const { html, subject, text } = sent.requests[0].message;
		expect(text).toContain("Agua N.º … …: vencimiento 12 jun 2026, $32.000.");
		expect(text).toContain("$32.000, un 60 % más que lo habitual ($20.000).");
		expect(text).toContain("Luz: sin gasto asociado para junio de 2026.");
		expect(text).toContain("Llegó un aviso de boleta. Compruébalo antes de guardarlo.");
		expect(text).toContain("Feria: tu parte cambió de $5.000 a $8.000.");
		expect(text).toContain(
			`https://depto.example.test/households/open?household=${home}&next=%2Fsettings%2Fnotifications`,
		);
		expect(subject).toBe("Tienes avisos · Casa de prueba");
		for (const secret of [
			"99887766",
			"pagos.example.com",
			"Aguas Privadas",
			"azul",
			"www.example.com",
			"estafa",
			"778899",
			"Celular de Ana",
		]) {
			expect(text + html + subject).not.toContain(secret);
		}
		const links = [...text.matchAll(/https?:\/\/[^/\s]+/g)].map(([origin]) => origin);
		expect(new Set(links)).toEqual(new Set(["https://depto.example.test"]));
	});

	it("keeps a late invoice's original period for both the due date and the increase", async () => {
		await addRule({ startMonth: "2025-12", endMonth: "2026-04" });
		await optIn(bea, "2026-06-01T13:00:00.000Z", ["bill_due", "bill_increase"]);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(at(wednesday, -hour));
			await recordInvoice("2025-12", 20_000, "2026-06-11");
			await recordInvoice("2026-01", 20_000, "2026-06-11");
			await recordInvoice("2026-04", 35_000, "2026-06-20");
		} finally {
			vi.useRealTimers();
		}
		const provider = fakeMail();
		await run(provider, at(wednesday));
		expect(provider.requests).toHaveLength(1);
		const { text } = provider.requests[0].message;
		expect(text).toContain("un 75 % más");
		expect(text).toContain("Ver cuentas de diciembre de 2025");
		expect(text).toContain("Ver cuentas de enero de 2026");
		for (const month of ["2025-12", "2026-01", "2026-04"]) {
			expect(text).toContain(encodeURIComponent("/household/bills?month=" + month));
		}
		await run(provider, at(wednesday, 24 * hour));
		expect(provider.requests).toHaveLength(1);
	});

	it("does not turn a payment or a due-date edit into a new price increase", async () => {
		await addRule({ startMonth: "2025-12", endMonth: "2025-12" });
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2025-12-30T13:00:00.000Z"));
			await recordInvoice("2025-12", 40_000, "2026-01-05");
			await optIn(bea, "2026-06-01T13:00:00.000Z", ["bill_increase"]);
			vi.setSystemTime(at(wednesday, -hour));
			await recordInvoice("2025-12", 40_000, "2026-06-12");
			const target = (await listHouseholdBills(home, "2025-12", db)).unwrap().bills[0];
			expect(
				(
					await changeHouseholdBill(ana, { ...target, action: "payment", paidOn: "2026-06-10" }, db)
				).unwrap(),
			).toBe(true);
		} finally {
			vi.useRealTimers();
		}
		const provider = fakeMail();
		await run(provider, at(wednesday));
		expect(provider.requests).toHaveLength(0);
	});

	it("does not quote a peso total for a pair that also has foreign balances", async () => {
		await addExpense("2026-06-03T13:00:00.000Z");
		const foreign = await addExpense("2026-06-03T13:05:00.000Z", { name: "Viaje" });
		await db.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(foreign.id).run();
		await optIn(bea, wednesday, ["reimbursement"]);
		const provider = fakeMail();
		await run(provider, new Date("2026-06-15T13:02:00.000Z"));
		expect(provider.requests).toHaveLength(1);
		const text = provider.requests[0].message.text;
		expect(text).not.toContain("Debes $");
		expect(text).toContain("otra moneda");
	});

	it("prompts the payer to review either party of a pending redirect before paying", async () => {
		await addUser({ id: "carla", participantId: "p-carla" });
		const first = await addExpense("2026-06-03T13:00:00.000Z");
		const second = await addExpense("2026-06-03T13:05:00.000Z", {
			paidByParticipantId: "p-carla",
			participantIds: [ana.participantId, "p-carla"],
		});
		// An independent debt to the final recipient is also blocked until confirmation.
		await addExpense("2026-06-03T13:06:00.000Z", {
			paidByParticipantId: "p-carla",
			participantIds: [bea.participantId, "p-carla"],
		});
		const pending = (e: typeof first) => e.shares.find((s) => s.status === "pending")!.id;
		await approveTestRedirect(
			db,
			[pending(first), pending(second)],
			3500,
			"2026-06-05T13:00:00.000Z",
		);
		await optIn(bea, wednesday, ["reimbursement"]);
		const provider = fakeMail();
		await run(provider, new Date("2026-06-15T13:02:00.000Z"));
		expect(provider.requests).toHaveLength(1);
		expect(provider.requests[0].message.text).toContain("pago acordado");
		expect(provider.requests[0].message.text).not.toContain("Debes $");
	});

	it("tells the payer when another person changes an open share and leaves the author out", async () => {
		const when = at(wednesday, -hour);
		const expense = (
			await createExpense(
				home,
				{
					...groceries,
					splitMode: "open",
					shareAllocations: [
						{ participantId: ana.participantId, shareAmountMinor: 2000 },
						{ participantId: bea.participantId, shareAmountMinor: 8000 },
					],
				},
				ana.userId,
				db,
				when,
			)
		).unwrap();
		const share = expense.shares.find((s) => s.participant.id === bea.participantId)!;
		for (const actor of [ana, bea])
			await optIn(actor, "2026-06-03T13:00:00.000Z", ["expense_corrected"]);
		expect(
			(
				await updateOpenShareAmount(
					home,
					share.id,
					2000,
					{ id: bea.userId, participantId: bea.participantId },
					db,
					at(wednesday, -1000),
				)
			).unwrap().kind,
		).toBe("updated");
		const provider = fakeMail();
		await run(provider, at(wednesday));
		await run(provider, at(wednesday, 24 * hour));
		expect(provider.requests.map((r) => r.message.to)).toEqual([["ana@example.test"]]);
		expect(provider.requests[0].message.text).toContain("tu parte cambió de $2.000 a $8.000");
	});

	it("reminds about balances only on Monday and only about the member's own", async () => {
		await addUser({ id: "carla", participantId: "p-carla" });
		await addExpense("2026-06-03T13:00:00.000Z");
		await addExpense("2026-06-03T13:00:00.000Z", {
			name: "Ajeno",
			participantIds: [ana.participantId, "p-carla"],
		});
		await optIn(bea, "2026-06-10T13:00:00.000Z", ["reimbursement"]);
		await optIn(ana, "2026-06-10T13:00:00.000Z", ["reimbursement"]);
		const provider = fakeMail();
		for (const day of ["10", "11", "12", "13", "14"]) {
			await run(provider, new Date(`2026-06-${day}T13:02:00.000Z`));
		}
		expect(provider.requests).toEqual([]);
		// A debt from Monday itself waits for the next reminder.
		await addExpense("2026-06-15T12:00:00.000Z", { amountMinor: 90_000 });
		await run(provider, new Date("2026-06-15T13:02:00.000Z"));
		await run(provider, new Date("2026-06-16T13:02:00.000Z"));
		expect(provider.requests.map(({ message }) => message.text.match(/^- .*/gm))).toEqual([
			["- carla te debe $5.000.", "- Camila te debe $5.000."],
			["- Debes $5.000 a Alvaro."],
		]);
	});

	it("reports the net correction by someone else once, and nothing that predates the opt-in", async () => {
		const expense = await addExpense("2026-06-01T13:00:00.000Z");
		const removed = await addExpense("2026-06-01T13:00:00.000Z", { name: "Asado" });
		await correct(expense.id, "2026-06-02T13:00:00.000Z", { amountMinor: 12_000 });
		await optIn(bea, "2026-06-03T13:00:00.000Z", ["expense_corrected"]);
		const provider = fakeMail();
		await run(provider, new Date("2026-06-03T14:02:00.000Z"));
		expect(provider.requests).toEqual([]);

		await correct(expense.id, "2026-06-04T13:00:00.000Z", { amountMinor: 14_000 });
		await correct(expense.id, "2026-06-04T14:00:00.000Z", { amountMinor: 16_000 });
		await correct(expense.id, "2026-06-04T15:00:00.000Z", {
			amountMinor: 16_000,
			name: "Verduras",
		});
		(
			await softDeleteExpense(
				home,
				removed.id,
				ana.userId,
				db,
				new Date("2026-06-04T15:00:00.000Z"),
			)
		).unwrap();
		// Bea's own edit is not news to her.
		const own = await addExpense("2026-06-04T15:00:00.000Z", { name: "Pan" });
		await correct(own.id, "2026-06-04T16:00:00.000Z", { amountMinor: 2_000, name: "Pan" }, bea);
		await run(provider, new Date("2026-06-05T13:02:00.000Z"));
		await run(provider, new Date("2026-06-06T13:02:00.000Z"));
		expect(provider.requests).toHaveLength(1);
		expect(provider.requests[0].message.text.match(/^- .*/gm)?.sort()).toEqual([
			"- Asado: se eliminó.",
			"- Verduras: tu parte cambió de $6.000 a $8.000.",
		]);
	});

	it("matches only the billed month unless a person links a later expense", async () => {
		await addRule({ startMonth: "2025-12", endMonth: "2026-01" });
		await recordInvoice("2025-12", 10000, "2026-01-05");
		await recordInvoice("2026-01", 10000, "2026-01-05");
		const expense = await addExpense("2026-01-06T14:00:00.000Z", {
			name: "Agua",
			expenseDate: "2026-01-06",
		});
		const missing = async () =>
			(await new HouseholdFacts(home, "2026-01-08", db).missingExpenses()).map(
				({ bill }) => bill.month,
			);
		expect(await missing()).toEqual(["2025-12"]);
		const december = (await listHouseholdBills(home, "2025-12", db)).unwrap().bills[0];
		expect(
			(
				await changeHouseholdBill(
					ana,
					{
						action: "link",
						month: december.month,
						ruleId: december.ruleId,
						revision: december.revision,
						expenseId: expense.id,
						version: expense.version!,
					},
					db,
				)
			).unwrap(),
		).toBe(true);
		expect(await missing()).toEqual(["2026-01"]);
	});

	it("does not report a missing expense that was recorded or that predates the opt-in", async () => {
		await addRule({ dueDay: 1, expenseName: "Agua", id: "old", label: "Cuenta antigua" });
		await addRule({ dueDay: 8, expenseName: "Internet", id: "net", label: "Internet" });
		await addRule({ dueDay: 8, expenseName: "Gas", id: "gas", label: "Gas" });
		await optIn(bea, "2026-06-08T13:00:00.000Z", ["expense_missing"]);
		await addExpense("2026-06-09T13:00:00.000Z", { name: "INTERNET" });
		const provider = fakeMail();
		await run(provider, new Date("2026-06-10T13:02:00.000Z"));
		await run(provider, new Date("2026-06-11T13:02:00.000Z"));
		await run(provider, new Date("2026-06-12T13:02:00.000Z"));
		expect(provider.requests.map(({ message }) => message.text.match(/^- .*/gm))).toEqual([
			["- Gas: sin gasto asociado para junio de 2026."],
		]);
	});
});

describe("when a summary goes out", () => {
	it.each([
		["winter", "2026-06-10T12:02:00.000Z", "2026-06-10T13:02:00.000Z", 12],
		["summer", "2026-12-10T11:02:00.000Z", "2026-12-10T12:02:00.000Z", 12],
	])("waits for nine in the morning in Santiago in %s", async (_, early, onTime, dueDay) => {
		await addRule({ dueDay });
		await optIn(bea, "2026-06-01T13:00:00.000Z", ["bill_due"]);
		const provider = fakeMail();
		await run(provider, new Date(early));
		expect(provider.requests).toHaveLength(0);
		await run(provider, new Date(onTime));
		expect(provider.requests).toHaveLength(1);
	});

	it("catches up later the same day but never at night", async () => {
		await addRule();
		await optIn(bea, "2026-06-01T13:00:00.000Z", ["bill_due"]);
		const provider = fakeMail();
		await run(provider, new Date("2026-06-11T02:02:00.000Z")); // 22:02 on the 10th.
		expect(provider.requests).toHaveLength(0);
		await run(provider, new Date("2026-06-11T01:02:00.000Z")); // 21:02 on the 10th.
		expect(provider.requests).toHaveLength(1);
	});

	it("follows the household's hour and kinds, without older events when a kind is turned on", async () => {
		const defaults = { ...INITIAL_NOTIFICATION_CHOICES, hour: 18 };
		await saveNotificationDefaults(
			ana,
			{ ...defaults, kinds: everyKind((kind) => kind === "bill_due"), revision: null },
			db,
			new Date("2026-06-01T13:00:00.000Z"),
		);
		await optIn(bea, "2026-06-01T14:00:00.000Z");
		const expense = await addExpense("2026-06-02T13:00:00.000Z");
		await correct(expense.id, "2026-06-03T13:00:00.000Z", { amountMinor: 12_000 });
		const { revision } = (await readNotificationSettings(ana, db)).unwrap()!.defaults;
		await saveNotificationDefaults(
			ana,
			{ ...defaults, revision },
			db,
			new Date("2026-06-04T13:00:00.000Z"),
		);
		const provider = fakeMail();
		await run(provider, new Date("2026-06-05T22:02:00.000Z"));
		expect(provider.requests).toHaveLength(0);
		await correct(expense.id, "2026-06-06T13:00:00.000Z", { amountMinor: 14_000 });
		await run(provider, new Date("2026-06-06T21:02:00.000Z"));
		expect(provider.requests).toHaveLength(0);
		await run(provider, new Date("2026-06-06T22:02:00.000Z"));
		expect(provider.requests[0].message.text).toContain("de $6.000 a $7.000");
	});
});

describe("delivery across runs", () => {
	beforeEach(async () => {
		await addRule();
		await optIn(bea, "2026-06-10T13:00:00.000Z", ["bill_due"]);
	});

	it("rotates the last-hour queue across days including empty summaries and a retry", async () => {
		const members = [ana, bea];
		for (let n = 1; n <= 9; n++) {
			const userId = "member-" + n,
				participantId = "p-" + n;
			await addUser({ id: userId, participantId });
			members.push({ householdId: home, participantId, userId });
		}
		for (const member of members) {
			const { preferences } = (await readNotificationSettings(member, db)).unwrap()!;
			expect(
				(
					await saveNotificationPreferences(
						member,
						{
							...preferences,
							hour: 21,
							enabled: true,
							followsHousehold: false,
							kinds: everyKind((k) => k === "bill_due"),
						},
						db,
						at(wednesday, -hour),
					)
				).unwrap(),
			).toBe(true);
		}
		const provider = fakeMail(500, 200);
		const lastHour = at(wednesday, 12 * hour);
		const first = await run(provider, lastHour);
		expect(first.failed).toBe(1);
		expect(first.sent + first.failed + first.empty).toBe(10);
		const count = () =>
			db.prepare("SELECT count(DISTINCT user_id) AS n FROM notification_deliveries").first("n");
		expect(await count()).toBe(10);
		await run(provider, new Date(lastHour.getTime() + 24 * hour));
		expect(await count()).toBe(11);
	});

	it("sends once when runs overlap or repeat on later days", async () => {
		const provider = fakeMail();
		await Promise.all(Array.from({ length: 4 }, () => run(provider, at(wednesday))));
		for (const later of [1, 24, 48]) await run(provider, at(wednesday, later * hour));
		expect(provider.requests).toHaveLength(1);
	});

	it("repeats the identical request while the outcome is unknown", async () => {
		const provider = fakeMail("timeout", 500, 409, 200);
		await run(provider, at(wednesday));
		// The bill changes meanwhile. The provider would refuse a different message under this key.
		await recordInvoice("2026-06", 21_000, "2026-06-12");
		for (const later of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 24]) {
			await run(provider, at(wednesday, later * hour));
		}
		expect(provider.requests).toHaveLength(4);
		expect(new Set(provider.requests.map(({ body, key }) => body + key)).size).toBe(1);
	});

	it("writes a new message from current facts after a refusal", async () => {
		const provider = fakeMail(422, 200);
		await run(provider, at(wednesday));
		await recordInvoice("2026-06", 21_000, "2026-06-12");
		await run(provider, at(wednesday, hour));
		await run(provider, at(wednesday, 2 * hour));
		expect(provider.requests.map(({ message }) => message.text.match(/^- .*/gm)?.[0])).toEqual([
			"- Agua: vencimiento 12 jun 2026, $20.000 estimado.",
			"- Agua: vencimiento 12 jun 2026, $21.000.",
		]);
		expect(provider.requests[0].key).not.toBe(provider.requests[1].key);
	});

	it("recovers the facts of a summary that was never accepted", async () => {
		const down = fakeMail(...Array<"timeout">(40).fill("timeout"));
		for (let later = 0; later < 24; later += 1) await run(down, at(wednesday, later * hour));
		const provider = fakeMail();
		await run(provider, at(wednesday, 24 * hour));
		expect(provider.requests).toHaveLength(1);
		expect(provider.requests[0].message.text).toContain("Agua: vencimiento 12 jun 2026");
	});

	it("resumes after a run that stopped once the provider had accepted the message", async () => {
		const provider = fakeMail();
		let reachable = true;
		const failing = {
			batch: (statements: D1PreparedStatement[]) => db.batch(statements),
			prepare(query: string) {
				if (!reachable) throw new Error("D1 is unavailable.");
				return db.prepare(query);
			},
		} as D1Database;
		const result = await sendDueHouseholdNotifications(failing, mail, {
			fetcher: async (...request) => {
				const response = await provider.fetcher(...request);
				reachable = false;
				return response;
			},
			now: () => at(wednesday),
		});
		expect(result.err).toBe(true);
		await run(provider, at(wednesday, hour));
		await run(provider, at(wednesday, 2 * hour));
		expect(provider.requests).toHaveLength(2);
		expect(provider.requests[1]).toEqual(provider.requests[0]);
	});

	it("consumes nothing while mail is not configured and stops when the key is refused", async () => {
		const provider = fakeMail(401, 200, 200);
		await optIn(ana, "2026-06-10T13:00:00.000Z", ["bill_due"]);
		await run(provider, at(wednesday), { ...mail, RESEND_API_KEY: "" });
		await run(provider, at(wednesday), { ...mail, APP_BASE_URL: "http://depto.example.test" });
		expect(provider.requests).toHaveLength(0);
		await run(provider, at(wednesday));
		expect(provider.requests).toHaveLength(1);
		await run(provider, at(wednesday, hour));
		expect(
			provider.requests
				.slice(1)
				.map(({ message }) => message.to[0])
				.sort(),
		).toEqual(["ana@example.test", "bea@example.test"]);
	});
});

describe("saving preferences", () => {
	it("rejects a stale tab, and only an admin of that household changes its defaults", async () => {
		await optIn(bea, wednesday);
		const { preferences } = (await readNotificationSettings(bea, db)).unwrap()!;
		const off = { ...INITIAL_NOTIFICATION_CHOICES, enabled: false, followsHousehold: true };
		const save = (input: typeof off, revision: string | null) =>
			saveNotificationPreferences(bea, { ...input, revision }, db);
		expect((await save(off, preferences.revision)).unwrap()).toBe(true);
		expect((await save({ ...off, enabled: true }, preferences.revision)).unwrap()).toBe(false);
		expect((await save({ ...off, enabled: true }, null)).unwrap()).toBe(false);
		expect((await readNotificationSettings(bea, db)).unwrap()?.preferences.enabled).toBe(false);

		const defaults = { ...INITIAL_NOTIFICATION_CHOICES, revision: null };
		expect((await saveNotificationDefaults(bea, defaults, db)).unwrap()).toBe(false);
		const outsider = { ...ana, householdId: "elsewhere" };
		expect((await saveNotificationDefaults(outsider, defaults, db)).unwrap()).toBe(false);
		expect((await saveNotificationDefaults(ana, defaults, db)).unwrap()).toBe(true);
		expect((await saveNotificationDefaults(ana, defaults, db)).unwrap()).toBe(false);
	});
});

it("upgrades a populated database without sending or changing what the previous version writes", async () => {
	const old = await createUnmigratedTestBindings();
	const previous = db;
	db = old.database;
	try {
		const files = await migrationFiles();
		const index = files.indexOf("0037_household_notifications.sql");
		await applyMigrations(db, files.slice(0, index));
		await insertTestHousehold(db, home, "Casa", "");
		await addUser({ id: ana.userId, participantId: ana.participantId, role: "admin" });
		await addUser({ id: bea.userId, participantId: bea.participantId });
		await addRule();
		const expense = await addExpense("2026-06-01T13:00:00.000Z");
		await applyMigrations(db, files.slice(index));

		const provider = fakeMail();
		expect(await run(provider, at(wednesday))).toEqual({
			empty: 0,
			failed: 0,
			sent: 0,
			skipped: 0,
		});
		// The earlier Worker uses these same writes and checks how many rows each one changed.
		await recordInvoice("2026-06", 21_000, "2026-06-12");
		await correct(expense.id, "2026-06-02T13:00:00.000Z", { amountMinor: 12_000 });
		expect(provider.requests).toEqual([]);
		expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
	} finally {
		db = previous;
		await old.dispose();
	}
});
