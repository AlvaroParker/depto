import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { POST as requestRecovery } from "@/app/api/account/recovery/route";
import { POST as checkReset } from "@/app/api/account/reset-password/check/route";
import { POST as resetPassword } from "@/app/api/account/reset-password/route";
import { POST as verifyEmail } from "@/app/api/account/verify-email/route";
import { GET as participants } from "@/app/api/participants/route";
import { PUT as changeEmail } from "@/app/api/profile/email/route";
import { POST as sendVerification } from "@/app/api/profile/email/verification/route";
import { DELETE as endSession } from "@/app/api/profile/sessions/[id]/route";
import { DELETE as endOtherSessions } from "@/app/api/profile/sessions/route";
import { POST as decideConsent } from "@/app/oauth/authorize/decision/route";
import { auth } from "@/auth";
import { authenticateCredentials } from "@/lib/auth/authenticate";
import { accountSessionToken, accountSessionView } from "@/lib/auth/session-token";
import { ACCOUNT_LINK_HOURLY_LIMIT, RECOVERY_IDENTIFIER_LIMIT } from "@/lib/const/auth";
import {
	issueEmailVerificationLink,
	issuePasswordResetLink,
	resetPasswordWithLink,
	verifyEmailWithLink,
} from "@/lib/db/account-links";
import { cleanupAccountAccessRecords } from "@/lib/db/account-rate-limits";
import {
	listAccountSessions,
	resumeAccountSession,
	startAccountSession,
} from "@/lib/db/account-sessions";
import { recordFailedLogin } from "@/lib/db/login-attempts";
import { changeOwnPassword, findAppUserById } from "@/lib/db/users";
import { hashPassword } from "@/lib/util/password";
import { insertTestUser } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const state = vi.hoisted(() => ({
	background: [] as Array<Promise<unknown>>,
	database: undefined as D1Database | undefined,
	resendKey: "re_fixture",
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("next/server", async (original) => ({
	...(await original<typeof import("next/server")>()),
	after: (task: () => Promise<unknown>) => state.background.push(task()),
}));
vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({
		APP_BASE_URL: "https://expenses.example",
		DB: state.database,
		RESEND_API_KEY: state.resendKey,
		RESEND_FROM_EMAIL: "La cuenta <cuenta@expenses.example>",
	}),
	getDatabase: () => state.database,
}));

interface SentMail {
	idempotencyKey: string;
	subject: string;
	text: string;
	to: string[];
}

const PASSWORD = "clave-original-de-prueba";
const NEW_PASSWORD = "clave-nueva-de-prueba";
const POLICY = { idleHours: 8, rememberedDays: 30 };
const NOW = new Date("2026-07-09T12:00:00.000Z");
const hoursLater = (hours: number) => new Date(NOW.getTime() + hours * 60 * 60 * 1000);

