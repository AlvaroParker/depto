import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { currentHouseholdLink, expectHouseholdAdmin, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

// The server keeps one registration mode per run: `private` by default, `public` with
// `pnpm test:e2e:registration`. The integration tests cover every mode.
const isPublic = process.env.E2E_PUBLIC_REGISTRATION === "1";

function password(): string {
	const value = process.env.E2E_PASSWORD;
	if (!value) throw new Error("E2E_PASSWORD was not configured.");
	return value;
}

async function fillForm(page: Page, householdName: string, username: string) {
	await page.getByLabel("Nombre de la casa").fill(householdName);
	await page.getByLabel("Tu nombre").fill("Persona nueva");
	await page.getByLabel("Usuario", { exact: true }).fill(username);
	await page.getByLabel("Correo").fill(`${username}@example.com`);
	await page.getByLabel("Contraseña", { exact: true }).fill(password());
	await page.getByLabel("Repetir contraseña").fill(password());
}

test("offers no household creation to visitors of a private installation", async ({ page }) => {
	test.skip(isPublic, "Covers the default mode.");
	await page.goto("/login");
	await expect(page.getByRole("link", { name: "Crea tu casa" })).toHaveCount(0);
	for (const path of ["/register", `/register/${"a".repeat(43)}`]) {
		await page.goto(path);
		await expect(
			page.getByRole("heading", { name: "No se pueden crear casas nuevas por ahora" }),
		).toBeVisible();
		await expect(page.getByRole("button", { name: "Crear la casa" })).toHaveCount(0);
	}
	await expectNoAccessibilityViolations(page, "/register on a private installation");
});

test("lets a visitor create a household, correcting a rejected form on the way", async ({
	page,
}) => {
	test.skip(!isPublic, "Needs REGISTRATION_MODE=public.");
	const householdName = uniqueName("Casa pública");
	await page.goto("/login");
	await page.getByRole("link", { name: "Crea tu casa" }).click();
	await expect(page.getByRole("heading", { name: "Crea tu casa" })).toBeVisible();
	await expectNoAccessibilityViolations(page, "/register");
	await expectNoHorizontalOverflow(page, "/register");

	await fillForm(page, householdName, "camila");
	await page.keyboard.press("Enter");
	const username = page.getByLabel("Usuario", { exact: true });
	await expect(username).toBeFocused();
	await expect(username).toHaveAccessibleDescription("Ese nombre de usuario ya está ocupado.");
	await expect(page.getByLabel("Nombre de la casa")).toHaveValue(householdName);

	const own = `nueva-${Date.now()}`;
	// Losing provider discovery must never send the newly registered person to an Auth.js error page.
	await page.route("**/api/auth/providers", (route) => route.abort());
	await username.fill(own);
	await page.getByLabel("Correo").fill(`${own}@example.com`);
	await page.keyboard.press("Enter");
	await page.waitForURL("/");
	await expect(currentHouseholdLink(page, householdName)).toBeVisible();
	await page.getByRole("link", { name: "Invitar personas a la casa" }).click();
	await expect(page.getByRole("heading", { name: "Invitar con enlace" })).toBeInViewport();
	await expectHouseholdAdmin(page, true);

	await page.goto("/register");
	await expect(page.getByRole("heading", { name: "Ya tienes una cuenta" })).toBeVisible();
	await page.getByRole("link", { name: "Ir a Tus casas" }).click();
	await expect(page).toHaveURL(/\/households$/);
});

test("explains how to sign in after registration succeeds but automatic login fails", async ({
	page,
}) => {
	test.skip(!isPublic, "Needs REGISTRATION_MODE=public.");
	await page.goto("/register");
	await fillForm(page, uniqueName("Casa sin sesión"), `ingreso-${Date.now()}`);
	await page.route(
		(url) => url.pathname === "/api/auth/callback/credentials",
		(route) => route.abort(),
	);
	await page.getByRole("button", { name: "Crear la casa" }).click();
	const result = page
		.getByRole("status")
		.filter({ hasText: "Tu casa y tu cuenta ya están creadas" });
	await expect(result).toBeFocused();
	await expect(result.getByRole("link", { name: "Ingresar" })).toHaveAttribute("href", "/login");
	await expect(page.getByRole("button", { name: "Crear la casa" })).toHaveCount(0);
});

test("spends an operator link once", async ({ browser, page }) => {
	test.skip(!isPublic, "Needs a mode that accepts links.");
	const output = execFileSync(
		"pnpm",
		[
			"-s",
			"household:invitations",
			"create",
			"--local",
			"--persist-to",
			".wrangler/e2e",
			"--url",
			process.env.E2E_BASE_URL ?? "",
		],
		{ encoding: "utf8" },
	);
	const link = /http\S+\/register\/\S+/.exec(output)![0];
	await page.goto(link);
	await expect(page.getByText("Esta invitación sirve una sola vez")).toBeVisible();
	const householdName = uniqueName("Casa invitada");
	await fillForm(page, householdName, `invitada-${Date.now()}`);
	await page.getByRole("button", { name: "Crear la casa" }).click();
	await page.waitForURL("/");
	await expect(currentHouseholdLink(page, householdName)).toBeVisible();

	const context = await browser.newContext();
	const another = await context.newPage();
	await another.goto(link);
	await expect(
		another.getByRole("heading", { name: "Esta invitación ya no es válida" }),
	).toBeVisible();
	await context.close();
});
