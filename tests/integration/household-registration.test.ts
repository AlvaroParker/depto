import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { auth } from "@/auth";
import { POST as registerRoute } from "@/app/api/register/route";
import { DEFAULT_EXPENSE_KINDS } from "@/lib/const/expense-kinds";
import { registerHousehold } from "@/lib/db/household-registration";
import { createHouseholdInvitation, listHouseholdMembers } from "@/lib/db/households";
import { createOAuthCredential, sha256Base64Url } from "@/lib/oauth/crypto";
import { insertTestUser } from "../fixtures/households";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	mode: undefined as string | undefined,
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db/bindings", async () => {
	const { parseRegistrationMode } = await import("@/lib/const/registration");
	return {
		getBindings: () => ({ DB: state.database }),
		getDatabase: () => state.database,
		getRegistrationMode: () => parseRegistrationMode(state.mode),
	};
});

const PASSWORD = "clave-ficticia-segura";

function person(username: string) {
	return {
		displayName: `Persona ${username}`,
		email: `${username}@example.com`,
		householdName: `Casa de ${username}`,
		password: PASSWORD,
		passwordConfirmation: PASSWORD,
		username,
	};
}

describe("household registration without an account", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.mode = "invite_only";
		(auth as unknown as Mock).mockResolvedValue(null);
		await insertTestUser(database, {
			displayName: "Ana",
			email: "ana@example.com",
			id: "ana",
			participantId: "participant_alvaro",
			role: "admin",
		});
	});

	afterEach(async () => {
		await bindings.dispose();
	});

	function post(body: unknown, headers: Record<string, string> = {}) {
		return registerRoute(
			new Request("https://expenses.example/api/register", {
				body: JSON.stringify(body),
				headers: { "cf-connecting-ip": "203.0.113.10", ...headers },
				method: "POST",
			}),
		);
	}

	async function issueLink(expiresAt = "2999-01-01T00:00:00.000Z") {
		const token = createOAuthCredential();
		await database
			.prepare(
				`INSERT INTO household_creation_invitations (id, token_hash, created_at, expires_at)
				 VALUES (?, ?, '2026-01-01T00:00:00.000Z', ?)`,
			)
			.bind(crypto.randomUUID(), await sha256Base64Url(token), expiresAt)
			.run();
		return token;
	}

	async function revokeLink(token: string) {
		await database
			.prepare("UPDATE household_creation_invitations SET revoked_at = ? WHERE token_hash = ?")
			.bind(new Date().toISOString(), await sha256Base64Url(token))
			.run();
	}

	/** Everything a registration may leave behind, so partial writes show up as a difference. */
	async function totals() {
		return database
			.prepare(
				`SELECT
				   (SELECT COUNT(*) FROM app_users) AS accounts,
				   (SELECT COUNT(*) FROM households) AS households,
				   (SELECT COUNT(*) FROM participants WHERE user_id IS NOT NULL) AS members,
				   (SELECT COUNT(*) FROM expense_kinds) AS kinds,
				   (SELECT COUNT(*) FROM household_creation_invitations WHERE used_at IS NOT NULL) AS used`,
			)
			.first<Record<"accounts" | "households" | "kinds" | "members" | "used", number>>();
	}

	const ONE_HOUSEHOLD = {
		accounts: 1,
		households: 1,
		kinds: DEFAULT_EXPENSE_KINDS.length,
		members: 1,
		used: 0,
	};
	const AFTER_CREATION = {
		accounts: 2,
		households: 2,
		kinds: DEFAULT_EXPENSE_KINDS.length * 2,
		members: 2,
		used: 1,
	};

	it("keeps private, absent and invalid modes closed even with a valid link", async () => {
		const token = await issueLink();
		for (const mode of [undefined, "", "private", "PUBLIC", "invite-only"]) {
			state.mode = mode;
			expect((await post({ ...person("berta"), token })).status).toBe(403);
			expect((await post(person("berta"))).status).toBe(403);
		}
		expect(await totals()).toEqual(ONE_HOUSEHOLD);
	});

	it("turns one link into a participating admin with their own household and categories", async () => {
		expect((await post(person("berta"))).status).toBe(403);
		expect(await totals()).toEqual(ONE_HOUSEHOLD);

		const token = await issueLink();
		const created = await post({ ...person("berta"), token });
		expect(created.status).toBe(201);
		const { householdId } = (await created.json()) as { householdId: string };
		expect(created.headers.get("set-cookie")).toContain(householdId);
		expect((await listHouseholdMembers(householdId, database)).unwrap()).toMatchObject([
			{ displayName: "Persona berta", email: "berta@example.com", role: "admin" },
		]);
		const kinds = await database
			.prepare("SELECT name FROM expense_kinds WHERE household_id = ? ORDER BY sort_order")
			.bind(householdId)
			.all<{ name: string }>();
		expect(kinds.results.map(({ name }) => name)).toEqual(
			DEFAULT_EXPENSE_KINDS.map(({ name }) => name),
		);
		expect(await totals()).toEqual(AFTER_CREATION);

		expect((await post({ ...person("carla"), token })).status).toBe(410);
		expect(await totals()).toEqual(AFTER_CREATION);
	});

	it("lets only one of two simultaneous registrations use a link", async () => {
		const token = await issueLink();
		const outcomes = await Promise.all(
			["berta", "carla"].map((name) => registerHousehold(person(name), token, database)),
		);
		expect(outcomes.map((outcome) => outcome.unwrap().kind).sort()).toEqual([
			"created",
			"invalid_invitation",
		]);
		expect(await totals()).toEqual(AFTER_CREATION);
	});

	it("creates one account when the same person submits twice, and keeps the spare link", async () => {
		const tokens = [await issueLink(), await issueLink()];
		const outcomes = await Promise.all(
			tokens.map((token) => registerHousehold(person("berta"), token, database)),
		);
		expect(outcomes.map((outcome) => outcome.unwrap().kind).sort()).toEqual([
			"created",
			"username_taken",
		]);
		expect(await totals()).toEqual(AFTER_CREATION);
	});

	it("leaves nothing behind when the link is revoked while the form is being processed", async () => {
		const token = await issueLink();
		const racing = new Proxy(database, {
			get(target, property) {
				if (property === "batch") {
					return async (statements: D1PreparedStatement[]) => {
						await revokeLink(token);
						return target.batch(statements);
					};
				}
				const value: unknown = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const outcome = await registerHousehold(person("berta"), token, racing);
		expect(outcome.unwrap()).toEqual({ kind: "invalid_invitation" });
		expect(await totals()).toEqual(ONE_HOUSEHOLD);
	});

	it("refuses unusable links without revealing existing accounts", async () => {
		const revoked = await issueLink();
		await revokeLink(revoked);
		const toJoin = (
			await createHouseholdInvitation(TEST_HOUSEHOLD_ID, "ana", "admin", database)
		).unwrap()!;
		const refusals = new Set<string>();
		for (const token of [
			revoked,
			await issueLink("2026-01-02T00:00:00.000Z"),
			createOAuthCredential(),
			toJoin.token,
		]) {
			const response = await post({ ...person("ana"), token });
			expect(response.status).toBe(410);
			refusals.add(await response.text());
		}
		expect(refusals.size).toBe(1);
		expect(await totals()).toEqual(ONE_HOUSEHOLD);

		// A valid link reports the conflict and stays available for another attempt.
		const token = await issueLink();
		const taken = await post({ ...person("berta"), email: "ANA@example.com", token });
		expect(taken.status).toBe(409);
		expect(await taken.json()).toMatchObject({ errors: { email: [expect.any(String)] } });
		expect(await totals()).toEqual(ONE_HOUSEHOLD);
	});

	it("opens self-service only in public mode, with a limit per connection", async () => {
		state.mode = "public";
		expect((await post(person("berta"))).status).toBe(201);
		// A link that does not work is not silently ignored.
		expect((await post({ ...person("carla"), token: createOAuthCredential() })).status).toBe(410);
		for (let attempt = 3; attempt <= 10; attempt += 1) {
			expect((await post(person("berta"))).status).toBe(409);
		}
		const limited = await post(person("carla"));
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("3600");
		expect((await post(person("carla"), { "cf-connecting-ip": "203.0.113.11" })).status).toBe(201);
	});

	it("does not give a second account to someone signed in or replace first-run setup", async () => {
		state.mode = "public";
		(auth as unknown as Mock).mockResolvedValue({ user: { id: "ana", username: "ana" } });
		expect((await post(person("berta"))).status).toBe(409);
		expect((await post(person("berta"), { origin: "https://evil.example" })).status).toBe(400);
		expect(await totals()).toEqual(ONE_HOUSEHOLD);

		(auth as unknown as Mock).mockResolvedValue(null);
		const empty = await createTestBindings();
		state.database = empty.database;
		try {
			const response = await post(person("berta"));
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ code: "SETUP_REQUIRED" });
		} finally {
			await empty.dispose();
		}
	});
});
