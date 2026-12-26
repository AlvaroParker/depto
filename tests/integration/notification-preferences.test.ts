import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endHouseholdMembership } from "@/lib/db/households";
import {
	readNotificationSettings,
	saveNotificationPreferences,
} from "@/lib/db/notification-settings";
import { INITIAL_NOTIFICATION_CHOICES } from "@/lib/types/notifications";
import { TEST_HOUSEHOLD_ID as home } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const bea = { householdId: home, participantId: "participant_camila", userId: "bea" };
const on = { ...INITIAL_NOTIFICATION_CHOICES, enabled: true, followsHousehold: true };

let bindings: TestBindings;
let db: D1Database;

async function view() {
	return (await readNotificationSettings(bea, db)).unwrap()!.preferences;
}

async function save(revision: string | null, database = db) {
	return (await saveNotificationPreferences(bea, { ...on, revision }, database)).unwrap();
}

async function leaveAndReturn() {
	(await endHouseholdMembership(home, bea.userId, db)).unwrap();
	await db
		.prepare("UPDATE participants SET active=1,left_at=NULL,joined_at=? WHERE id=?")
		.bind(new Date(Date.now() + 60_000).toISOString(), bea.participantId)
		.run();
}

/** Lets the person leave and come back after the save has read their membership. */
function returningWhileSaving(database: D1Database): D1Database {
	let pending = true;
	const statement = (prepared: D1PreparedStatement): D1PreparedStatement =>
		new Proxy(prepared, {
			get(target, key) {
				if (key === "bind") return (...values: unknown[]) => statement(target.bind(...values));
				if (key === "first")
					return async (...args: []) => {
						const row = await target.first(...args);
						if (pending) {
							pending = false;
							await leaveAndReturn();
						}
						return row;
					};
				const value = Reflect.get(target, key) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return new Proxy(database, {
		get(target, key) {
			if (key === "prepare") return (sql: string) => statement(target.prepare(sql));
			const value = Reflect.get(target, key) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

beforeEach(async () => {
	bindings = await createTestBindings();
	db = bindings.database;
	// Someone else stays, so leaving does not close the household.
	await insertTestUser(db, {
		email: "ana@example.test",
		id: "ana",
		participantId: "participant_alvaro",
	});
	await insertTestUser(db, { email: "bea@example.test", id: bea.userId, ...bea });
});

afterEach(async () => {
	await bindings.dispose();
});

describe("a tab opened before leaving the household", () => {
	it.each([
		["after subscribing", true],
		["without ever subscribing", false],
	])("cannot turn mail on after coming back, %s", async (_, subscribed) => {
		if (subscribed) expect(await save((await view()).revision)).toBe(true);
		const stale = await view();
		expect(stale.enabled).toBe(subscribed);

		await leaveAndReturn();
		expect(await save(stale.revision)).toBe(false);
		expect((await view()).enabled).toBe(false);

		// Choosing again from the current page works, once.
		const current = (await view()).revision;
		expect(await save(current)).toBe(true);
		expect(await save(current)).toBe(false);
		expect((await view()).enabled).toBe(true);
	});

	it("cannot save while the person leaves and comes back during the request", async () => {
		const stale = await view();
		expect(await save(stale.revision)).toBe(true);
		const subscribed = await view();
		expect(await save(subscribed.revision, returningWhileSaving(db))).toBe(false);
		expect((await view()).enabled).toBe(false);
	});
});
