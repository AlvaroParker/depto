import { expect, test, type Page } from "@playwright/test";
import { saveNewExpense, selectExpenseParticipants, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

async function debtFromCamila(page: Page): Promise<number> {
	await page.goto("/");
	// The dashboard streams in, so a missing row means no debt only once this section exists.
	await expect(page.getByRole("heading", { name: "Deudas por persona" })).toBeVisible();
	const row = page
		.getByRole("list", { name: "Resumen de deudas por persona" })
		.getByRole("listitem")
		.filter({ hasText: "Camila" });
	if ((await row.count()) === 0) return 0;
	const [, amount] = /Te debe\s*\$([\d.]+)/.exec(await row.innerText()) ?? [];
	return amount ? Number(amount.replaceAll(".", "")) : 0;
}

test("reviews a deleted expense, rejects a stale confirmation and restores it", async ({
	browser,
	page,
}) => {
	await signIn(page);
	const name = `${uniqueName("Cena")} ${"LargaSinEspacios".repeat(4)}`;
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.getByLabel("Monto (CLP)").fill("9000");
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	// Other specs add members, so fix who splits it.
	await selectExpenseParticipants(page, ["Alvaro", "Camila"]);
	await saveNewExpense(page);
	await expect(page.getByRole("heading", { name })).toBeVisible();
	const expenseUrl = page.url();
	const debtWithExpense = await debtFromCamila(page);

	await page.goto(`${expenseUrl}/edit`);
	await page.getByLabel("Monto (CLP)").fill("12000");
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	await page
		.getByRole("dialog", { name: "Revisa la corrección" })
		.getByRole("button", { name: "Guardar cambios" })
		.click();
	await page.waitForURL(expenseUrl);
	await expect(page.getByText("$12.000")).toBeVisible();
	await page.getByRole("link", { name: "Historial" }).click();
	const corrected = page.getByRole("listitem").filter({ hasText: "Gasto corregido" });
	await expect(corrected).toContainText("Alvaro");
	await expect(corrected).toContainText(/\$9\.000.*\$12\.000/);
	await expect(corrected).toContainText(/Parte de Camila.*\$4\.500.*\$6\.000, por pagar a Alvaro/);
	await expect(page.getByRole("button", { name: "Revisar y restaurar" })).toHaveCount(0);

	expect((await page.request.delete(`/api${new URL(expenseUrl).pathname}`)).status()).toBe(204);
	await page.goto("/expenses");
	await page.getByRole("link", { name: "Gastos eliminados" }).click();
	await expect(page.getByRole("heading", { name: "Gastos eliminados" })).toBeVisible();
	await expectNoHorizontalOverflow(page, "deleted expenses");
	await expectNoAccessibilityViolations(page, "deleted expenses");
	await page.getByRole("link", { name: new RegExp(name) }).click();
	const review = page.getByRole("button", { name: "Revisar y restaurar" });
	await expect(review).toBeVisible();
	await expectNoHorizontalOverflow(page, "deleted expense history");
	await expectNoAccessibilityViolations(page, "deleted expense history");

	// Cancelling by keyboard leaves the expense deleted and returns to the same control.
	await review.press("Enter");
	const dialog = page.getByRole("dialog", { name: "¿Restaurar este gasto?" });
	await expect(dialog).toContainText(/Camila te debe.*\$/);
	await expect(dialog).toContainText(/Deudas que vuelven a contar.*\$6\.000/);
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("region")).toBeFocused();
	// Contrast is only meaningful once the entrance animation is over.
	await dialog.locator(":scope > div > div").evaluate(async (element) => {
		await Promise.all(element.getAnimations().map((animation) => animation.finished));
	});
	await expectNoAccessibilityViolations(page, "restoration review");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(review).toBeFocused();
	// The opener and the confirmation can overlap on a short screen. Chromium can report
	// two single clicks when the second lands on the newly opened dialog.
	const tap = { detail: 1, clientX: 483, clientY: 345 };
	await review.dispatchEvent("click", tap);
	const confirm = dialog.getByRole("button", { name: "Restaurar gasto" });
	await confirm.dispatchEvent("click", tap);
	await expect(confirm).toHaveAttribute("aria-disabled", "false");

	// Meanwhile Camila restores it and deletes it again from another browser.
	const other = await browser.newContext();
	const camila = await other.newPage();
	await signIn(camila, "camila");
	await camila.goto(page.url());
	await camila.getByRole("button", { name: "Revisar y restaurar" }).click();
	await camila.getByRole("button", { name: "Restaurar gasto" }).click();
	await expect(camila.getByRole("status")).toContainText("Gasto restaurado");
	expect((await camila.request.delete(`/api${new URL(expenseUrl).pathname}`)).status()).toBe(204);
	await other.close();

	// Start at the bottom on a short screen, where the changed impact is out of sight.
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ width: viewport.width, height: 320 });
	await confirm.press("Enter");
	const warning = dialog.getByRole("alert");
	await expect(warning).toContainText("Revisa los datos actualizados");
	await expect(dialog).toContainText("Los pagos revertidos siguen anulados.");
	await expect(confirm).toHaveAttribute("aria-disabled", "false");
	await expect(warning).toBeFocused();
	await expect(warning).toBeInViewport({ ratio: 0.95 });
	await expect(confirm).not.toBeInViewport();
	await page.keyboard.press("Enter");
	await expect(warning).toBeFocused();
	await page.keyboard.press("End");
	await expect(confirm).toBeInViewport();
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "Cancelar" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(confirm).toBeFocused();
	await page.keyboard.press("Enter");
	const status = page.getByRole("status").filter({ hasText: "Gasto restaurado" });
	await expect(status).toBeFocused();
	await page.setViewportSize(viewport);
	await expectNoHorizontalOverflow(page, "restored expense");
	await expectNoAccessibilityViolations(page, "restored expense");

	// The correction raised her share by 1.500, and restoring brings exactly that share back.
	expect(await debtFromCamila(page)).toBe(debtWithExpense + 1_500);
	await page.goto(expenseUrl);
	await expect(page.getByRole("heading", { name })).toBeVisible();
});
