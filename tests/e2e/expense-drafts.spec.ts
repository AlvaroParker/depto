import { expect, type Page, test } from "@playwright/test";
import { selectExpenseParticipants, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

// Contrast is only meaningful once a transition ends, so the pages skip them.
test.use({ contextOptions: { reducedMotion: "reduce" } });

const receipt = {
	buffer: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF"),
	mimeType: "application/pdf",
	name: "boleta.pdf",
};

async function checkPage(page: Page, context: string) {
	await expectNoHorizontalOverflow(page, context);
	await expectNoAccessibilityViolations(page, context);
}

async function saveUnfinishedDraft(page: Page, name: string) {
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+$/);
}

test("takes an unfinished draft from saving to a single published expense", async ({ page }) => {
	const name = uniqueName("Supermercado");
	await signIn(page);
	await page.goto("/expenses/new");
	await page.locator('input[type="file"]').setInputFiles(receipt);
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.getByRole("button", { name: "Guardar borrador" }).click();

	await page.waitForURL(/\/expenses\/drafts\/[^/]+$/);
	const draftUrl = page.url();
	await expect(page.getByRole("heading", { name: "Lo que falta" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Publicar gasto" })).toHaveCount(0);
	await checkPage(page, "unfinished draft");

	// The expense history does not know about it, and the drafts list does.
	await page.goto(`/expenses?pending=all&q=${encodeURIComponent(name)}`);
	await expect(page.getByText("Todavía no hay gastos")).toBeVisible();
	await page.getByRole("link", { name: /Borradores/ }).click();
	await page.getByRole("link", { name: new RegExp(name) }).click();

	await page.getByRole("link", { name: "Indica el monto total." }).click();
	await expect(page.getByLabel("Monto (CLP)")).toBeFocused();
	await page.getByLabel("Monto (CLP)").fill("30001");
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await selectExpenseParticipants(page, ["Alvaro", "Camila"]);
	await checkPage(page, "draft editor");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();

	await expect(page.getByRole("heading", { name: "Así quedará dividido" })).toBeVisible();
	await expect(page.getByText("$15.001")).toBeVisible();
	await expect(page.getByText("$15.000")).toBeVisible();
	await checkPage(page, "draft ready to publish");
	await page.getByRole("button", { name: "Publicar gasto" }).click();

	await page.waitForURL(/\/expenses\/(?!drafts)[^/]+$/);
	const expenseUrl = page.url();
	await expect(page.getByRole("heading", { name })).toBeVisible();
	await expect(page.getByRole("link", { name: /Ver boleta\.pdf/ })).toBeVisible();

	// A link to the draft keeps working and leads to the expense it became.
	await page.goto(draftUrl);
	await page.waitForURL(expenseUrl);
});

test("shares a draft, resolves an edit made meanwhile, and discards it", async ({
	browser,
	page,
}) => {
	const name = uniqueName("Cena");
	await signIn(page);
	await saveUnfinishedDraft(page, name);
	const draftUrl = page.url();

	const context = await browser.newContext();
	const other = await context.newPage();
	await signIn(other, "camila");
	await other.goto(draftUrl);
	await expect(other.getByRole("heading", { name: "No encontramos lo que buscas" })).toBeVisible();
	await expect(other.getByText(name)).toHaveCount(0);

	await page.getByRole("button", { name: "Compartir con la casa" }).click();
	await expect(page.getByRole("button", { name: "Dejar de compartir" })).toBeVisible();

	await page.goto(`${draftUrl}/edit`);
	await page.getByLabel("Descripción (opcional)").fill("Con postre");

	await other.goto(`${draftUrl}/edit`);
	await other.getByLabel("Monto (CLP)").fill("12000");
	await other.getByRole("button", { exact: true, name: "Guardar" }).click();
	await expect(other.getByText("Borrador guardado.")).toBeVisible();

	// Both edits survive, because each person changed a different field.
	await page.getByRole("button", { exact: true, name: "Guardar" }).click();
	await expect(page.getByText("Camila guardó cambios mientras editabas")).toBeVisible();
	await checkPage(page, "draft conflict");
	await page.getByRole("button", { name: "Guardar mis cambios" }).click();
	await expect(page.getByLabel("Monto (CLP)")).toHaveValue("12000");
	await expect(page.getByLabel("Descripción (opcional)")).toHaveValue("Con postre");

	await other.goto(draftUrl);
	await expect(other.getByRole("button", { name: "Descartar borrador" })).toHaveCount(0);
	await context.close();

	await page.goto(draftUrl);
	await page.getByRole("button", { name: "Descartar borrador" }).click();
	await checkPage(page, "discard confirmation");
	await page.getByRole("button", { exact: true, name: "Descartar" }).click();
	await page.waitForURL("/expenses/drafts");
	await expect(page.getByText(name)).toHaveCount(0);
	await page.goto(draftUrl);
	await expect(page.getByText("Este borrador ya no existe")).toBeVisible();
});
