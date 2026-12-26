import { expect, type Page, test } from "@playwright/test";
import { saveNewExpense, signIn, uniqueName } from "./helpers";

async function openNewDivision(page: Page) {
	await page.goto("/settings");
	await page.getByRole("link", { name: /Divisiones guardadas/ }).click();
	await page.getByRole("button", { name: "Nueva división" }).click();
}

test("members explicitly apply a reviewed split and keep corrections after the admin changes it", async ({
	page,
	browser,
}) => {
	test.setTimeout(120_000);
	await signIn(page);
	await openNewDivision(page);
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
	await expect(page.getByText(/^Falta 0,01\s%$/)).toBeVisible();
	await expect(page.getByLabel("% de Alvaro")).toBeFocused();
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
		await member.getByLabel("Comercio (opcional)", { exact: true }).fill(merchant);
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
		// The copied amounts are where the work continues, so they are what is on screen.
		const amounts = member.getByRole("group", { name: "Montos por persona" });
		await expect(amounts).toBeFocused();
		const first = member.getByLabel("Monto de Alvaro");
		const second = member.getByLabel("Monto de Camila");
		await expect(first).toBeInViewport();
		await expect(first).toHaveValue("3333");
		await first.fill("5000");
		await second.fill("5000");
		await member.getByLabel("Monto (CLP)").fill("10001");
		await expect(first).toHaveValue("5000");
		await second.fill("5001");
		await member.getByRole("switch").uncheck();
		await saveNewExpense(member);
		await expect(member.getByRole("heading", { name: expense })).toBeVisible();
		await expect(member.getByText(`Comercio: ${merchant}`)).toBeVisible();
		await member.getByRole("link", { name: "Editar" }).click();
		await expect(second).toHaveValue("5001");
		await member.getByLabel("Descripción (opcional)").fill("Con propina");
		await open.click();
		await row.getByRole("button", { name: `Editar ${preset}` }).click();
		await page.getByLabel("Cómo se divide").selectOption("equal");
		await page.getByRole("button", { name: "Guardar división" }).click();
		await expect(row).toContainText("Partes iguales");
		await apply.click();
		await expect(member.getByText(/La división cambió/)).toBeFocused();
		await expect(member.getByRole("dialog").getByText("$5.000", { exact: true })).toBeVisible();
		await expect(second).toHaveValue("5001");
		// The next version cannot be applied at all. A member needs to see the fix in place.
		const refresh = member.getByRole("button", { name: "Actualizar lista" });
		const selector = member.getByLabel("División guardada");
		const start = await selector.boundingBox();
		for (const amount of ["15000", "5001"]) {
			await row.getByRole("button", { name: `Editar ${preset}` }).click();
			await page.getByLabel("Cómo se divide").selectOption("fixed");
			await page.getByLabel("Monto fijo de Alvaro").fill(amount);
			await page.getByRole("button", { name: "Guardar división" }).click();
			await expect(page.getByRole("dialog")).toBeHidden();
			const updated = member.waitForResponse("**/api/split-presets");
			await refresh.click();
			expect((await updated).headers()["cache-control"]).toContain("no-store");
			await expect(selector).toBeFocused();
			expect((await selector.boundingBox())?.y).toBeCloseTo(start!.y, 0);
			await expect(second).toHaveValue("5001");
			if (amount === "15000")
				await expect(member.getByRole("button", { name: "Corregir el monto" })).toBeVisible();
		}
		await apply.click();
		await expect(first).toHaveValue("5001");
		await expect(member.getByLabel("Descripción (opcional)")).toHaveValue("Con propina");
		await member.getByRole("button", { name: "Guardar cambios", exact: true }).click();
		await member
			.getByRole("dialog", { name: "Revisa la corrección" })
			.getByRole("button", { name: "Guardar cambios" })
			.click();
		await expect(member.getByRole("heading", { name: expense })).toBeVisible();
		await row.getByRole("button", { name: `Eliminar ${preset}` }).click();
		await page.getByRole("button", { name: "Eliminar división" }).click();
		await expect(row).toHaveCount(0);
	} finally {
		await guest.close();
	}
});

