import { expect, type Locator, type Page, test } from "@playwright/test";
import type { ExpenseDetail } from "@/lib/types/expense";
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

const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

test("shows every newer file before replacing it", async ({ page }) => {
	await signIn(page);
	await fillPurchase(page, uniqueName("Ferretería"), "7410");
	await saveNewExpense(page);
	const expenseUrl = page.url();
	const attachElsewhere = async (filename: string) => {
		const response = await page.request.put(
			`/api/expenses/${new URL(expenseUrl).pathname.split("/").at(-1)}/receipt`,
			{
				data: pdf,
				headers: {
					"content-type": "application/pdf",
					"x-receipt-filename": filename,
					"x-receipt-size": String(pdf.byteLength),
				},
			},
		);
		expect(response.status()).toBe(200);
	};

	await page.getByRole("link", { name: "Editar" }).click();
	await page
		.getByLabel("Comprobante (opcional)")
		.setInputFiles({ buffer: pdf, mimeType: "application/pdf", name: "mio.pdf" });
	await attachElsewhere("de-camila.pdf");
	const save = page.getByRole("button", { name: "Guardar cambios" });
	await save.click();
	const dialog = page.getByRole("dialog", { name: "El comprobante cambió" });
	await expect(dialog.getByText("de-camila.pdf")).toBeVisible();
	await checkDialog(page, "changed receipt");

	// Another file arrives after the review, so agreeing to lose the first one is not enough.
	await attachElsewhere("de-trinidad.pdf");
	await dialog.getByRole("button", { name: "Reemplazar comprobante" }).click();
	await expect(dialog.getByText("de-trinidad.pdf")).toBeVisible();
	// A second Enter must not replace a different file before its details have been reviewed.
	await expect(dialog.getByRole("group", { name: /Revisa los dos archivos/ })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(dialog.getByText("de-trinidad.pdf")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
	await expect(save).toBeFocused();
	await page.goto(expenseUrl);
	await expect(page.getByRole("link", { name: /Ver de-trinidad\.pdf/ })).toBeVisible();
});

test("offers the stored expense when a correction no longer fits it", async ({ page }) => {
	await signIn(page);
	await fillPurchase(page, uniqueName("Feria"), "6000");
	await saveNewExpense(page);
	const url = `/api/expenses/${new URL(page.url()).pathname.split("/").at(-1)}`;
	const stored = (await (await page.request.get(url)).json()) as ExpenseDetail;
	const people = stored.shares.map(({ participant }) => participant.id);
	const correct = async (lines: string[]) => {
		const response = await page.request.patch(url, {
			data: {
				amountMinor: lines.length * 3000,
				expenseDate: stored.expenseDate,
				itemization: {
					items: lines.map((label) => ({ id: label, label, netAmountMinor: 3000 })),
				},
				kindId: stored.kind.id,
				name: stored.name,
				paidByParticipantId: stored.payer.id,
				participantIds: people,
			},
		});
		expect(response.status()).toBe(200);
	};
	await correct(["Pan", "Leche"]);

	await page.getByRole("link", { name: "Editar" }).click();
	const payer = page.getByLabel("¿Quién pagó?");
	await payer.selectOption({ label: "Camila" });
	await correct(["Pan", "Leche", "Queso"]);
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	const dialog = page.getByRole("dialog", { name: "Revisa la corrección" });
	const notice = dialog.getByRole("alert");
	await expect(notice).toBeFocused();
	await expect(notice).toContainText("Tu corrección ya no se puede aplicar al gasto actual.");
	await expect(notice).toContainText("Línea «Queso»");
	await checkDialog(page, "correction conflict");

	await dialog.getByRole("button", { name: "Seguir editando" }).click();
	await expect(payer.locator("option:checked")).toHaveText("Camila");
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	await dialog.getByRole("button", { name: "Cargar la versión actual" }).click();
	await expect(page.getByLabel("Nombre del producto 3")).toHaveValue("Queso");
	await expect(payer.locator("option:checked")).toHaveText("Alvaro");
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
	await expect(dialog.getByText(/Se liberan/)).toHaveCount(0);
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
	await expect(person(dialog, "Camila")).not.toContainText("Le quedan $3.000 a favor");
	await checkDialog(page, "refreshed correction review");
	await dialog.getByRole("button", { name: /Guardar (mi versión|cambios)/ }).click();
	await page.waitForURL(expenseUrl);
	await expect(page.getByText("$4.000").first()).toBeVisible();

	await page.getByRole("link", { name: "Editar" }).click();
	await page.route(
		"**/api/expenses/*/review",
		(route) => route.fulfill({ status: 503, json: { message: "No se pudo calcular." } }),
		{ times: 1 },
	);
	await page.getByRole("button", { name: "Eliminar gasto" }).click();
	const deletion = page.getByRole("dialog", { name: "¿Eliminar este gasto?" });
	await deletion.getByRole("button", { name: "Reintentar" }).focus();
	const { promise: waiting, resolve: showImpact } = Promise.withResolvers<void>();
	await page.route(
		"**/api/expenses/*/review",
		async (route) => {
			await waiting;
			await route.continue();
		},
		{ times: 1 },
	);
	await page.keyboard.press("Enter");
	try {
		await expect(deletion.getByRole("status")).toHaveText("Calculando a quién afecta…");
		await expect(deletion.locator(":focus")).toHaveCount(1);
	} finally {
		showImpact();
	}
	await expect(person(deletion, "Trinidad")).toContainText("$4.000");
	// The same key must never go from retrying the preview to confirming the deletion.
	const impact = deletion.getByRole("heading", { name: "Cambian 3 personas" });
	await expect(impact).toBeFocused();
	await expect(impact).toBeInViewport();
	await page.keyboard.press("Enter");
	await expect(impact).toBeFocused();
	await checkDialog(page, "deletion review");
	await expect(deletion.getByRole("button", { name: "Eliminar gasto" })).toBeDisabled();
	await deletion.getByRole("radio", { name: /Anular el monto/ }).check();
	await deletion.getByRole("button", { name: "Eliminar gasto" }).click();
	await expect(page).toHaveURL(/\/expenses$/);
});
