import { expect, type Locator, type Page, test } from "@playwright/test";
import { saveNewExpense, selectExpenseParticipants, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

// Contrast is only meaningful once a transition ends, so the pages skip them.
test.use({ contextOptions: { reducedMotion: "reduce" } });

async function fillPurchase(page: Page, name: string, amount: string) {
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.getByLabel("Monto (CLP)").fill(amount);
	await selectExpenseParticipants(page, ["Alvaro", "Camila", "Trinidad"]);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
}

async function checkDialog(page: Page, context: string) {
	for (const width of [320, 768, 1280]) {
		await page.setViewportSize({ height: 800, width });
		await expectNoHorizontalOverflow(page, `${context} at ${width}`);
	}
	await expectNoAccessibilityViolations(page, context);
}

const person = (dialog: Locator, name: string) =>
	dialog.getByRole("listitem").filter({ hasText: name });

test("keeps a concurrent rename under review even after dismissal", async ({ page }) => {
	await signIn(page);
	await fillPurchase(page, uniqueName("Frutas"), "8730");
	await saveNewExpense(page);
	const original = page.url();
	await page.getByRole("link", { name: "Editar" }).click();
	await page.getByLabel("Nombre del gasto").fill("Mi corrección");

	const other = await page.context().newPage();
	await other.goto(`${original}/edit`);
	const renamed = uniqueName("Verduras");
	await other.getByLabel("Nombre del gasto").fill(renamed);
	await other.getByRole("button", { name: "Guardar cambios" }).click();
	await expect(other).toHaveURL(original);
	await other.close();

	const dialog = page.getByRole("dialog");
	for (const attempt of [1, 2]) {
		await page.getByRole("button", { name: "Guardar cambios" }).click();
		await expect(dialog.getByRole("alert"), `review ${attempt}`).toContainText(renamed);
		await expect(dialog.getByRole("alert")).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(dialog).not.toBeVisible();
	}
	await page.getByRole("button", { name: "Eliminar gasto" }).click();
	await expect(dialog.getByRole("alert")).toContainText(renamed);
	await expect(dialog).toHaveAccessibleDescription(new RegExp(renamed));
	await expect(dialog).toHaveAccessibleDescription(/\$8\.730/);
});

test("asks about a similar purchase before recording it or publishing its draft", async ({
	page,
}) => {
	// An amount nobody else uses, so the only similar expense is the one recorded here.
	const amount = String(20_000 + Math.floor(Math.random() * 900_000));
	const name = uniqueName("Farmacia");
	await signIn(page);
	await fillPurchase(page, name, amount);
	await saveNewExpense(page);
	const original = page.url();

	await fillPurchase(page, name, amount);
	const save = page.getByRole("button", { name: "Guardar gasto" });
	await save.click();
	const dialog = page.getByRole("dialog", { name: "¿Es la misma compra?" });
	await expect(dialog.getByText("Coincidencia media")).toBeVisible();
	await expect(dialog.getByText("Coinciden el nombre, la fecha y el monto.")).toBeVisible();
	await expect(dialog.getByRole("link", { name: /Ver gasto/ })).toHaveAttribute(
		"href",
		new URL(original).pathname,
	);
	await checkDialog(page, "possible duplicate");

	// Going back keeps the form as it was and records nothing.
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
	await expect(save).toBeFocused();
	await expect(page.getByLabel("Nombre del gasto")).toHaveValue(name);

	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await page.getByRole("button", { name: "Publicar gasto" }).click();
	await dialog.getByRole("button", { name: "Es otra compra, publicar" }).click();
	await page.waitForURL(/\/expenses\/(?!drafts)[^/]+$/);
	expect(page.url()).not.toBe(original);
	await page.goto(`/expenses?pending=all&q=${encodeURIComponent(name)}`);
	await expect(page.getByRole("link", { name: new RegExp(name) })).toHaveCount(2);
});

test("reviews who a correction and a deletion affect, again if the expense changed", async ({
	browser,
	page,
}) => {
	await signIn(page);
	await fillPurchase(page, uniqueName("Gas"), "9000");
	await saveNewExpense(page);
	const expenseUrl = page.url();

	await page.setViewportSize({ height: 480, width: 320 });
	await page.getByRole("link", { name: "Editar" }).click();
	await page.getByLabel("Monto (CLP)").fill("12000");
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	const dialog = page.getByRole("dialog", { name: "Revisa la corrección" });
	await expect(person(dialog, "Camila")).toContainText(/\$3\.000.*\$4\.000/);
	await expect(dialog.getByText(/Se anula/)).toHaveCount(0);
	const close = dialog.getByRole("button", { name: "Cerrar" });
	await expect(close).toBeFocused();
	await page.keyboard.press("End");
	await expect(dialog.getByRole("button", { name: "Seguir editando" })).toBeInViewport();
	await expect(close).toBeInViewport();
	await page.keyboard.press("Home");
	await expect(dialog.getByText("Lo que corriges")).toBeInViewport();
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("region", { name: "Revisa la corrección" })).toBeFocused();

	// Camila pays while the review is open, so confirming it must not reverse that payment unseen.
	const context = await browser.newContext();
	try {
		const camila = await context.newPage();
		await signIn(camila, "camila");
		await camila.goto(expenseUrl);
		await camila.getByRole("button", { name: "Marcar pagado: Camila" }).click();
		await camila.getByRole("button", { name: "Marcar pagado sin comprobante" }).click();
		await expect(camila.getByText("Reembolsado", { exact: true })).toBeVisible();
	} finally {
		await context.close();
	}
	await dialog.getByRole("button", { name: "Guardar cambios" }).click();
	const notice = dialog.getByRole("alert");
	await expect(notice).toBeFocused();
	await expect(notice).toContainText(/Pagado por Camila.*\$3\.000/);
	await expect(person(dialog, "Camila")).toContainText("Se anula su pago de $3.000.");
	await checkDialog(page, "refreshed correction review");
	await dialog.getByRole("button", { name: "Guardar y anular 1 pago" }).click();
	await page.waitForURL(expenseUrl);
	await expect(page.getByText("$4.000").first()).toBeVisible();

	await page.getByRole("link", { name: "Editar" }).click();
	await page.getByRole("button", { name: "Eliminar gasto" }).click();
	const deletion = page.getByRole("dialog", { name: "¿Eliminar este gasto?" });
	await expect(person(deletion, "Trinidad")).toContainText("$4.000");
	await checkDialog(page, "deletion review");
	await deletion.getByRole("button", { name: "Eliminar gasto" }).click();
	await expect(page).toHaveURL(/\/expenses$/);
});