test("comparing methods keeps the selector in place and leaving asks about the edits", async ({
	page,
}) => {
	await signIn(page);
	await openNewDivision(page);
	const method = page.getByLabel("Cómo se divide");
	const dialog = page.getByRole("dialog", { name: "Nueva división" });
	const resume = page.getByRole("button", { name: "Seguir editando" });
	await page.getByLabel("Alvaro", { exact: true }).check();
	await method.selectOption("fixed");
	const fixed = page.getByLabel("Monto fijo de Alvaro");
	await fixed.fill("9.007.199.254.740");
	await fixed.blur();
	// Every digit fits, at any width.
	expect(await fixed.evaluate((input) => input.scrollWidth <= input.clientWidth)).toBe(true);
	await method.scrollIntoViewIfNeeded();
	const start = await method.boundingBox();
	for (const option of ["equal", "percentage", "weight", "fixed"]) {
		await method.selectOption(option);
		expect((await method.boundingBox())?.y).toBeCloseTo(start!.y, 0);
	}

	await fixed.focus();
	await page.mouse.click(4, 4);
	await expect(resume).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(fixed).toBeFocused();
	await expect(fixed).toHaveValue("9007199254740");
	// What a phone does when Back is used twice: the browser no longer asks the page.
	await dialog.evaluate((element: HTMLDialogElement) => element.close());
	await expect(resume).toBeFocused();
	await page.getByRole("button", { name: "Descartar cambios" }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByRole("button", { name: "Nueva división" })).toBeFocused();
});

test("keeps a division editable while both saving and reading the list are offline", async ({
	page,
}) => {
	await signIn(page);
	await openNewDivision(page);
	const name = uniqueName("Almacén");
	const field = page.getByLabel("Nombre de la división");
	const save = page.getByRole("button", { name: "Guardar división" });
	await field.fill(name);
	await page.getByLabel("Alvaro", { exact: true }).check();
	await page.getByLabel("Camila", { exact: true }).check();
	await page.getByLabel("Cómo se divide").selectOption("fixed");
	const fixed = page.getByLabel("Monto fijo de Alvaro");
	await fixed.fill("3500");
	await page.context().setOffline(true);
	try {
		await save.click();
		const warning = page.getByRole("dialog").getByRole("alert");
		await expect(warning).toContainText("No pudimos confirmar");
		await expect(warning).toBeFocused();
		await expect(save).toBeEnabled();
		await expect(field).toHaveValue(name);
		await fixed.focus();
		await expect(fixed).toHaveValue("3500");
	} finally {
		await page.context().setOffline(false);
	}
	await page.getByRole("button", { name: "Revisar lista" }).click();
	await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
		"no aparece en la lista actualizada",
	);
	await expect(fixed).toHaveValue("3.500");
	await save.click();
	await expect(page.getByRole("listitem").filter({ hasText: name })).toBeVisible();
});

test("a one-peso difference stays in view while the amounts are edited", async ({
	page,
	isMobile,
}) => {
	await signIn(page);
	if (isMobile) await page.setViewportSize({ width: 245, height: 780 });
	await page.goto("/expenses/new");
	await page.getByLabel("Monto (CLP)").fill("10000");
	await page.getByLabel("Montos específicos").check();
	for (const input of await page.getByLabel(/^Monto de /).all()) {
		const original = await input.inputValue();
		await input.fill(String(Number(original) + 1));
		const difference = page.getByText("Excede por $1", { exact: true });
		await expect(difference).toBeInViewport({ ratio: 1 });
		// Being in the viewport is not enough: the navigation floats over its lower edge.
		expect(
			await difference.evaluate((element) => {
				const { bottom, left, top } = element.getBoundingClientRect();
				return element.contains(document.elementFromPoint(left + 2, (top + bottom) / 2));
			}),
		).toBe(true);
		const box = await input.boundingBox();
		expect(box!.y + box!.height).toBeLessThanOrEqual((await difference.boundingBox())!.y);
		await input.fill(original);
	}
});
