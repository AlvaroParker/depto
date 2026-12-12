import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";

test("members explicitly apply a reviewed split and keep corrections after the admin changes it", async ({
	page,
	browser,
}) => {
	test.setTimeout(120_000);
	await signIn(page);
	await page.goto("/settings");
	await page.getByRole("link", { name: /Divisiones guardadas/ }).click();
	await page.getByRole("button", { name: "Nueva división" }).click();
	const preset = uniqueName("Compras");
	const merchant = uniqueName("Café");
	await page.getByLabel("Nombre de la división").fill(preset);
	await page.getByLabel("Cómo se divide").selectOption("percentage");
	await page.getByLabel("Alvaro", { exact: true }).check();
	await page.getByLabel("Camila", { exact: true }).check();
	await page.getByLabel("% de Alvaro").fill("33,33");
	await page.getByLabel("% de Camila").fill("66,66");
	await page.getByLabel("Comercio").fill(merchant);
	await page.getByRole("button", { name: "Guardar división" }).click();
	await expect(page.getByText(/sumar exactamente 100/)).toBeVisible();
	await page.getByLabel("% de Camila").fill("66,67");
	await page.getByRole("button", { name: "Guardar división" }).click();
	const row = page.getByRole("listitem").filter({ hasText: preset });
	await expect(row).toBeVisible();
	const guest = await browser.newContext();
	try {
		const member = await guest.newPage();
		await signIn(member, "camila");
		expect((await member.request.post("/api/admin/split-presets", { data: {} })).status()).toBe(
			403,
		);
		await member.goto("/expenses/new");
		const expense = uniqueName("Cena");
		await member.getByLabel("Nombre del gasto").fill(expense);
		await member.getByLabel("Comercio (opcional)").fill(merchant);
		await member.getByLabel("Monto (CLP)").fill("10000");
		await member.getByLabel("¿Quién pagó?").selectOption({ label: "Camila" });
		await expect(member.getByText("Sugerida por comercio")).toBeVisible();
		const open = member.getByRole("button", { name: "Ver divisiones" });
		const apply = member.getByRole("button", { name: "Aplicar división" });
		await open.click();
		await expect(member.getByRole("dialog").getByText("$3.333", { exact: true })).toBeVisible();
		await member.keyboard.press("Escape");
		await expect(open).toBeFocused();
		await expect(member.getByRole("radio", { name: /Partes iguales/ })).toBeChecked();
		await open.click();
		await apply.click();
		const first = member.getByLabel("Monto de Alvaro");
		const second = member.getByLabel("Monto de Camila");
		await expect(first).toHaveValue("3333");
		await first.fill("5000");
		await second.fill("5000");
		await member.getByLabel("Monto (CLP)").fill("10001");
		await expect(first).toHaveValue("5000");
		await second.fill("5001");
		await member.getByRole("switch").uncheck();
		await member.getByRole("button", { name: "Guardar gasto" }).click();
		await expect(member.getByRole("heading", { name: expense })).toBeVisible();
		await member.getByRole("link", { name: "Editar" }).click();
		await expect(second).toHaveValue("5001");
		await open.click();
		await row.getByRole("button", { name: `Editar ${preset}` }).click();
		await page.getByLabel("Cómo se divide").selectOption("equal");
		await page.getByRole("button", { name: "Guardar división" }).click();
		await expect(row).toContainText("Partes iguales");
		await apply.click();
		await expect(member.getByText(/La división cambió/)).toBeVisible();
		await member.reload();
		await expect(second).toHaveValue("5001");
		await open.click();
		await apply.click();
		await expect(first).toHaveValue("5001");
		await member.getByRole("button", { name: "Guardar cambios", exact: true }).click();
		await expect(member.getByRole("heading", { name: expense })).toBeVisible();
		await row.getByRole("button", { name: `Eliminar ${preset}` }).click();
		await page.getByRole("button", { name: "Eliminar división" }).click();
		await expect(row).toHaveCount(0);
	} finally {
		await guest.close();
	}
});