describe("account access", () => {
	let bindings: TestBindings;
	let database: D1Database;
	let outbox: SentMail[];
	let resend: Mock<typeof fetch>;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.background = [];
		state.resendKey = "re_fixture";
		outbox = [];
		// Stands in for Resend. Nothing in this suite can reach the network.
		resend = vi.fn<typeof fetch>(async (url, init) => {
			expect(String(url)).toBe("https://api.resend.com/emails");
			const headers = new Headers(init?.headers);
			outbox.push({
				...(JSON.parse(String(init?.body)) as Omit<SentMail, "idempotencyKey">),
				idempotencyKey: headers.get("Idempotency-Key") ?? "",
			});
			return Response.json({ id: "fixture" });
		});
		vi.stubGlobal("fetch", resend);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const passwordHash = await hashPassword(PASSWORD);
		for (const [id, participantId, email, verified] of [
			["ana", "participant_alvaro", "ana@example.com", true],
			["bruno", "participant_camila", "bruno@example.com", false],
			["carla", "participant_trinidad", null, false],
		] as const) {
			await insertTestUser(database, { email, id, participantId, role: "admin" });
			await database
				.prepare("UPDATE app_users SET password_hash = ?, verified_email = ? WHERE id = ?")
				.bind(passwordHash, verified ? email : null, id)
				.run();
		}
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await bindings.dispose();
	});

	function request(body?: unknown, address = "192.0.2.1", headers: Record<string, string> = {}) {
		return new Request("https://expenses.example/api", {
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: { "cf-connecting-ip": address, "content-type": "application/json", ...headers },
			method: "POST",
		});
	}

	function actAs(id: string, sessionId = "") {
		(auth as unknown as Mock).mockResolvedValue({
			expires: "2099-01-01T00:00:00.000Z",
			sessionId,
			user: { displayName: id, id, username: id },
		});
	}

	async function recover(identifier: string, address?: string) {
		const response = await requestRecovery(request({ identifier }, address));
		await Promise.all(state.background.splice(0));
		return response;
	}

	const tokenIn = (mail: SentMail) => /#([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] ?? "";

	const start = async (userId: string, now = NOW, remembered = false, sessionVersion = 0) =>
		(
			await startAccountSession(
				{ deviceLabel: "Chrome en Windows", remembered, sessionVersion, userId },
				{ database, now, policy: POLICY },
			)
		).unwrap();

	const resume = async (sessionId: string, userId: string, now = NOW, policy = POLICY) =>
		(await resumeAccountSession(sessionId, userId, { database, now, policy })).unwrap();

	const signIn = async (username: string, password: string, address = "192.0.2.50") =>
		(
			await authenticateCredentials({ clientAddress: address, database, password, username })
		).unwrap();

	const resetToken = async (identifier = "ana", now?: Date) => {
		const issued = (await issuePasswordResetLink(identifier, database, now)).unwrap();
		if (issued.kind !== "issued") throw new Error(`No link: ${issued.kind}`);
		return issued.link.token;
	};

	it("requires a browser session for changes to email and devices", async () => {
		actAs("ana");
		const appRequest = () => request(undefined, undefined, { authorization: "Bearer fixture" });
		expect((await changeEmail(appRequest())).status).toBe(401);
		expect((await sendVerification(appRequest())).status).toBe(401);
		expect((await endOtherSessions(appRequest())).status).toBe(401);
		const params = Promise.resolve({ id: "device" });
		expect((await endSession(appRequest(), { params })).status).toBe(401);
	});

	describe("sessions", () => {
		it("requires a device record at upgrade and rejects its session on a legacy Worker", async () => {
			const legacy = { displayName: "Ana", sub: "ana", username: "ana" };
			expect(await accountSessionToken({ token: legacy })).toBeNull();
			const device = (await start("ana", new Date(), true))!;
			const current = await accountSessionToken({
				token: legacy,
				user: {
					...legacy,
					sessionId: device.id,
					tokenExpiresAt: device.tokenExpiresAt.getTime(),
				},
			});
			const resumed = await accountSessionToken({ token: current! });
			expect(resumed).toMatchObject({ remembered: true, sessionId: device.id });
			// A legacy Worker treats an omitted version as zero, a valid account version.
			expect(typeof (resumed!.sessionVersion ?? 0)).not.toBe("number");
		});

		it("keeps the device retryable but withholds the user during a failed session read", async () => {
			const device = (await start("ana", new Date(), true))!;
			const user = {
				id: "ana",
				displayName: "Ana",
				username: "ana",
				sessionId: device.id,
				tokenExpiresAt: device.tokenExpiresAt.getTime(),
			};
			const session = {
				expires: device.tokenExpiresAt.toISOString(),
				user,
				recoveryEmailVerified: true,
				remembered: true,
				sessionId: device.id,
			};
			const token = { ...user, sub: user.id };
			state.database = undefined;
			const unavailable = await accountSessionToken({ token });
			state.database = database;
			const view = accountSessionView({ token: unavailable!, session });
			expect(Object.assign({ user: unavailable }, view)).toStrictEqual({
				expires: session.expires,
				storageUnavailable: true,
				user: undefined,
			});
			(auth as unknown as Mock).mockResolvedValue(view);
			const detail = { params: Promise.resolve({ id: device.id }) };
			expect((await endSession(request(), detail)).status).toBe(503);
			expect((await participants(request())).status).toBe(503);
			const consent = (accept: string) =>
				decideConsent(
					request(undefined, undefined, { accept, origin: "https://expenses.example" }),
				);
			const browser = await consent("text/html");
			expect(browser.status).toBe(503);
			expect(await browser.text()).toContain("Vuelve a la página anterior");
			const client = await consent("application/json");
			expect(client.status).toBe(503);
			expect(await client.json()).toMatchObject({ error: "temporarily_unavailable" });
			const restored = await accountSessionToken({ token: unavailable! });
			expect(accountSessionView({ token: restored!, session }).user?.id).toBe("ana");
			actAs("ana", "another-device");
			expect((await participants(request())).status).toBe(200);
			expect((await endSession(request(), detail)).status).toBe(204);
			expect(await accountSessionToken({ token: unavailable! })).toBeNull();
		});

		it("ends ordinary sessions when idle or after a day, and remembered ones on a fixed date", async () => {
			const ordinary = await start("ana");
			const remembered = await start("ana", NOW, true);
			// Server-rendered pages can record activity without replacing the original cookie.
			expect(ordinary!.tokenExpiresAt).toEqual(hoursLater(24));
			expect(remembered!.tokenExpiresAt).toEqual(hoursLater(30 * 24));
			expect(await resume(ordinary!.id, "ana", hoursLater(7))).toMatchObject({ username: "ana" });
			// Activity at hour 7 moved the idle limit.
			expect(await resume(ordinary!.id, "ana", hoursLater(14))).not.toBeNull();
			expect(await resume(ordinary!.id, "ana", hoursLater(21))).not.toBeNull();
			expect(await resume(ordinary!.id, "ana", hoursLater(25))).toBeNull();
			const idle = await start("ana");
			expect(await resume(idle!.id, "ana", hoursLater(9))).toBeNull();

			expect(await resume(remembered!.id, "ana", hoursLater(29 * 24))).toMatchObject({
				remembered: true,
			});
			expect(await resume(remembered!.id, "ana", hoursLater(31 * 24))).toBeNull();
		});

		it("does not revive devices that expired under a shorter policy", async () => {
			const phone = (await start("ana", NOW, true))!;
			const tablet = (await start("ana", NOW, true))!;
			const now = hoursLater(8 * 24);
			const desktop = (await start("ana", now))!;
			const shorter = { idleHours: 8, rememberedDays: 7 };
			expect(await resume(phone.id, "ana", now, shorter)).toBeNull();
			expect(await resume(phone.id, "ana", now)).toBeNull();
			const visible = await listAccountSessions("ana", desktop.id, {
				database,
				now,
				policy: shorter,
			});
			expect(visible.unwrap().map(({ id }) => id)).toEqual([desktop.id]);
			// The tablet was only seen in the device list while the shorter policy applied.
			expect(await resume(tablet.id, "ana", hoursLater(9 * 24))).toBeNull();
		});

		it("lists and ends only the account's own sessions", async () => {
			const laptop = (await start("ana", new Date()))!;
			const phone = (await start("ana", new Date(), true))!;
			const tablet = (await start("ana", new Date()))!;
			const stranger = (await start("bruno", new Date()))!;
			const open = async (userId: string, current: string) =>
				(await listAccountSessions(userId, current, { database })).unwrap().map(({ id }) => id);

			expect((await open("ana", laptop.id))[0]).toBe(laptop.id);
			expect(await open("ana", laptop.id)).toHaveLength(3);

			actAs("bruno", stranger.id);
			const params = (id: string) => ({ params: Promise.resolve({ id }) });
			await endSession(request(), params(laptop.id));
			await endOtherSessions(request());
			expect(await open("ana", laptop.id)).toHaveLength(3);
			// Naming someone else's session does not open it either.
			expect(await resume(laptop.id, "bruno", new Date())).toBeNull();

			actAs("ana", laptop.id);
			expect((await endSession(request(), params(phone.id))).status).toBe(204);
			expect(await resume(phone.id, "ana", new Date())).toBeNull();
			expect((await endOtherSessions(request())).status).toBe(204);
			expect(await resume(tablet.id, "ana", new Date())).toBeNull();
			expect(await open("ana", laptop.id)).toEqual([laptop.id]);
			expect(await open("bruno", stranger.id)).toEqual([stranger.id]);

			const crossSite = await endOtherSessions(
				request(undefined, undefined, { origin: "https://evil.example" }),
			);
			expect(crossSite.status).toBe(401);
		});

		it("never revives sessions after a password change or a disabled account", async () => {
			const before = (await start("ana"))!;
			const changed = await changeOwnPassword(
				"ana",
				{ currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
				database,
			);
			expect(changed.unwrap()).toBe("changed");
			expect(await resume(before.id, "ana")).toBeNull();
			// A sign-in that checked the old password just before the change gets no session.
			expect(await start("ana", NOW, false, 0)).toBeNull();

			const other = (await start("bruno"))!;
			await database
				.prepare("UPDATE app_users SET disabled_at = ? WHERE id = 'bruno'")
				.bind(NOW.toISOString())
				.run();
			expect(await resume(other.id, "bruno")).toBeNull();
			expect(await start("bruno", NOW, false, 1)).toBeNull();
			await database.prepare("UPDATE app_users SET disabled_at = NULL WHERE id = 'bruno'").run();
			expect(await resume(other.id, "bruno")).toBeNull();
		});
	});

	describe("email verification", () => {
		it("verifies the address the link was sent to, once, from any device", async () => {
			actAs("bruno");
			expect((await sendVerification(request())).status).toBe(204);
			expect(outbox[0].to).toEqual(["bruno@example.com"]);
			// The secret is in the fragment and never in the database.
			expect(outbox[0].text).toContain("https://expenses.example/verify-email#");
			const token = tokenIn(outbox[0]);
			const stored = await database.prepare("SELECT * FROM account_email_tokens").all();
			expect(JSON.stringify(stored.results)).not.toContain(token);
			expect((await findAppUserById("bruno", database)).unwrap()?.emailVerified).toBe(false);

			// A verification link cannot reset a password.
			expect((await checkReset(request({ token }))).status).toBe(410);
			for (let click = 0; click < 2; click += 1) {
				const verified = await verifyEmail(request({ token }));
				expect(await verified.json()).toEqual({ email: "bruno@example.com", username: "bruno" });
			}
			expect((await findAppUserById("bruno", database)).unwrap()?.emailVerified).toBe(true);
			expect((await sendVerification(request())).status).toBe(409);
		});

		it("voids links when the address or password changes, and when they expire", async () => {
			const issue = async (now?: Date) => {
				const issued = (await issueEmailVerificationLink("bruno", database, now)).unwrap();
				if (issued.kind !== "issued") throw new Error(issued.kind);
				return issued.link.token;
			};
			const expired = await issue(NOW);
			expect((await verifyEmailWithLink(expired, database, hoursLater(25))).unwrap()).toBeNull();

			const forOldAddress = await issue();
			actAs("bruno");
			const change = (email: string) => changeEmail(request({ currentPassword: PASSWORD, email }));
			expect(await (await change("nuevo@example.com")).json()).toEqual({
				email: "nuevo@example.com",
				verification: "sent",
			});
			// The first request committed but its response may not have reached the browser.
			expect(await (await change("nuevo@example.com")).json()).toEqual({
				email: "nuevo@example.com",
				verification: "unchanged",
			});
			expect(outbox).toHaveLength(1);
			expect((await verifyEmail(request({ token: forOldAddress }))).status).toBe(410);
			// Returning to the first address does not bring its old link back.
			await change("bruno@example.com");
			expect((await verifyEmail(request({ token: forOldAddress }))).status).toBe(410);

			const beforePassword = await issue();
			await changeOwnPassword(
				"bruno",
				{ currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
				database,
			);
			expect((await verifyEmail(request({ token: beforePassword }))).status).toBe(410);
			expect((await findAppUserById("bruno", database)).unwrap()?.emailVerified).toBe(false);
		});

		it("sends only the winning address a usable link when several tabs save the same change or disagree", async () => {
			actAs("carla");
			const change = (email: string) =>
				changeEmail(request({ currentPassword: PASSWORD, email, previousEmail: null }));
			const addresses = ["uno@example.com", "dos@example.com"];
			const replies = await Promise.all(
				addresses.flatMap((email) => [change(email), change(email)]),
			);
			expect(replies.map(({ status }) => status).sort()).toEqual([200, 200, 409, 409]);
			const saved = (await findAppUserById("carla", database)).unwrap()!.email;
			const accepted = await Promise.all(replies.filter((r) => r.ok).map((r) => r.json()));
			expect(accepted).toEqual(
				expect.arrayContaining([
					{ email: saved, verification: "sent" },
					{ email: saved, verification: "unchanged" },
				]),
			);
			expect(outbox).toHaveLength(1);
			expect(outbox[0].to).toEqual([saved]);
			const stale = addresses.find((address) => address !== saved)!;
			expect((await sendVerification(request({ email: stale }))).status).toBe(409);
			expect(outbox).toHaveLength(1);
			expect((await verifyEmail(request({ token: tokenIn(outbox[0]) }))).status).toBe(200);
		});

		it("changes the email only with the current password, and keeps it when mail is down", async () => {
			actAs("ana");
			const wrong = await changeEmail(
				request({ currentPassword: "no-es-la-clave", email: "intruso@example.com" }),
			);
			expect(wrong.status).toBe(400);
			expect((await findAppUserById("ana", database)).unwrap()).toMatchObject({
				email: "ana@example.com",
				emailVerified: true,
			});

			state.resendKey = " ";
			const changed = await changeEmail(
				request({ currentPassword: PASSWORD, email: "ana.nueva@example.com" }),
			);
			expect(await changed.json()).toEqual({
				email: "ana.nueva@example.com",
				verification: "mail_unavailable",
			});
			expect((await findAppUserById("ana", database)).unwrap()).toMatchObject({
				email: "ana.nueva@example.com",
				emailVerified: false,
			});
			expect((await sendVerification(request())).status).toBe(503);
			expect(outbox).toEqual([]);
		});

		it("holds the hourly limit under parallel requests", async () => {
			const issued = await Promise.all(
				Array.from({ length: ACCOUNT_LINK_HOURLY_LIMIT + 3 }, () =>
					issueEmailVerificationLink("bruno", database),
				),
			);
			expect(issued.filter((result) => result.unwrap().kind === "issued")).toHaveLength(
				ACCOUNT_LINK_HOURLY_LIMIT,
			);
		});
	});

	describe("password recovery", () => {
		it("answers every request the same way and writes only to verified, enabled accounts", async () => {
			await database
				.prepare("UPDATE app_users SET verified_email = email, disabled_at = ? WHERE id = 'bruno'")
				.bind(NOW.toISOString())
				.run();
			const answers = [];
			for (const identifier of ["ana", "ANA@example.com", "bruno", "carla", "no-existe"]) {
				const response = await recover(identifier);
				answers.push([response.status, await response.text(), [...response.headers]]);
			}
			expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
			expect(answers[0][0]).toBe(202);
			expect(outbox.map(({ to }) => to)).toEqual([["ana@example.com"], ["ana@example.com"]]);
		});

		it("does not send a link to an address that was never verified", async () => {
			expect((await recover("bruno@example.com")).status).toBe(202);
			expect(outbox).toEqual([]);
		});

		it("limits requests alike for real and unknown accounts", async () => {
			for (const identifier of ["ana", "no-existe"]) {
				const statuses = [];
				for (let attempt = 0; attempt <= RECOVERY_IDENTIFIER_LIMIT; attempt += 1) {
					statuses.push((await recover(identifier, `192.0.2.${attempt}`)).status);
				}
				expect(statuses).toEqual([...Array(RECOVERY_IDENTIFIER_LIMIT).fill(202), 429]);
			}
			// Switching to the email does not buy the account's mailbox more messages.
			await recover("ana@example.com", "192.0.2.99");
			expect(outbox).toHaveLength(ACCOUNT_LINK_HOURLY_LIMIT);
		});

		it("says so when the installation cannot send mail, whoever asks", async () => {
			state.resendKey = "";
			for (const identifier of ["ana", "no-existe"]) {
				const response = await recover(identifier);
				expect(response.status).toBe(503);
				expect(await response.json()).toMatchObject({ code: "MAIL_UNAVAILABLE" });
			}
		});

		it("retries a temporary mail failure as the same message and stays generic if it persists", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
			try {
				const keys: string[] = [];
				resend.mockImplementation(async (_url, init) => {
					keys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
					if (keys.length === 1) throw new TypeError("network");
					return new Response(null, { status: 503 });
				});
				expect((await recover("ana")).status).toBe(202);
				expect(keys).toHaveLength(3);
				expect(keys[0]).toBeTruthy();
				expect(new Set(keys).size).toBe(1);
			} finally {
				vi.useRealTimers();
			}
			const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
			expect(logged).toContain("account_email_failed");
			expect(logged).not.toContain("ana");
		});

		it("lets one of two simultaneous submissions win and ends all earlier access", async () => {
			await recover("ana", "192.0.2.7");
			const token = tokenIn(outbox[0]);
			const spare = await resetToken();
			const session = (await start("ana", new Date()))!;
			await database.batch([
				database.prepare(
					`INSERT INTO oauth_clients (id, name, redirect_uris_json, grant_types_json, response_types_json,
					   token_endpoint_auth_method, created_at, updated_at)
					 VALUES ('client', 'Agente', '[]', '[]', '[]', 'none', '2026-01-01', '2026-01-01')`,
				),
				database.prepare(
					`INSERT INTO oauth_grants (id, client_id, user_id, resource, scopes, created_at, updated_at, household_id)
					 SELECT 'grant', 'client', 'ana', 'https://expenses.example', 'expenses:read', '2026-01-01',
					   '2026-01-01', household_id FROM participants WHERE user_id = 'ana'`,
				),
			]);
			for (let attempt = 0; attempt < 5; attempt += 1) {
				await recordFailedLogin({ clientAddress: "192.0.2.7", database, username: "ana" });
			}
			expect(await (await checkReset(request({ token }))).json()).toEqual({ username: "ana" });

			const submit = (newPassword: string) =>
				resetPassword(
					request({ newPassword, newPasswordConfirmation: newPassword, token }, "192.0.2.7"),
				);
			const responses = await Promise.all([submit(NEW_PASSWORD), submit("otra-clave-de-prueba")]);
			expect(responses.map(({ status }) => status).sort()).toEqual([204, 410]);
			const winner = responses[0].status === 204 ? NEW_PASSWORD : "otra-clave-de-prueba";

			expect(await signIn("ana", PASSWORD)).toBeNull();
			// Recovery clears this account's lock, but cannot clear the connection-wide limit.
			expect(await signIn("ana", winner, "192.0.2.7")).toBeNull();
			expect(await signIn("ana", winner)).toMatchObject({ id: "ana" });
			expect(await resume(session.id, "ana", new Date())).toBeNull();
			expect(
				await database.prepare("SELECT revoked_at FROM oauth_grants WHERE id = 'grant'").first(),
			).not.toEqual({ revoked_at: null });
			for (const used of [token, spare]) {
				expect((await checkReset(request({ token: used }))).status).toBe(410);
			}
			// The account, its household, and its verified address stay as they were.
			expect((await findAppUserById("ana", database)).unwrap()?.emailVerified).toBe(true);
			expect(
				await database
					.prepare("SELECT active, role FROM participants WHERE user_id = 'ana'")
					.first(),
			).toEqual({ active: 1, role: "admin" });
		});

		it("voids reset links that expired or predate an email change, password change, or disable", async () => {
			const attempt = async (token: string, now?: Date) =>
				(await resetPasswordWithLink(token, NEW_PASSWORD, database, now)).unwrap();
			expect(await attempt(await resetToken("ana", NOW), hoursLater(0.51))).toBeNull();

			const beforePassword = await resetToken();
			await changeOwnPassword(
				"ana",
				{ currentPassword: PASSWORD, newPassword: "clave-intermedia-1" },
				database,
			);
			expect(await attempt(beforePassword)).toBeNull();

			const beforeEmail = await resetToken();
			actAs("ana");
			await changeEmail(
				request({ currentPassword: "clave-intermedia-1", email: "otra@example.com" }),
			);
			await verifyEmailWithLink(tokenIn(outbox[0]), database);
			expect(await attempt(beforeEmail)).toBeNull();

			const beforeDisable = await resetToken();
			await database
				.prepare("UPDATE app_users SET disabled_at = ? WHERE id = 'ana'")
				.bind(NOW.toISOString())
				.run();
			expect(await attempt(beforeDisable)).toBeNull();
			expect(await signIn("ana", NEW_PASSWORD)).toBeNull();
		});
	});

	it("cleans up only records that no longer do anything", async () => {
		await start("ana", hoursLater(-72));
		const open = (await start("ana", NOW, true))!;
		await issuePasswordResetLink("ana", database, hoursLater(-72));
		await resetToken("ana", NOW);
		const cleaned = await cleanupAccountAccessRecords(database, NOW);
		expect(cleaned.unwrap()).toMatchObject({ accountLinks: 1, accountSessions: 1 });
		expect(await resume(open.id, "ana")).not.toBeNull();
	});
});
