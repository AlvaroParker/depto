import { expect, type Page, test } from "@playwright/test";
import { saveNewExpense, selectExpenseParticipants, signIn, uniqueName } from "./helpers";
import { PNG_BYTES } from "../fixtures/files";

test("marks a reimbursement paid and updates the dashboard", async ({ page }) => {
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	const expenseName = uniqueName("Reembolso");
	await signIn(page, "camila");
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(expenseName);
	await page.getByLabel("Monto (CLP)").fill("9000");
	await selectExpenseParticipants(page, ["Alvaro", "Camila", "Trinidad"]);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await saveNewExpense(page);
	const paidButton = page.getByRole("button", { name: "Marcar pagado: Camila" });
	await expect(paidButton).toBeVisible();
	await paidButton.click();
	await page.getByRole("button", { name: "Copiar datos bancarios" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"Alvaro\n18.972.631-7\nCuenta Corriente\n001234567\nBanco de Chile\nalvaro@example.com",
	);
	await page.getByRole("button", { name: "Marcar pagado sin comprobante" }).click();
	await expect(page.getByText("Reembolsado")).toBeVisible();
	await page.goto("/");
	await expect(page.getByRole("heading", { name: /deudas por persona/i })).toBeVisible();
	const recentExpenseCard = page.getByRole("link", { name: new RegExp(expenseName) });
	await expect(recentExpenseCard.getByText("Tu parte pagada", { exact: true })).toBeVisible();
});

test("pays every pending expense owed to one person from the dashboard", async ({
	browser,
	page,
}) => {
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await signIn(page, "alvaro");
	async function addExpense(tab: Page, amount: number) {
		await tab.goto("/expenses/new");
		await tab.getByLabel("Nombre del gasto").fill(uniqueName("Pago agrupado"));
		await tab.getByLabel("Monto (CLP)").fill(String(amount));
		await selectExpenseParticipants(tab, ["Alvaro", "Camila"]);
		await tab.getByLabel("¿Quién pagó?").selectOption({ label: "Camila" });
		await saveNewExpense(tab);
		return tab.url();
	}
	const expenseUrls = [await addExpense(page, 6000), await addExpense(page, 12000)];

	await page.goto("/");
	await page.getByRole("button", { name: /^Registrar pago total a Camila:/ }).click();
	const dialog = page.getByRole("dialog", { name: "Registrar pago a Camila" });
	await expect(dialog.getByText(/gastos por un total/)).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Pegar imagen" })).toHaveAccessibleDescription(
		/Todo el hogar podrá ver este archivo, incluso en el historial de pagos/,
	);
	await dialog.getByRole("button", { name: "Copiar datos bancarios" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"Camila\n9.068.826-K\nCuenta Vista\n009068826\nBanco Estado\ncamila@example.com",
	);
	await dialog.getByLabel("Comprobante de pago (opcional)").setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "pago.png",
	});
	// The upload commits, but the response ends before the browser can read the result.
	await page.route(
		"**/api/reimbursements/pay-all/*",
		async (route) => {
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			await route.fulfill({ response, body: "{" });
		},
		{ times: 1 },
	);
	const pay = dialog.getByRole("button", { name: /^Registrar \$.* con comprobante$/ });
	await pay.click();
	await expect(dialog.getByRole("alert")).toContainText("No pudimos confirmar");
	// Renewing the session must not turn a retry with this proof into a new payment.
	const renewed = await page.context().newPage();
	await addExpense(renewed, 3000);
	await page.context().clearCookies();
	await signIn(renewed, "alvaro");
	const newDebt = "Registrar pago total a Camila: $1.500";
	await expect(renewed.getByRole("button", { name: newDebt })).toBeVisible();
	await expect(page.getByRole("button", { name: newDebt, includeHidden: true })).toBeAttached();
	await renewed.close();
	await pay.press("Enter");
	await expect(dialog).not.toBeVisible();
	await expect(page.getByRole("status")).toContainText(
		"Este pago ya estaba registrado con comprobante",
	);
	await expect(page.getByRole("button", { name: newDebt })).toBeVisible();

	for (const url of expenseUrls) {
		await page.goto(url);
		await expect(page.getByText("Reembolsado")).toBeVisible();
		await expect(
			page.getByRole("link", { name: "Ver comprobante de pago de Alvaro" }),
		).toBeVisible();
	}

	// The file stays on the expense after reopening, even for a member outside the payment.
	await page.getByRole("button", { name: "Marcar pendiente: Alvaro" }).click();
	await page.getByRole("button", { name: "Dejar pendiente" }).click();
	await expect(page.getByRole("button", { name: "Marcar pagado: Alvaro" })).toBeVisible();
	const other = await browser.newContext();
	const viewer = await other.newPage();
	await signIn(viewer, "trinidad");
	await viewer.goto(page.url());
	await viewer.getByText("Comprobantes anteriores (1)").click();
	const previous = viewer.getByRole("link", { name: "Ver comprobante anterior pago.png" });
	await expect(previous).toBeVisible();
	const proof = await viewer.request.get((await previous.getAttribute("href"))!);
	expect(proof.status()).toBe(200);
	expect(await proof.body()).toEqual(Buffer.from(PNG_BYTES));
	await other.close();

	// Apply the existing bulk payment again. Do not leave unused money for the next payment.
	await page.getByRole("button", { name: "Marcar pagado: Alvaro" }).click();
	await expect(page.getByRole("dialog")).toContainText("Volveremos a aplicar");
	await page.getByRole("button", { name: "Marcar pagado sin comprobante" }).click();
	await expect(page.getByText("Reembolsado")).toBeVisible();
});

