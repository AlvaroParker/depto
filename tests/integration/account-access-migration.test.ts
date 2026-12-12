import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findAppUserById } from "@/lib/db/users";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import {
	applyMigrations,
	createUnmigratedTestBindings,
	type TestBindings,
} from "../fixtures/miniflare";

const T = "2026-06-01T10:00:00.000Z";
const PRESERVED_TABLES = [
	"app_users",
	"participants",
	"households",
	"oauth_clients",
	"oauth_grants",
	"oauth_access_tokens",
	"household_invitations",
	"login_attempts",
	"expenses",
	"expense_shares",
];

describe("migration 0027 on an installation in use", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createUnmigratedTestBindings();
		database = bindings.database;
		const files = (await readdir(path.join(process.cwd(), "migrations")))
			.filter((file) => file.endsWith(".sql") && file < "0024")
			.sort();
		await applyMigrations(database, files);
		await insertTestHousehold(database, "home", "Casa", "");
		for (const [id, email, disabledAt] of [
			["ana", "ana@example.com", null],
			["sin-correo", null, null],
			["cerrada", "cerrada@example.com", T],
		] as const) {
			await insertTestUser(database, {
				disabledAt,
				email,
				householdId: "home",
				id,
				participantId: `p-${id}`,
				role: "admin",
			});
		}
		await database.batch([
			database
				.prepare(
					`INSERT INTO oauth_clients (id, name, redirect_uris_json, grant_types_json, response_types_json,
					   token_endpoint_auth_method, created_at, updated_at)
					 VALUES ('client', 'Agente', '[]', '[]', '[]', 'none', ?1, ?1)`,
				)
				.bind(T),
			database
				.prepare(
					`INSERT INTO oauth_grants (id, client_id, user_id, resource, scopes, created_at, updated_at, household_id)
					 VALUES ('grant', 'client', 'ana', 'https://expenses.example', 'expenses:read', ?1, ?1, 'home')`,
				)
				.bind(T),
			database
				.prepare(
					`INSERT INTO oauth_access_tokens (id, token_hash, grant_id, client_id, user_id, resource, scopes, created_at, expires_at)
					 VALUES ('token', 'hash', 'grant', 'client', 'ana', 'https://expenses.example', 'expenses:read', ?1, ?1)`,
				)
				.bind(T),
			database
				.prepare(
					`INSERT INTO household_invitations (id, household_id, token_hash, created_by_user_id, created_at, expires_at)
					 VALUES ('invite', 'home', 'invite-hash', 'ana', ?1, ?1)`,
				)
				.bind(T),
			database
				.prepare(
					`INSERT INTO expenses (id, name, amount_minor, expense_date, paid_by_participant_id, created_by_user_id,
					   created_at, updated_at, kind_id, household_id)
					 VALUES ('expense', 'Pan', 2000, '2026-06-01', 'p-ana', 'ana', ?1, ?1, 'kind-other', 'home')`,
				)
				.bind(T),
			database
				.prepare(
					`INSERT INTO expense_shares (id, expense_id, participant_id, share_amount_minor, status, created_at, updated_at)
					 VALUES ('share', 'expense', 'p-ana', 2000, 'settled', ?1, ?1)`,
				)
				.bind(T),
		]);
	});

	afterEach(() => bindings.dispose());

	async function snapshot() {
		const rows: Record<string, unknown[]> = {};
		for (const table of PRESERVED_TABLES) {
			rows[table] = (await database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results;
		}
		return rows;
	}

	it("keeps every existing record and verifies nobody", async () => {
		const before = await snapshot();
		await applyMigrations(database, ["0027_account_access.sql"]);
		const after = await snapshot();
		before.app_users = before.app_users.map((row) => ({
			...(row as object),
			email_verified_at: null,
			verified_email: null,
		}));
		expect(after).toEqual(before);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
		for (const id of ["ana", "sin-correo", "cerrada"]) {
			expect((await findAppUserById(id, database)).unwrap()?.emailVerified).toBe(false);
		}
	});

	it("lets the previous release keep writing, without carrying a verification to a new address", async () => {
		await applyMigrations(database, ["0027_account_access.sql"]);
		await database
			.prepare(
				"UPDATE app_users SET verified_email = email, email_verified_at = ? WHERE id = 'ana'",
			)
			.bind(T)
			.run();
		expect((await findAppUserById("ana", database)).unwrap()?.emailVerified).toBe(true);

		// The previous release's profile write. It relies on exactly one changed row.
		const updated = await database
			.prepare(
				`UPDATE app_users SET username = ?, display_name = ?, email = ?, updated_at = ?
				 WHERE id = ? AND disabled_at IS NULL`,
			)
			.bind("ana", "Ana", "otra@example.com", T, "ana")
			.run();
		expect(updated.meta.changes).toBe(1);
		expect((await findAppUserById("ana", database)).unwrap()).toMatchObject({
			email: "otra@example.com",
			emailVerified: false,
		});
	});
});
