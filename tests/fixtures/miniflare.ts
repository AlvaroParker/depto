import { readFile } from "node:fs/promises";
import path from "node:path";
import { Miniflare } from "miniflare";
import { TEST_HOUSEHOLD_ID } from "./constants";
import { insertTestHousehold } from "./households";

export interface TestBindings {
	database: D1Database;
	dispose: () => Promise<void>;
	receipts: R2Bucket;
}

export async function applyMigrations(database: D1Database, migrations: string[]): Promise<void> {
	for (const migration of migrations) {
		const sql = await readFile(path.join(process.cwd(), "migrations", migration), "utf8");
		const statements = sql
			.split(migration === "0001_initial.sql" ? ";" : /;\s*\n\s*\n/)
			.map((statement) => statement.trim().replace(/;$/, ""))
			.filter(Boolean)
			.map((statement) => database.prepare(statement));
		await database.batch(statements);
	}
}

export async function createUnmigratedTestBindings(): Promise<TestBindings> {
	const miniflare = new Miniflare({
		compatibilityDate: "2026-07-09",
		d1Databases: { DB: crypto.randomUUID() },
		modules: true,
		r2Buckets: { RECEIPTS: crypto.randomUUID() },
		script: "export default { fetch() { return new Response('ok'); } }",
	});
	const database = await miniflare.getD1Database("DB");
	return {
		database,
		dispose: () => miniflare.dispose(),
		receipts: (await miniflare.getR2Bucket("RECEIPTS")) as unknown as R2Bucket,
	};
}

export async function createTestBindings(): Promise<TestBindings> {
	const bindings = await createUnmigratedTestBindings();
	await applyMigrations(bindings.database, [
		"0001_initial.sql",
		"0003_add_user_roles.sql",
		"0004_link_users_and_participants.sql",
		"0005_add_expense_kinds.sql",
		"0006_add_payment_proofs.sql",
		"0007_add_participant_emails.sql",
		"0008_add_expense_split_modes.sql",
		"0009_add_household_information.sql",
		"0010_add_oauth_mcp.sql",
		"0011_allow_shared_payment_proof_objects.sql",
		"0012_add_participant_bank_accounts.sql",
		"0013_add_user_telegram_ids.sql",
		"0014_add_telegram_privacy_notice_version.sql",
		"0015_oauth_client_scopes.sql",
		"0016_oauth_maintenance_indexes.sql",
		"0017_itemized_expenses.sql",
		"0018_expense_versions.sql",
		"0019_receipt_identity.sql",
		"0020_exact_reimbursements.sql",
		"0021_expense_history.sql",
		"0022_recurring_expectations.sql",
		"0023_household_memberships.sql",
	]);
	await insertTestHousehold(bindings.database, TEST_HOUSEHOLD_ID, "Casa de prueba", "");
	await bindings.database.batch(
		[
			["participant_alvaro", "Alvaro", "alvaro", 1],
			["participant_camila", "Camila", "camila", 2],
			["participant_trinidad", "Trinidad", "trinidad", 3],
		].map(([id, name, slug, sortOrder]) =>
			bindings.database
				.prepare(
					"INSERT INTO participants (id, name, slug, sort_order, active, created_at, updated_at, household_id) VALUES (?, ?, ?, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)",
				)
				.bind(id, name, slug, sortOrder, TEST_HOUSEHOLD_ID),
		),
	);
	return bindings;
}
