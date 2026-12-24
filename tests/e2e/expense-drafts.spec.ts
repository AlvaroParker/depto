import { expect, type Page, test } from "@playwright/test";
import {
	pressHistoryButton,
	publishCurrentDraft,
	selectExpenseParticipants,
	signIn,
	uniqueName,
} from "./helpers";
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

async function shareAndEdit(page: Page, name: string) {
	await saveUnfinishedDraft(page, name);
	const draftUrl = page.url();
	await page.getByRole("button", { name: "Compartir con la casa" }).click();
	await expect(page.getByRole("button", { name: "Dejar de compartir" })).toBeVisible();
	await page.getByRole("link", { exact: true, name: "Editar" }).click();
	await page.waitForURL(`${draftUrl}/edit`);
	return draftUrl;
}

const saveButton = (page: Page) => page.getByRole("button", { exact: true, name: "Guardar" });

/** The server does the work, and the next such request from this page never hears about it. */
async function loseNextAnswer(page: Page, method: "PATCH" | "POST", url: string) {
	await page.route(
		url,
		async (route) => {
			expect(route.request().method()).toBe(method);
			expect((await route.fetch()).ok()).toBe(true);
			await route.abort();
		},
		{ times: 1 },
	);
}

test("asks before Back drops unsaved edits and recovers them when it cannot ask", async ({
	page,
}) => {
	const name = uniqueName("Feria");
	await signIn(page);
	const draftUrl = await shareAndEdit(page, name);
	const description = page.getByLabel("Descripción (opcional)");

	await description.fill("Con frutas");
	await page.getByLabel("Monto (CLP)").fill("39.990,00");
	await saveButton(page).click();
	await expect(page.getByLabel("Monto (CLP)")).toBeFocused();
	await expect(page.getByText(/sin decimales/)).toBeVisible();
	const question = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
	await pressHistoryButton(page, -1);
	await question;
	expect(page.url()).toBe(`${draftUrl}/edit`);

	// Pressing Back again without touching the page gets through, so nobody is trapped. Looking at
	// the page here would count as touching it: Playwright evaluates locators as a user gesture.
	await pressHistoryButton(page, -1);
	await expect(page.getByRole("heading", { name: "Lo que falta" })).toBeVisible();
	await expect(page.getByRole("link", { name: "Retomar mis cambios" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Descartar borrador" })).toHaveCount(0);
	await pressHistoryButton(page, 1);
	await expect(page.getByText("Recuperamos los cambios que no habías guardado.")).toBeVisible();
	await expect(description).toHaveValue("Con frutas");
	await expect(page.getByLabel("Monto (CLP)")).toHaveValue("39.990,00");
	await checkPage(page, "recovered edits");

	// Leaving through a link is a decision, so those edits do not come back.
	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("link", { name: "← Volver al borrador" }).click();
	await expect(page).toHaveURL(draftUrl);
	await page.getByRole("link", { exact: true, name: "Editar" }).click();
	await expect(description).toHaveValue("");
	await expect(page.getByText("Recuperamos los cambios")).toHaveCount(0);
});

test("keeps what is written while a save is on its way", async ({ page }) => {
	await signIn(page);
	const draftUrl = await shareAndEdit(page, uniqueName("Ferretería"));
	let finishSave = () => {};
	const held = new Promise<void>((resolve) => (finishSave = resolve));
	await page.route("**/api/expense-drafts/*", async (route) => {
		if (route.request().method() === "PATCH") await held;
		await route.continue();
	});

	const description = page.getByLabel("Descripción (opcional)");
	await description.fill("Clavos");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();
	await description.fill("Clavos y pintura");
	finishSave();

	await expect(page.getByText("Lo que escribiste después sigue sin guardar.")).toBeVisible();
	await expect(page).toHaveURL(`${draftUrl}/edit`);
	await expect(description).toHaveValue("Clavos y pintura");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();
	await page.waitForURL(draftUrl);
	await expect(page.getByText("Clavos y pintura")).toBeVisible();
});

test("asks which amount to keep when two people change it", async ({ browser, page }) => {
	await signIn(page);
	const draftUrl = await shareAndEdit(page, uniqueName("Asado"));
	await page.getByLabel("Monto (CLP)").fill("20000");
	await page.getByLabel("Descripción (opcional)").fill("Con carbón");

	const context = await browser.newContext();
	const other = await context.newPage();
	await signIn(other, "camila");
	await other.goto(`${draftUrl}/edit`);
	await other.getByLabel("Monto (CLP)").fill("12000");
	await other.getByLabel("¿Quién pagó?").selectOption({ label: "Camila" });
	await saveButton(other).click();
	await expect(other.getByText("Borrador guardado.")).toBeVisible();
	await context.close();

	await saveButton(page).click();
	const conflict = page.getByRole("region", { name: "Camila guardó cambios mientras editabas" });
	const amount = conflict.getByRole("group", { name: "Monto" });
	await expect(amount.getByRole("radio", { name: "Guardado por Camila $12.000" })).toBeVisible();
	await expect(conflict.getByText("Descripción: Con carbón")).toBeVisible();
	await expect(conflict.getByText("Quién pagó: Camila")).toBeVisible();
	await checkPage(page, "draft conflict with a choice");

	await conflict.getByRole("button", { name: "Guardar lo elegido" }).click();
	await expect(conflict.getByText("Elige una opción para guardar.")).toBeVisible();
	await amount.getByRole("radio", { name: "Tu cambio $20.000" }).check();
	await conflict.getByRole("button", { name: "Guardar lo elegido" }).click();

	await expect(page.getByText(/Borrador guardado\. También incluye/)).toBeVisible();
	await page.goto(`${draftUrl}/edit`);
	await expect(page.getByLabel("Monto (CLP)")).toHaveValue("20000");
	await expect(page.getByLabel("¿Quién pagó?").locator("option:checked")).toHaveText("Camila");
	await expect(page.getByLabel("Descripción (opcional)")).toHaveValue("Con carbón");
});

test("asks what a paid mark settles when someone else changes the total", async ({
	browser,
	page,
}) => {
	await signIn(page);
	const draftUrl = await shareAndEdit(page, uniqueName("Arriendo"));
	await page.getByLabel("Monto (CLP)").fill("20000");
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await selectExpenseParticipants(page, ["Alvaro", "Camila"]);
	await saveButton(page).click();
	await expect(page.getByText("Borrador guardado.")).toBeVisible();
	const paid = page
		.getByRole("group", { name: "¿Quién ya pagó su parte?" })
		.getByRole("checkbox", { name: /Camila/ });
	await paid.check();

	const context = await browser.newContext();
	const other = await context.newPage();
	await signIn(other, "camila");
	await other.goto(`${draftUrl}/edit`);
	await other.getByLabel("Monto (CLP)").fill("40000");
	await saveButton(other).click();
	await expect(other.getByText("Borrador guardado.")).toBeVisible();
	await context.close();

	await saveButton(page).click();
	const choice = page.getByRole("group", { name: "Monto, división y quién ya pagó" });
	await expect(choice.getByRole("radio", { name: /Tu cambio/ })).not.toBeChecked();
	await expect(choice.getByText("Ya pagó su parte: Camila $10.000")).toBeVisible();
	await expect(choice.getByText("Ya pagó su parte: Nadie")).toBeVisible();
	await checkPage(page, "draft conflict with a paid mark");
	await choice.getByRole("radio", { name: /Guardado por Camila/ }).check();
	await page.getByRole("button", { name: "Guardar lo elegido" }).click();
	await expect(page.getByLabel("Monto (CLP)")).toHaveValue("40000");
	await expect(paid).not.toBeChecked();
});

test("recognises its own save when the answer is lost", async ({ page }) => {
	await signIn(page);
	const draftUrl = await shareAndEdit(page, uniqueName("Veterinaria"));
	const description = page.getByLabel("Descripción (opcional)");
	await description.fill("Vacuna");
	await page.getByLabel("Monto (CLP)").fill("30.000");
	await loseNextAnswer(page, "PATCH", "**/api/expense-drafts/*");
	await saveButton(page).click();
	await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toBeVisible();

	await description.fill("Vacuna y control");
	await saveButton(page).click();
	await expect(page.getByText("Borrador guardado.")).toBeVisible();
	await expect(page.getByRole("region", { name: /guardó cambios/ })).toHaveCount(0);
	await page.goto(draftUrl);
	await expect(page.getByText("Vacuna y control")).toBeVisible();
	await expect(page.getByText("$30.000").first()).toBeVisible();
});

test("leaves a draft alone when its first save is repeated after it changed", async ({
	context,
	page,
}) => {
	const name = uniqueName("Mudanza");
	await signIn(page);
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.locator('input[type="file"]').setInputFiles(receipt);
	await loseNextAnswer(page, "POST", "**/api/expense-drafts");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toBeVisible();

	// The draft does exist, and the same person goes on with it in another tab.
	const other = await context.newPage();
	await other.goto("/expenses/drafts");
	await other.getByRole("link", { name: new RegExp(name) }).click();
	await other.getByRole("link", { exact: true, name: "Editar" }).click();
	await other.getByLabel("Descripción (opcional)").fill("Con flete");
	await saveButton(other).click();
	await expect(other.getByText("Borrador guardado.")).toBeVisible();
	await other.close();

	await page.getByRole("button", { name: "Guardar borrador" }).click();
	const explanation = page.getByRole("alert").filter({ hasText: "Conservamos su última versión" });
	await expect(explanation).toContainText("No subimos «boleta.pdf»");
	await expect(page.getByLabel("Nombre del gasto")).toBeDisabled();
	await checkPage(page, "first save of a changed draft");
	await page.getByRole("link", { name: "Abrir el borrador guardado" }).click();
	await expect(page.getByRole("button", { name: "Elegir archivo" })).toBeFocused();
	await expect(page.getByLabel("Descripción (opcional)")).toHaveValue("Con flete");
	await expect(page.getByRole("link", { name: "Ver boleta.pdf" })).toHaveCount(0);
});

test("confirms replacing or removing the file, and saves it apart from the form", async ({
	page,
}) => {
	await signIn(page);
	await page.goto(await shareAndEdit(page, uniqueName("Farmacia")));
	// The review page links straight to the file, and focus lands on a button people can see.
	await page.getByRole("link", { name: "editar el borrador" }).click();
	await expect(page.getByRole("button", { name: "Elegir archivo" })).toBeFocused();
	// A direct visit to the receipt fragment starts with server-rendered controls.
	await page.reload();
	await expect(page.getByRole("button", { name: "Elegir archivo" })).toBeFocused();
	await page.getByLabel("Descripción (opcional)").fill("Sin guardar");
	await page.locator('input[type="file"]').setInputFiles(receipt);
	await expect(page.getByText("Guardamos «boleta.pdf». Los demás cambios siguen")).toBeVisible();
	await expect(page.getByText("Tienes cambios sin guardar.")).toBeVisible();

	// Pasting over a stored file asks first, the same as choosing one.
	const replace = page.getByRole("dialog", { name: "¿Reemplazar el comprobante?" });
	const pasteImage = () =>
		page.getByRole("button", { name: "Pegar imagen" }).evaluate((button) => {
			const clipboardData = new DataTransfer();
			const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			clipboardData.items.add(new File([signature], "foto.png", { type: "image/png" }));
			button.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
		});
	await pasteImage();
	await expect(replace).toContainText("todas las personas de la casa");
	await expect(replace).toContainText("boleta.pdf");
	await expect(replace).toContainText("foto.png");
	await checkPage(page, "replace confirmation");
	await replace.getByRole("button", { name: "Conservar el actual" }).click();
	await expect(page.getByRole("link", { name: "Ver boleta.pdf" })).toBeVisible();
	await pasteImage();
	await replace.getByRole("button", { exact: true, name: "Reemplazar" }).click();
	await expect(page.getByRole("link", { name: "Ver foto.png" })).toBeVisible();

	await page.getByRole("button", { name: "Quitar comprobante" }).click();
	const remove = page.getByRole("dialog", { name: "¿Quitar el comprobante?" });
	await expect(remove).toContainText("foto.png");
	await remove.getByRole("button", { exact: true, name: "Quitar" }).click();
	await expect(page.getByText("Quitamos «foto.png».")).toBeVisible();
	await expect(page.getByRole("link", { name: "Ver foto.png" })).toHaveCount(0);
	// The file reached storage, but its updated draft did not reach the editor intact.
	await page.route(
		"**/api/expense-drafts/*/receipt?*",
		async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.fulfill({ response, body: '{"draft":' });
		},
		{ times: 1 },
	);
	await page.locator('input[type="file"]').setInputFiles(receipt);
	await expect(
		page.getByText(/No pudimos confirmar el cambio\. Revisa el comprobante/),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Elegir archivo" })).toBeEnabled();
	await expect(page.getByLabel("Descripción (opcional)")).toHaveValue("Sin guardar");
	await page.reload();
	await expect(page.getByRole("link", { name: "Ver boleta.pdf" })).toBeVisible();
});

test("takes an unfinished draft from saving to a single published expense", async ({ page }) => {
	const name = uniqueName("Supermercado");
	await signIn(page);
	await page.goto("/expenses/new");
	await page.locator('input[type="file"]').setInputFiles(receipt);
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.getByLabel("Monto (CLP)").fill("30.0");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(page.getByLabel("Monto (CLP)")).toBeFocused();
	await page.getByLabel("Monto (CLP)").clear();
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
	await page.getByLabel("Monto (CLP)").fill("$30.001");
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await selectExpenseParticipants(page, ["Alvaro", "Camila"]);
	await page.getByLabel("Montos específicos").check();
	const share = page.getByLabel("Monto de Camila");
	await share.fill("150,00");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();
	await expect(share).toBeFocused();
	await expect(share).toHaveValue("150,00");
	await page.getByLabel("Partes iguales").check();
	await checkPage(page, "draft editor");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();

	await expect(page.getByRole("heading", { name: "Así quedará dividido" })).toBeVisible();
	await expect(page.getByText("$15.001")).toBeVisible();
	await expect(page.getByText("$15.000")).toBeVisible();
	await checkPage(page, "draft ready to publish");
	const other = await page.context().newPage();
	await other.goto(draftUrl);
	await expect(other.getByRole("button", { name: "Publicar gasto" })).toBeVisible();
	await publishCurrentDraft(page);

	const expenseUrl = page.url();
	await expect(page.getByRole("heading", { name })).toBeVisible();
	await expect(page.getByRole("link", { name: /Ver boleta\.pdf/ })).toBeVisible();

	// A link to the draft keeps working and leads to the expense it became.
	await page.goto(draftUrl);
	await page.waitForURL(expenseUrl);

	// Another open tab can get a successful replay after the published purchase was deleted.
	expect((await page.request.delete(`/api${new URL(expenseUrl).pathname}`)).status()).toBe(204);
	await other.getByRole("button", { name: "Publicar gasto" }).click();
	const removed = other.getByRole("heading", { name: "El gasto publicado se eliminó" });
	await expect(removed).toBeVisible();
	await expect(other).toHaveURL(draftUrl);
	await other.reload();
	await expect(removed).toBeVisible();
	await other.close();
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
	const tap = { detail: 1, clientX: 463, clientY: 285 };
	await page.getByRole("button", { name: "Descartar borrador" }).dispatchEvent("click", tap);
	const discard = page.getByRole("button", { exact: true, name: "Descartar" });
	await discard.dispatchEvent("click", tap);
	await checkPage(page, "discard confirmation");
	await expect(discard).toBeEnabled();
	await discard.press("Enter");
	await page.waitForURL("/expenses/drafts");
	await expect(page.getByText(name)).toHaveCount(0);
	await page.goto(draftUrl);
	await expect(page.getByText("Este borrador ya no existe")).toBeVisible();
});
