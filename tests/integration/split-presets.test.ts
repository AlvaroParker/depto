import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { changeSplitPreset, readPresetCatalog } from "@/lib/db/split-presets";
import { createExpense, findExpenseById } from "@/lib/db/expenses";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { allocateSplitPreset, type SplitPresetInput } from "@/lib/split-presets";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import {
	applyMigrations,
	createUnmigratedTestBindings,
	type TestBindings,
} from "../fixtures/miniflare";

const admin = { householdId, participantId: "participant_alvaro", userId: "a" };
const member = { householdId, participantId: "participant_camila", userId: "b" };
const other = { householdId: "other", participantId: "other_person", userId: "c" };
const input: SplitPresetInput = {
	name: "Agua",
	method: "weight",
	members: [
		{ participantId: admin.participantId, value: 2 },
		{ participantId: member.participantId, value: 1 },
	],
	defaults: { kindId: "kind-water", merchantName: "CAFÉ" },
};
const legacyExpense = {
	amountMinor: 100,
	currency: "CLP",
	expenseDate: "2026-12-01",
	kindId: "kind-water",
	name: "Agua",
	paidByParticipantId: admin.participantId,
	participantIds: [admin.participantId, member.participantId],
} as const;
let fixture: TestBindings;
let db: D1Database;
beforeEach(async () => {
	fixture = await createUnmigratedTestBindings();
	db = fixture.database;
	const previous = (await readdir("migrations"))
		.filter((file) => file.endsWith(".sql") && file < "0029")
		.sort();
	await applyMigrations(db, previous);
	await insertTestHousehold(db, householdId, "Casa de prueba", "");
	await insertTestHousehold(db, other.householdId, "Otra", "other-");
	for (const actor of [admin, member, other])
		await insertTestUser(db, {
			...actor,
			id: actor.userId,
			displayName: actor === member ? "Camila" : "Alex",
			role: actor === member ? "member" : "admin",
		});
});
afterEach(async () => fixture.dispose());
const migrate = () => applyMigrations(db, ["0029_split_presets.sql"]);

it("upgrades populated D1 and keeps legacy writes and historical snapshots independent of preset changes", async () => {
	const before = (
		await createExpense(
			householdId,
			{ ...legacyExpense, participantIds: [...legacyExpense.participantIds] },
			admin.userId,
			db,
		)
	).unwrap();
	await migrate();
	expect((await findExpenseById(householdId, before.id, db)).unwrap()).toEqual(before);
	const saved = (await changeSplitPreset(admin, { action: "create", input }, db)).unwrap()!;
	const catalog = (await readPresetCatalog(member, db)).unwrap();
	const allocation = allocateSplitPreset(catalog.presets[0], 100, catalog.people);
	const expense = (
		await createExpense(householdId, { ...legacyExpense, ...allocation }, member.userId, db)
	).unwrap();
	const updated = (
		await changeSplitPreset(
			admin,
			{ action: "update", ...saved, input: { ...input, members: input.members.slice(0, 1) } },
			db,
		)
	).unwrap()!;
	expect((await changeSplitPreset(admin, { action: "delete", ...updated }, db)).unwrap()).toEqual(
		updated,
	);
	expect(
		(await findExpenseById(householdId, expense.id, db))
			.unwrap()
			?.shares.map((s) => s.shareAmountMinor),
	).toEqual([67, 33]);
});

it("limits writes and default references to an active admin's own household", async () => {
	await migrate();
	const create = { action: "create", input } as const;
	expect((await changeSplitPreset(member, create, db)).unwrap()).toBeNull();
	expect((await changeSplitPreset(other, create, db)).unwrap()).toBeNull();
	await configureExpectation(
		householdId,
		{
			id: "water",
			label: "Agua",
			enabled: true,
			startMonth: "2026-01",
			intervalMonths: 1,
			kindId: "kind-water",
		},
		admin.userId,
		db,
	);
	for (const overrides of [
		{ defaults: { kindId: "other-kind-water" } },
		{ defaults: { ruleKey: "absent" } },
		{ members: [{ participantId: other.participantId, value: 1 }] },
	]) {
		expect(
			(
				await changeSplitPreset(admin, { action: "create", input: { ...input, ...overrides } }, db)
			).unwrap(),
		).toBeNull();
	}
	const saved = (
		await changeSplitPreset(
			admin,
			{ action: "create", input: { ...input, defaults: { ruleKey: "water" } } },
			db,
		)
	).unwrap()!;
	expect((await readPresetCatalog(other, db)).unwrap().presets).toEqual([]);
	expect(
		(await readPresetCatalog({ ...other, userId: member.userId }, db)).unwrap().people,
	).toEqual([]);
	expect((await changeSplitPreset(other, { action: "delete", ...saved }, db)).unwrap()).toBeNull();
	expect((await readPresetCatalog(member, db)).unwrap().rules[0].ruleKey).toBe("water");
	await db
		.prepare("UPDATE participants SET role='admin' WHERE id=?")
		.bind(member.participantId)
		.run();
	await db
		.prepare("UPDATE participants SET role='member' WHERE id=?")
		.bind(admin.participantId)
		.run();
	expect((await changeSplitPreset(admin, { action: "delete", ...saved }, db)).unwrap()).toBeNull();
});

it("makes unavailable people explicit and blocks their reuse", async () => {
	await migrate();
	const saved = (await changeSplitPreset(admin, { action: "create", input }, db)).unwrap()!;
	await db
		.prepare("UPDATE app_users SET disabled_at='2026-12-01' WHERE id=?")
		.bind(member.userId)
		.run();
	const catalog = (await readPresetCatalog(admin, db)).unwrap();
	expect(() => allocateSplitPreset(catalog.presets[0], 100, catalog.people)).toThrow(/Camila/);
	expect((await readPresetCatalog(member, db)).unwrap().presets).toEqual([]);
	expect(
		(await changeSplitPreset(admin, { action: "update", ...saved, input }, db)).unwrap(),
	).toBeNull();
	await db.prepare("UPDATE participants SET active=0 WHERE id=?").bind(member.participantId).run();
	expect((await readPresetCatalog(admin, db)).unwrap().people).toContainEqual({
		id: member.participantId,
		name: "Camila",
		active: false,
	});
});

it("serializes competing defaults, retries and concurrent versioned changes", async () => {
	await migrate();
	const create = { action: "create", input } as const;
	const saved = (await changeSplitPreset(admin, create, db)).unwrap()!;
	expect((await changeSplitPreset(admin, create, db)).unwrap()).toBeNull();
	for (const defaults of [{ kindId: "kind-water" }, { merchantName: "café" }])
		expect(
			(
				await changeSplitPreset(
					admin,
					{ action: "create", input: { ...input, name: "Otra", defaults } },
					db,
				)
			).unwrap(),
		).toBeNull();
	const edits = await Promise.all(
		["Una", "Dos"].map((name) =>
			changeSplitPreset(admin, { action: "update", ...saved, input: { ...input, name } }, db),
		),
	);
	expect(edits.map((result) => result.unwrap()).filter(Boolean)).toEqual([
		{ id: saved.id, version: 2 },
	]);
	expect((await changeSplitPreset(admin, { action: "delete", ...saved }, db)).unwrap()).toBeNull();
});
