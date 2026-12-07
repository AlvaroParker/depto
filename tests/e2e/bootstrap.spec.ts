import { expect, test } from "@playwright/test";
import { expectHouseholdAdmin } from "./helpers";
import { expectNoAccessibilityViolations } from "./ui-quality";

test("creates the first household and its participating admin on a first deployment", async ({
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
	const secondBootstrapStatus = await page.evaluate(async (firstPassword) => {
		return (
			await fetch("/api/bootstrap", {
				body: JSON.stringify({
					displayName: "Otra persona",
					email: "otra@example.com",
					householdName: "Otra casa",
					password: firstPassword,
					passwordConfirmation: firstPassword,
					username: "otra",
				}),
				headers: { "content-type": "application/json" },
				method: "POST",
			})
		).status;
	}, password);
	expect(secondBootstrapStatus).toBe(409);
});
