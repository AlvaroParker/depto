import { expect, test } from "@playwright/test";
import { expectHouseholdAdmin } from "./helpers";
import { expectNoAccessibilityViolations } from "./ui-quality";

test("creates the first household and its participating admin on a first deployment", async ({
	browser,
	page,
}) => {
	if (!process.env.E2E_BOOTSTRAP) {
		await page.goto("/setup");
		await expect(page).toHaveURL(/\/login$/);
		return;
	}

	const password = process.env.E2E_PASSWORD;
	if (!password) throw new Error("E2E_PASSWORD was not configured.");
	await page.goto("/login");
	await expect(page).toHaveURL(/\/setup$/);
	await expect(page.getByRole("heading", { name: "Crea tu casa" })).toBeVisible();
	await expectNoAccessibilityViolations(page, "/setup on a fresh deployment");

	// Keep another copy of setup open. It must offer sign-in if setup completes in the meantime.
	const other = await browser.newPage();
	await other.goto("/setup");
	await other.getByLabel("Nombre de la casa").fill("Otra casa");
	await other.getByLabel("Tu nombre").fill("Otra persona");
	await other.getByLabel("Usuario", { exact: true }).fill("otra");
	await other.getByLabel("Correo").fill("otra@example.com");
	await other.getByLabel("Contraseña", { exact: true }).fill(password);
	await other.getByLabel("Repetir contraseña").fill(password);

	await page.getByLabel("Nombre de la casa").fill("Casa nueva");
	await page.getByLabel("Tu nombre").fill("Primera persona");
	await page.getByLabel("Usuario", { exact: true }).fill("primera");
	await page.getByLabel("Correo").fill("primera@example.com");
	await page.getByLabel("Contraseña", { exact: true }).fill(password);
	await page.getByLabel("Repetir contraseña").fill(password);
	await page.getByRole("button", { name: "Crear la casa" }).click();

	// The first account is an ordinary participant as well as the household's admin.
	await page.waitForURL("/");
	await expect(page.getByText("Tu resumen", { exact: true })).toBeVisible();
	await expectHouseholdAdmin(page, true);
	const retry = other.waitForResponse("**/api/bootstrap");
	const submit = other.getByRole("button", { name: "Crear la casa" });
	await submit.click();
	expect((await retry).status()).toBe(409);
	const notice = other.getByRole("alert").filter({ hasText: "ya está configurada" });
	await expect(notice).toBeFocused();
	await expect(notice.getByRole("link", { name: "Ingresar" })).toHaveAttribute("href", "/login");
	await expect(submit).toBeDisabled();
	await other.close();
});
