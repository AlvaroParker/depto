import { existsSync, readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { signIn } from "./helpers";

interface Mail {
	subject: string;
	text: string;
	to: string[];
}

const VERIFY_SUBJECT = "Verifica tu correo en La cuenta";
const RESET_SUBJECT = "Cambia tu contraseña de La cuenta";

/** Mail the local server handed to the fake Resend fixture. Nothing leaves this machine. */
function mailTo(address: string, subject: string): Mail[] {
	const outbox = process.env.FAKE_RESEND_OUTBOX;
	if (!outbox) throw new Error("FAKE_RESEND_OUTBOX was not configured.");
	if (!existsSync(outbox)) return [];
	return readFileSync(outbox, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Mail)
		.filter((mail) => mail.to.includes(address) && mail.subject === subject);
}

async function waitForLink(address: string, subject: string): Promise<string> {
	await expect.poll(() => mailTo(address, subject).length).toBeGreaterThan(0);
	const link = mailTo(address, subject)
		.at(-1)
		?.text.match(/https?:\/\/\S+/)?.[0];
	if (!link) throw new Error("The message has no link.");
	return link;
}

function password(): string {
	const value = process.env.E2E_PASSWORD;
	if (!value) throw new Error("E2E_PASSWORD was not configured.");
	return value;
}

/**
 * Each test owns an account without open sessions. It moves to its own household, so the shared one
 * keeps the three people that other tests split expenses between.
 */
async function createAccount(browser: Browser, prefix: string): Promise<string> {
	const username = `${prefix}-${Date.now()}-${Math.round(Math.random() * 10_000)}`;
	const admin = await browser.newContext();
	const guest = await browser.newContext();
	await signIn(await admin.newPage(), "alvaro");
	const invited = await admin.request.post("/api/admin/invitations", { data: { role: "member" } });
	const { invitation } = (await invited.json()) as { invitation: { token: string } };
	const api = guest.request;
	const registered = await api.post("/api/invitations/register", {
		data: {
			displayName: "Persona de prueba",
			email: `${username}@example.com`,
			password: password(),
			passwordConfirmation: password(),
			token: invitation.token,
			username,
		},
	});
	expect(registered.ok()).toBe(true);
	const { household } = (await registered.json()) as { household: { householdId: string } };
	await signIn(await guest.newPage(), username);
	expect((await api.post("/api/households", { data: { name: "Casa propia" } })).ok()).toBe(true);
	const left = await api.post("/api/households/leave", {
		data: { householdId: household.householdId },
	});
	expect(left.ok()).toBe(true);
	const { csrfToken } = (await (await api.get("/api/auth/csrf")).json()) as { csrfToken: string };
	await api.post("/api/auth/signout", { form: { csrfToken } });
	await Promise.all([admin.close(), guest.close()]);
	return username;
}

async function requestRecovery(page: Page, identifier: string) {
	await page.goto("/recover");
	await page.getByLabel("Usuario o correo").fill(identifier);
	await page.getByRole("button", { name: "Enviar enlace" }).click();
	await expect(page.getByRole("heading", { name: "Revisa tu correo" })).toBeVisible();
}

test("verifies an email and recovers the account with it", async ({ browser, page }) => {
	const username = await createAccount(browser, "recupera");
	const email = `${username}@example.com`;
	const visitorContext = await browser.newContext();
	const visitor = await visitorContext.newPage();

	await signIn(page, username);
	const reminder = page.getByRole("link", { name: "Verifica tu correo" });
	await reminder.click();
	const emailSection = page.getByRole("region", { name: "Correo" });
	await expect(emailSection).toBeFocused();
	await expect(emailSection).toBeInViewport();
	await expect(emailSection.getByText("Sin verificar", { exact: true })).toBeVisible();

	// An unverified or unknown account gets the same answer and no message.
	await requestRecovery(visitor, username);
	await visitor.getByRole("button", { name: "Intentar de nuevo" }).click();
	await expect(visitor.getByLabel("Usuario o correo")).toHaveValue(username);
	await requestRecovery(visitor, "cuenta-que-no-existe");

	await emailSection.getByRole("button", { name: "Enviar enlace de verificación" }).click();
	await expect(emailSection.getByRole("status")).toContainText(email);
	await visitor.goto(await waitForLink(email, VERIFY_SUBJECT));
	await visitor.getByRole("button", { name: "Verificar correo" }).click();
	await expect(visitor.getByRole("heading", { name: "Tu correo está verificado" })).toBeVisible();
	await page.reload();
	await expect(emailSection.getByText("Verificado", { exact: true })).toBeVisible();
	await page.goto("/");
	await expect(reminder).toHaveCount(0);
	expect(mailTo(email, RESET_SUBJECT)).toHaveLength(0);

	await requestRecovery(visitor, username);
	const resetLink = await waitForLink(email, RESET_SUBJECT);
	await visitor.goto(resetLink);
	await expect(visitor.getByText(username, { exact: true })).toBeVisible();
	const newPassword = `${password()}-nueva`;
	await visitor.getByLabel("Contraseña nueva", { exact: true }).fill(newPassword);
	const confirmation = visitor.getByLabel("Repetir contraseña nueva");
	await confirmation.fill(`${newPassword}-distinta`);
	await visitor.getByRole("button", { name: "Guardar contraseña" }).click();
	await expect(confirmation).toBeFocused();
	await confirmation.fill(newPassword);
	await visitor.getByRole("button", { name: "Guardar contraseña" }).click();
	await expect(visitor.getByRole("heading", { name: "Tu contraseña cambió" })).toBeVisible();

	await page.reload();
	await expect(page).toHaveURL(/\/login/);
	const secondTab = await visitorContext.newPage();
	await secondTab.goto(resetLink);
	await expect(secondTab.getByRole("heading", { name: "Este enlace ya no sirve" })).toBeVisible();
	await signIn(visitor, username, newPassword);
	await visitorContext.close();
});

test("reconciles a saved email when the reply was lost", async ({ browser, page }) => {
	const username = await createAccount(browser, "correo");
	const address = `nuevo-${username}@example.com`;
	await signIn(page, username);
	await page.goto("/settings");
	const section = page.getByRole("region", { name: "Correo" });
	await section.getByRole("button", { name: "Cambiar correo" }).click();
	await section.getByLabel("Correo nuevo").fill(address);
	await section.getByLabel("Tu contraseña").fill(password());
	await page.route(
		"**/api/profile/email",
		async (route) => {
			const saved = await route.fetch();
			expect(saved.ok()).toBe(true);
			await route.abort();
		},
		{ times: 1 },
	);
	const save = section.getByRole("button", { name: "Guardar correo" });
	await save.click();
	await expect(section.getByText(address, { exact: true })).toBeVisible();
	await save.click();
	await expect(section.getByRole("status")).toContainText("ya estaba guardado");
	await expect(section.getByText("Sin verificar", { exact: true })).toBeVisible();
	expect(mailTo(address, VERIFY_SUBJECT)).toHaveLength(1);
});

test("recovers when the password change request or its response was lost", async ({
	browser,
	page,
}) => {
	const username = await createAccount(browser, "cambio");
	const nextPassword = `${password()}-nueva`;
	await signIn(page, username);
	await page.goto("/settings");
	for (const committed of [false, true]) {
		await page.getByLabel("Contraseña actual").fill(password());
		await page.getByLabel("Contraseña nueva", { exact: true }).fill(nextPassword);
		await page.getByLabel("Repetir contraseña nueva").fill(nextPassword);
		await page.route(
			"**/api/profile/password",
			async (route) => {
				if (committed) expect((await route.fetch()).status()).toBe(204);
				await route.abort();
			},
			{ times: 1 },
		);
		await page.getByRole("button", { name: "Cambiar contraseña" }).click();
		const warning = page
			.getByRole("alert")
			.filter({ hasText: "Es posible que tu contraseña haya cambiado" });
		await expect(warning).toBeFocused();
		await warning.getByRole("button", { name: "Comprobar sesión" }).click();
		if (!committed) await expect(page.locator("#contrasena")).toBeFocused();
	}
	await page.getByLabel("Usuario").fill(username);
	await page.getByLabel("Contraseña").fill(nextPassword);
	await page.getByRole("button", { name: "Ingresar" }).click();
	await expect(page.getByRole("heading", { name: "Sesiones abiertas" })).toBeVisible();
});

test("lists open sessions and ends them from another device", async ({ browser, page }) => {
	const username = await createAccount(browser, "sesiones");
	const contexts = await Promise.all([1, 2, 3].map(() => browser.newContext()));
	const devices = await Promise.all(contexts.map((context) => context.newPage()));
	for (const device of devices) await signIn(device, username);

	await page.goto("/login");
	await page.getByLabel("Recordar este dispositivo").check();
	await page.getByLabel("Usuario").fill(username);
	await page.getByLabel("Contraseña").fill(password());
	await page.getByRole("button", { name: "Ingresar" }).click();
	await page.waitForURL("/");
	await page.goto("/settings");

	const section = page.getByRole("region", { name: "Sesiones abiertas" });
	const rows = section.getByRole("listitem");
	await expect(rows).toHaveCount(4);
	await expect(rows.first()).toContainText("Este dispositivo");
	await expect(rows.first()).toContainText("Recordado");

	await rows
		.nth(1)
		.getByRole("button", { name: /^Cerrar sesión en/ })
		.click();
	await expect(rows).toHaveCount(3);
	await expect(section.getByRole("status")).toBeFocused();
	// Rows are ordered by activity, so the one just closed is the last device that signed in.
	await devices[2]?.reload();
	await expect(devices[2] as Page).toHaveURL(/\/login/);
	await devices[0]?.reload();
	await expect(devices[0] as Page).toHaveURL(/\/$/);

	await section.getByRole("button", { name: "Cerrar las demás sesiones" }).click();
	await page
		.getByRole("dialog", { name: "Cerrar las demás sesiones" })
		.getByRole("button", { name: "Cerrar las demás sesiones" })
		.click();
	await expect(rows).toHaveCount(1);
	await expect(section.getByRole("status")).toBeFocused();
	for (const device of devices.slice(0, 2)) {
		await device.reload();
		await expect(device).toHaveURL(/\/login/);
	}
	await page.reload();
	await expect(page).toHaveURL(/\/settings$/);
	await Promise.all(contexts.map((context) => context.close()));
});
