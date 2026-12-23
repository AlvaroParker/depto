import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpense, createExpenseIdempotently, findExpenseById } from "@/lib/db/expenses";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { findAccessTokenPrincipal } from "@/lib/db/oauth";
import {
	acceptInvitation,
	bootstrapInstallation,
	createHouseholdInvitation,
	listActiveMemberships,
} from "@/lib/db/households";
import { authenticateCredentials } from "@/lib/auth/authenticate";
import {
	createDraftForActor,
	publishDraftForActor,
	saveDraftForActor,
} from "@/lib/services/expense-drafts";
import type { SessionActor } from "@/lib/types/actor";
import { hashPassword } from "@/lib/util/password";
import {
	applyMigrations,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const INITIAL = "household-initial";
const T = "2026-06-01T10:00:00.000Z";
const ORIGIN = "https://expenses.example";
const TOKEN_HASH = "legacy-access-token-hash";

async function legacyMigrations(): Promise<string[]> {
	return (await migrationFiles()).filter((file) => file < "0023");
}

/** Applies everything after 0023, as an upgrade does before the current application runs. */
async function finishUpgrade(database: D1Database): Promise<void> {
	await applyMigrations(
		database,
		(await migrationFiles()).filter((file) => file > "0023_household_memberships.sql"),
	);
}

/**
 * Seeds the shape of a real pre-household installation: one root, one deployment admin, regular
 * users (one disabled, one sharing the root's display name), a historical participant without an
 * account, an itemized expense with a partially reimbursed share, files, a rule, a connected agent,
 * and retry records for both an expense and a reimbursement.
 */
async function seedLegacyInstallation(database: D1Database, passwordHash: string) {
	const user = (
		id: string,
		name: string,
		role: string,
		participant: string | null,
		disabled = false,
	) =>
		database
			.prepare(
				`INSERT INTO app_users (id, username, password_hash, display_name, participant_id, role, created_at, updated_at, disabled_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(id, id, passwordHash, name, participant, role, T, T, disabled ? T : null);
	const participant = (id: string, name: string, order: number, email: string | null) =>
		database
			.prepare(
				`INSERT INTO participants (id, name, slug, sort_order, active, created_at, updated_at, email)
				 VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
			)
			.bind(id, name, id, order, T, T, email);
	const itemization = JSON.stringify({
		items: [
			{
				discountMinor: 0,
				finalAmountMinor: 9000,
				id: "line-1",
				label: "Despensa",
				netAmountMinor: 9000,
				participantIds: ["p-ana", "p-beto", "p-old"],
				shareAllocations: [
					{ participantId: "p-ana", shareAmountMinor: 3000 },
					{ participantId: "p-beto", shareAmountMinor: 3000 },
					{ participantId: "p-old", shareAmountMinor: 3000 },
				],
			},
		],
		participantIds: ["p-ana", "p-beto", "p-old"],
	});
	await database.batch([
		participant("p-ana", "Ana", 1, "ana@example.com"),
		participant("p-beto", "Beto", 2, "beto@example.com"),
		participant("p-old", "Histórico", 3, "historico@example.com"),
		// A real category can be named like a seeded category's ID.
		database
			.prepare(
				`INSERT INTO expense_kinds (id, name, icon_key, sort_order, created_at, updated_at)
				 VALUES ('custom-kind', 'kind-rent', 'other', 99, ?, ?)`,
			)
			.bind(T, T),
		user("root", "Ana", "root", null),
		user("boss", "Jefa", "admin", null),
		user("ana", "Ana", "user", "p-ana"),
		user("beto", "Beto", "user", "p-beto", true),
		database
			.prepare(
				`INSERT INTO expenses (id, name, amount_minor, currency, expense_date, paid_by_participant_id, created_by_user_id,
				 created_at, updated_at, kind_id, split_mode, itemization, receipt_object_key, receipt_filename, receipt_content_type, receipt_size_bytes)
				 VALUES ('legacy-expense', 'Supermercado', 9000, 'CLP', '2026-05-30', 'p-ana', 'ana', ?, ?, 'kind-groceries', 'custom', ?,
				 'receipts/legacy.png', 'boleta.png', 'image/png', 3)`,
			)
			.bind(T, T, itemization),
		database
			.prepare(
				`INSERT INTO expense_shares (id, expense_id, participant_id, share_amount_minor, status, paid_to_participant_id, paid_at, marked_by_user_id, created_at, updated_at)
				 VALUES ('share-ana', 'legacy-expense', 'p-ana', 3000, 'settled', NULL, NULL, NULL, ?1, ?1),
				        ('share-beto', 'legacy-expense', 'p-beto', 3000, 'pending', 'p-ana', NULL, NULL, ?1, ?1),
				        ('share-old', 'legacy-expense', 'p-old', 3000, 'paid', 'p-ana', ?1, 'ana', ?1, ?1)`,
			)
			.bind(T),
		database
			.prepare(
				`INSERT INTO expense_share_payment_proofs (share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
				 VALUES ('share-old', 'proofs/old.png', 'transferencia.png', 'image/png', 3, 'ana', ?)`,
			)
			.bind(T),
		// Beto paid 1000 of his 3000 before the migration.
		database
			.prepare(
				`INSERT INTO reimbursements (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor, remaining_minor, created_at)
				 VALUES ('legacy-payment', 'beto', 'p-beto', 'p-ana', 'pay-key', 'pay-hash', 1000, 1000, 2000, ?)`,
			)
			.bind(T),
		database.prepare(
			`INSERT INTO reimbursement_allocations (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor)
			 VALUES ('legacy-payment', 'legacy-expense', 'share-beto', 1000, 2000)`,
		),
		database.prepare("UPDATE expense_shares SET partial_paid_minor = 1000 WHERE id = 'share-beto'"),
		database
			.prepare(
				`INSERT INTO expense_expectations (id, label, start_month, interval_months, kind_id, payer_id, enabled, updated_by_user_id, updated_at)
				 VALUES ('groceries-rule', 'Supermercado', '2026-01', 1, 'kind-groceries', 'p-ana', 1, 'ana', ?)`,
			)
			.bind(T),
		database
			.prepare(
				`INSERT INTO household_information_items (id, title, icon_key, sort_order, created_by_user_id, updated_by_user_id, created_at, updated_at)
				 VALUES ('wifi', 'Wifi', 'internet', 1, 'boss', 'boss', ?, ?)`,
			)
			.bind(T, T),
		database
			.prepare(
				`INSERT INTO oauth_clients (id, name, redirect_uris_json, grant_types_json, response_types_json, token_endpoint_auth_method, created_at, updated_at)
				 VALUES ('agent', 'Agente', '["https://client.example/cb"]', '["authorization_code"]', '["code"]', 'none', ?, ?)`,
			)
			.bind(T, T),
		database
			.prepare(
				`INSERT INTO oauth_grants (id, client_id, user_id, resource, scopes, created_at, updated_at)
				 VALUES ('grant-ana', 'agent', 'ana', ?, 'expenses:read expenses:write', ?, ?),
				        ('grant-beto', 'agent', 'beto', ?, 'expenses:read', ?, ?)`,
			)
			.bind(ORIGIN, T, T, ORIGIN, T, T),
		database
			.prepare(
				`INSERT INTO oauth_access_tokens (id, token_hash, grant_id, client_id, user_id, resource, scopes, created_at, expires_at)
				 VALUES ('token-ana', ?, 'grant-ana', 'agent', 'ana', ?, 'expenses:read expenses:write', ?, '2099-01-01T00:00:00.000Z')`,
			)
			.bind(TOKEN_HASH, ORIGIN, T),
		database
			.prepare(
				`INSERT INTO mcp_idempotency_records (id, user_id, tool_name, idempotency_key, request_hash, expense_id, created_at, expires_at)
				 VALUES ('retry-1', 'ana', 'create_expense', 'expense-key', 'expense-hash', 'legacy-expense', ?, '2099-01-01T00:00:00.000Z')`,
			)
			.bind(T),
	]);
}

interface Snapshot {
	allocations: unknown[];
	expense: unknown;
	historyCount: number;
	proofs: unknown[];
	shares: unknown[];
}

async function snapshot(database: D1Database): Promise<Snapshot> {
	const [expense, shares, allocations, proofs, history] = await database.batch([
		database.prepare(
			`SELECT id, name, amount_minor, paid_by_participant_id, kind_id, itemization, receipt_object_key,
			 receipt_filename, created_by_user_id, created_at, version FROM expenses ORDER BY id`,
		),
		database.prepare(
			`SELECT id, expense_id, participant_id, share_amount_minor, status, paid_to_participant_id,
			 reimbursed_minor, remaining_minor FROM expense_shares ORDER BY id`,
		),
		database.prepare(
			"SELECT * FROM reimbursement_allocations ORDER BY reimbursement_id, expense_id",
		),
		database.prepare("SELECT * FROM expense_share_payment_proofs ORDER BY share_id"),
		database.prepare("SELECT COUNT(*) AS total FROM expense_history"),
	]);
	return {
		allocations: allocations.results,
		expense: expense.results,
		historyCount: (history.results[0] as { total: number }).total,
		proofs: proofs.results,
		shares: shares.results,
	};
}

describe("household migrations from a legacy installation", () => {
	let bindings: TestBindings;
	let database: D1Database;
	let before: Snapshot;

	beforeEach(async () => {
		bindings = await createUnmigratedTestBindings();
		database = bindings.database;
		await applyMigrations(database, await legacyMigrations());
		await seedLegacyInstallation(database, await hashPassword("una-clave-muy-segura"));
		before = await snapshot(database);
		await applyMigrations(database, ["0023_household_memberships.sql"]);
	});

	afterEach(async () => bindings.dispose());

	it("retires a populated Telegram link in 0024 without changing accounts or the ledger", async () => {
		await database
			.prepare(
				"UPDATE app_users SET telegram_user_id = '12345', telegram_privacy_notice_version = 1 WHERE id = 'ana'",
			)
			.run();
		const accounts = async () =>
			(await database.prepare("SELECT * FROM app_users ORDER BY id").all()).results;
		const expected = await accounts();
		for (const account of expected) {
			delete account.telegram_user_id;
			delete account.telegram_privacy_notice_version;
		}
		const principal = (await findAccessTokenPrincipal(TOKEN_HASH, ORIGIN, database)).unwrap();

		await applyMigrations(database, ["0024_retire_telegram.sql"]);

		expect(await accounts()).toEqual(expected);
		expect(await snapshot(database)).toEqual(before);
		expect((await findAccessTokenPrincipal(TOKEN_HASH, ORIGIN, database)).unwrap()).toEqual(
			principal,
		);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
	});

	it("adds the transfer ledger in 0030 without changing balances, allocations, or history", async () => {
		// One payment that was recorded and one that was later reversed, as an older Worker left them.
		await database.batch([
			database
				.prepare(
					`INSERT INTO reimbursements (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor, remaining_minor, created_at, household_id, proof_key, proof_filename, proof_type, proof_size)
					 VALUES ('reversed-payment', 'beto', 'p-beto', 'p-ana', 'reversed-key', 'h', 500, 500, 0, ?, ?, 'proofs/exact.png', 'pago.png', 'image/png', 3)`,
				)
				.bind(T, INITIAL),
			database
				.prepare(
					`INSERT INTO reimbursement_allocations (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, reversed_at, reversed_by_user_id)
					 VALUES ('reversed-payment', 'legacy-expense', 'share-beto', 500, 0, ?, 'beto')`,
				)
				.bind(T),
		]);
		await applyMigrations(database, [
			"0024_retire_telegram.sql",
			"0029_reimbursement_application_date.sql",
		]);
		before = await snapshot(database);

		await applyMigrations(database, [
			"0030_reimbursement_ledger.sql",
			"0031_payment_decisions.sql",
			"0032_debt_offsets.sql",
			"0033_settlement_redirects.sql",
			"0034_household_departures.sql",
		]);

		// The historical participant's paid share is the only one that had no transfer.
		const rebuilt = await database
			.prepare("SELECT id FROM reimbursements WHERE evidence <> 'recorded'")
			.all<{ id: string }>();
		expect(rebuilt.results).toHaveLength(1);
		const [{ id: rebuiltId }] = rebuilt.results;
		const after = await snapshot(database);
		expect({ ...after, allocations: [] }).toEqual({ ...before, allocations: [] });
		expect(after.allocations).toHaveLength(before.allocations.length + 1);
		expect(after.allocations).toEqual(
			expect.arrayContaining(
				before.allocations.map((allocation) => expect.objectContaining(allocation as object)),
			),
		);
		const totals = await database
			.prepare(
				"SELECT reimbursement_id, applied_minor, unapplied_minor FROM reimbursement_totals ORDER BY applied_minor",
			)
			.all();
		expect(totals.results).toEqual([
			{ applied_minor: 0, reimbursement_id: "reversed-payment", unapplied_minor: 500 },
			{ applied_minor: 1000, reimbursement_id: "legacy-payment", unapplied_minor: 0 },
			{ applied_minor: 3000, reimbursement_id: rebuiltId, unapplied_minor: 0 },
		]);
		const proofs = await database
			.prepare("SELECT object_key, reimbursement_id FROM reimbursement_proofs ORDER BY object_key")
			.all();
		expect(proofs.results).toEqual([
			{ object_key: "proofs/exact.png", reimbursement_id: "reversed-payment" },
			{ object_key: "proofs/old.png", reimbursement_id: rebuiltId },
		]);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
	});

	it("preserves expenses, shares, balances, allocations, files, and audit history", async () => {
		expect(await snapshot(database)).toEqual(before);
		await finishUpgrade(database);
		// Ana is still owed the 2000 that Beto has not repaid; the disabled account keeps its debt.
		const anaBalance = await getDashboardSummary({
			currentParticipantId: "p-ana",
			database,
			householdId: INITIAL,
		});
		expect(anaBalance.unwrap()).toMatchObject({
			amountDueToMeMinor: 2000,
			debtsByParticipant: [{ amountDueToMeMinor: 2000, participant: { id: "p-beto" } }],
		});
		const expense = await findExpenseById(INITIAL, "legacy-expense", database);
		expect(expense.unwrap()).toMatchObject({
			itemization: { items: [{ id: "line-1" }] },
			// The historical participant's paid share gets its transfer from the backfill.
			reimbursements: expect.arrayContaining([
				expect.objectContaining({ amountMinor: 1000, evidence: "recorded", id: "legacy-payment" }),
				expect.objectContaining({
					amountMinor: 3000,
					debtorId: "p-old",
					evidence: "reconstructed",
				}),
			]),
			shares: expect.arrayContaining([
				expect.objectContaining({ id: "share-beto", reimbursedMinor: 1000, remainingMinor: 2000 }),
				expect.objectContaining({ id: "share-old", paymentProof: expect.anything() }),
			]),
		});
	});

	it("adds drafts and split presets without changing history, then publishes after upgrade", async () => {
		await applyMigrations(
			database,
			(await migrationFiles()).filter((file) => file >= "0024" && file < "0027"),
		);
		await applyMigrations(database, ["0027_expense_drafts.sql"]);
		expect(await snapshot(database)).toEqual(before);
		await applyMigrations(database, ["0028_split_presets.sql"]);
		expect(await snapshot(database)).toEqual(before);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

		// The current Worker reads the ledger. Finish upgrading before exercising its draft APIs.
		await applyMigrations(
			database,
			(await migrationFiles()).filter((file) => file > "0028_split_presets.sql"),
		);
		const upgraded = await snapshot(database);
		const ana: SessionActor = {
			displayName: "Ana",
			householdId: INITIAL,
			householdRole: "admin",
			participantId: "p-ana",
			source: "session",
			userId: "ana",
			username: "ana",
		};
		const created = await createDraftForActor(
			ana,
			{
				amountMinor: 6000,
				expenseDate: "2026-06-02",
				kindId: "kind-groceries",
				name: "Compra",
				paidByParticipantId: "p-ana",
				participantIds: ["p-ana", "p-old"],
			},
			undefined,
			{ database },
		);
		if (!("draft" in created)) throw new Error(`Draft fixture failed: ${created.kind}`);
		const services = {
			database,
			email: { appBaseUrl: ORIGIN, from: "" },
			receipts: bindings.receipts,
		};
		// Someone who only exists in past expenses can be named but not charged again.
		expect(await publishDraftForActor(ana, created.draft.id, 1, services)).toMatchObject({
			errors: { participantIds: [expect.stringContaining("Histórico")] },
			kind: "invalid",
		});
		await saveDraftForActor(ana, created.draft.id, { participantIds: ["p-ana"] }, 1, { database });
		expect(await snapshot(database)).toEqual(upgraded);
		expect(await publishDraftForActor(ana, created.draft.id, 2, services)).toMatchObject({
			expense: { amountMinor: 6000 },
			kind: "published",
		});
	});

	it("makes every account an admin, keeps disabled accounts disabled, and keeps logins distinct", async () => {
		const memberships = await database
			.prepare(
				`SELECT u.id, u.disabled_at, u.email, p.role, p.active, p.household_id, m.former_role,
				        p.id = COALESCE(m.former_participant_id, p.id) AS kept_participant,
				        EXISTS (SELECT 1 FROM expense_shares WHERE participant_id = p.id) AS has_history
				 FROM app_users u
				 JOIN participants p ON p.user_id = u.id
				 JOIN household_migration_accounts m ON m.user_id = u.id AND m.participant_id = p.id
				 ORDER BY u.id`,
			)
			.all<Record<string, unknown>>();
		const row = (id: string, overrides: Record<string, unknown>) => ({
			active: 1,
			disabled_at: null,
			email: null,
			has_history: 0,
			household_id: INITIAL,
			id,
			kept_participant: 1,
			role: "admin",
			...overrides,
		});
		expect(memberships.results).toEqual([
			row("ana", { email: "ana@example.com", former_role: "user", has_history: 1 }),
			row("beto", {
				active: 0,
				disabled_at: T,
				email: "beto@example.com",
				former_role: "user",
				has_history: 1,
			}),
			row("boss", { former_role: "admin" }),
			row("root", { former_role: "root" }),
		]);
		// The historical participant keeps its row and email but leaves the roster for new expenses.
		const historical = await database
			.prepare(
				"SELECT household_id, user_id, role, email, active FROM participants WHERE id = 'p-old'",
			)
			.first();
		expect(historical).toEqual({
			active: 0,
			email: "historico@example.com",
			household_id: INITIAL,
			role: null,
			user_id: null,
		});
		// A linked membership can never lose its role.
		await expect(
			database.prepare("UPDATE participants SET role = NULL WHERE id = 'p-ana'").run(),
		).rejects.toThrow(/CHECK constraint failed/);
		const custom = await database
			.prepare("SELECT name, household_id FROM expense_kinds WHERE id = 'custom-kind'")
			.first();
		expect(custom).toEqual({ household_id: INITIAL, name: "kind-rent" });
		// Bring the legacy database up to date before using the current sign-in code.
		await finishUpgrade(database);
		const disabledLogin = await authenticateCredentials({
			clientAddress: "203.0.113.1",
			database,
			password: "una-clave-muy-segura",
			username: "beto",
		});
		expect(disabledLogin.unwrap()).toBeNull();
	});

	it("lets former privileged accounts participate without inheriting anyone's history", async () => {
		await finishUpgrade(database);
		const rootParticipant = (await database
			.prepare("SELECT participant_id FROM household_migration_accounts WHERE user_id = 'root'")
			.first<string>("participant_id"))!;
		const rootSummary = await getDashboardSummary({
			currentParticipantId: rootParticipant,
			database,
			householdId: INITIAL,
		});
		expect(rootSummary.unwrap()).toMatchObject({
			amountDueToMeMinor: 0,
			amountOwedMinor: 0,
			recentExpenses: [],
		});
		const created = await createExpense(
			INITIAL,
			{
				amountMinor: 4000,
				currency: "CLP",
				expenseDate: "2026-06-02",
				kindId: "kind-food",
				name: "Pizza",
				paidByParticipantId: rootParticipant,
				participantIds: [rootParticipant, "p-ana"],
			},
			"root",
			database,
		);
		expect(
			created
				.unwrap()
				.shares.map((share) => share.participant.name)
				.sort(),
		).toEqual(["Ana", "Ana"]);
		const memberships = await listActiveMemberships("root", database);
		expect(memberships.unwrap()).toEqual([
			{
				householdId: INITIAL,
				householdName: "Casa",
				participantId: rootParticipant,
				role: "admin",
			},
		]);
	});

	it("binds connections and retry records to the initial household without widening them", async () => {
		await finishUpgrade(database);
		const principal = await findAccessTokenPrincipal(TOKEN_HASH, ORIGIN, database);
		expect(principal.unwrap()).toMatchObject({
			householdId: INITIAL,
			householdName: "Casa",
			householdRole: "admin",
			participantId: "p-ana",
			scopes: ["expenses:read", "expenses:write"],
		});
		// A connection of an account disabled before the upgrade cannot revive if it is re-enabled.
		const betoGrant = await database
			.prepare("SELECT revoked_at FROM oauth_grants WHERE id = 'grant-beto'")
			.first();
		expect(betoGrant).toEqual({ revoked_at: T });
		const replayed = await createExpenseIdempotently(
			{
				amountMinor: 1,
				currency: "CLP",
				expenseDate: "2026-06-02",
				kindId: "kind-food",
				name: "No debe crearse",
				paidByParticipantId: "p-ana",
				participantIds: ["p-ana"],
			},
			"ana",
			{
				householdId: INITIAL,
				idempotencyKey: "expense-key",
				requestHash: "expense-hash",
				toolName: "create_expense",
				userId: "ana",
			},
			database,
		);
		expect(replayed.unwrap()).toMatchObject({
			expense: { id: "legacy-expense" },
			kind: "replayed",
		});
		const retryPayment = () =>
			recordReimbursement(
				{ amountMinor: 1000, idempotencyKey: "pay-key", paidToParticipantId: "p-ana" },
				{ householdId: INITIAL, participantId: "p-beto", userId: "beto" },
				"pay-hash",
				null,
				database,
			);
		await expect(retryPayment()).rejects.toThrow("active_expense_actor");

		// A disabled account can retry its old payment only after regaining household access.
		await database.prepare("UPDATE app_users SET disabled_at = NULL WHERE id = 'beto'").run();
		const invitation = (
			await createHouseholdInvitation(INITIAL, "ana", "member", database)
		).unwrap()!;
		const joined = await acceptInvitation(
			invitation.token,
			{ id: "beto", displayName: "Beto" },
			database,
		);
		expect(joined.unwrap()).toMatchObject({
			kind: "joined",
			membership: { participantId: "p-beto" },
		});
		expect(await retryPayment()).toMatchObject({
			kind: "recorded",
			payment: { id: "legacy-payment", remainingMinor: 2000 },
			replayed: true,
		});
		const counts = await database
			.prepare(
				"SELECT (SELECT COUNT(*) FROM expenses) AS expenses, (SELECT COUNT(*) FROM reimbursements WHERE evidence = 'recorded') AS payments",
			)
			.first();
		expect(counts).toEqual({ expenses: 1, payments: 1 });
	});
});

describe("migration 0023 on an installation without accounts", () => {
	it("leaves an empty installation without a household or operator account", async () => {
		const empty = await createUnmigratedTestBindings();
		try {
			await applyMigrations(empty.database, [
				...(await legacyMigrations()),
				"0023_household_memberships.sql",
			]);
			const counts = await empty.database
				.prepare(
					"SELECT (SELECT COUNT(*) FROM households) AS households, (SELECT COUNT(*) FROM expense_kinds) AS kinds",
				)
				.first();
			expect(counts).toEqual({ households: 0, kinds: 0 });
		} finally {
			await empty.dispose();
		}
	});

	it("lets the first account adopt legacy data that never finished setup", async () => {
		const legacy = await createUnmigratedTestBindings();
		try {
			await applyMigrations(legacy.database, await legacyMigrations());
			await legacy.database
				.prepare(
					`INSERT INTO participants (id, name, slug, sort_order, active, created_at, updated_at)
					 VALUES ('seeded', 'Sembrado', 'seeded', 1, 1, ?, ?)`,
				)
				.bind(T, T)
				.run();
			await applyMigrations(legacy.database, ["0023_household_memberships.sql"]);
			const created = await bootstrapInstallation(
				{
					displayName: "Primera",
					email: "primera@example.com",
					householdName: "Casa adoptada",
					password: "una-clave-muy-segura",
					passwordConfirmation: "una-clave-muy-segura",
					username: "primera",
				},
				legacy.database,
			);
			expect(created.unwrap()).toMatchObject({ householdId: INITIAL, kind: "created" });
			const households = await legacy.database
				.prepare(
					"SELECT id, name, (SELECT COUNT(*) FROM expense_kinds WHERE household_id = households.id) AS kinds FROM households",
				)
				.all();
			expect(households.results).toEqual([{ id: INITIAL, kinds: 17, name: "Casa adoptada" }]);
		} finally {
			await legacy.dispose();
		}
	});
});