test("asks to confirm again when an expense changes during the payment review", async ({
	browser,
	page,
}) => {
	const expenseName = uniqueName("Pago revisado");
	const renamed = `${expenseName} corregido`;
	await signIn(page, "alvaro");
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(expenseName);
	await page.getByLabel("Monto (CLP)").fill("6000");
	await selectExpenseParticipants(page, ["Alvaro", "Camila"]);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Camila" });
	await saveNewExpense(page);
	const expenseUrl = page.url();
	await page.goto("/");
	await page.getByRole("button", { name: /^Registrar pago total a Camila:/ }).click();
	const dialog = page.getByRole("dialog", { name: "Registrar pago a Camila" });
	await expect(dialog.getByText(expenseName)).toBeVisible();

	// The total stays the same, so only the reviewed version reveals the correction.
	const otherContext = await browser.newContext();
	const otherPage = await otherContext.newPage();
	await signIn(otherPage, "camila");
	await otherPage.goto(`${expenseUrl}/edit`);
	await otherPage.getByLabel("Nombre del gasto").fill(renamed);
	await otherPage.getByRole("button", { name: "Guardar cambios" }).click();
	await expect(otherPage.getByRole("heading", { name: renamed })).toBeVisible();
	await otherContext.close();

	const pay = dialog.getByRole("button", { name: /^Registrar pago de \$/ });
	// Large text can make the payment heading taller than the visible sheet.
	// The review and confirmation must still be reachable below it.
	await page.setViewportSize({ width: 360, height: 390 });
	await page.evaluate(() => {
		document.documentElement.style.fontSize = "200%";
	});
	await pay.scrollIntoViewIfNeeded();
	await expect(pay).toBeInViewport({ ratio: 0.95 });
	await pay.click();
	await expect(dialog.getByRole("alert")).toContainText("El total sigue siendo");
	const changedExpense = dialog.getByRole("listitem").filter({ hasText: renamed });
	await expect(changedExpense).toContainText("Actualizado");
	await expect(changedExpense).toContainText(`Antes, ${expenseName} ·`);
	await expect(pay).toBeDisabled();
	await dialog.getByRole("checkbox", { name: /Revisé los cambios/ }).check();
	await pay.click();
	await expect(page.getByRole("status")).toContainText("Pago registrado");
	await page.goto(expenseUrl);
	await expect(page.getByText("Reembolsado")).toBeVisible();
});
