import { expect, test } from "@playwright/test";
import { saveNewExpense, selectExpenseParticipants, signIn, uniqueName } from "./helpers";
import { PNG_BYTES } from "../fixtures/files";

test("uploads, views, and replaces proof, and keeps earlier files after reopening", async ({
	page,
}) => {
	const expenseName = uniqueName("Pago con respaldo");
	await signIn(page, "camila");
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(expenseName);
	await page.getByLabel("Monto (CLP)").fill("9000");
	await selectExpenseParticipants(page, ["Alvaro", "Camila", "Trinidad"]);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await saveNewExpense(page);

	// Leave a second confirmation open against the original, unpaid share.
	const stale = await page.context().newPage();
	await stale.goto(page.url());
	await stale.getByRole("button", { name: "Marcar pagado: Camila" }).click();
	await stale.getByLabel("Comprobante de pago (opcional)").setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "otra.png",
	});

	// The receipt can finish uploading while the payment dialog is already open.
	const receipt = Promise.withResolvers<void>();
	await page.route(
		"**/api/expenses/*/receipt",
		async (route) => {
			await receipt.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	await page.getByLabel("Comprobante", { exact: true }).setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "compra.png",
	});
	await page.getByRole("button", { name: "Marcar pagado: Camila" }).click();
	await page.getByLabel("Comprobante de pago (opcional)").setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "transferencia.png",
	});
	receipt.resolve();
	await expect(
		page.getByRole("link", { name: /Ver compra\.png/i, includeHidden: true }),
	).toBeAttached();
	await expect(page.getByRole("dialog").getByText("transferencia.png")).toBeVisible();
	// A definite storage refusal lets the person retry with the same selection.
	await page.route(
		"**/api/expense-shares/*/proof",
		(route) =>
			route.fulfill({
				status: 503,
				json: {
					code: "PAYMENT_PROOF_NOT_SAVED",
					message: "Este intento no guardó el comprobante.",
				},
			}),
		{ times: 1 },
	);
	await page.getByRole("button", { name: "Marcar pagado y subir comprobante" }).click();
	await expect(page.getByRole("dialog").getByRole("alert")).toContainText("Este intento no guardó");
	await expect(page.getByRole("dialog").getByText("transferencia.png")).toBeVisible();
	await page.getByRole("button", { name: "Marcar pagado y subir comprobante" }).press("Enter");

	const proofLink = page.getByRole("link", { name: "Ver comprobante de pago de Camila" });
	await expect(proofLink).toBeVisible();
	const href = await proofLink.getAttribute("href");
	expect(href).toMatch(/\/expense-shares\/[^/]+\/proof$/);
	expect(await page.evaluate(async (url) => (await fetch(url)).status, href!)).toBe(200);

	await stale.getByRole("button", { name: "Marcar pagado y subir comprobante" }).click();
	await expect(stale.getByText(/El pago o su comprobante cambió/)).toBeVisible();
	await expect(stale.getByText("transferencia.png")).toBeVisible();
	await stale.getByRole("button", { name: "Marcar pendiente: Camila" }).click();

	const anonymous = await page.context().browser()!.newContext();
	expect((await anonymous.request.get(new URL(href!, page.url()).toString())).status()).toBe(401);
	await anonymous.close();

	await page.getByRole("button", { name: "Reemplazar comprobante: Camila" }).click();
	await expect(page.getByRole("dialog")).toHaveAccessibleDescription(
		/La parte de Camila .*figura pagada a Alvaro/,
	);
	await page
		.getByRole("dialog")
		.getByLabel("Comprobante de pago", { exact: true })
		.setInputFiles({
			buffer: Buffer.from(PNG_BYTES),
			mimeType: "image/png",
			name: "transferencia-final.png",
		});
	await page.getByRole("button", { exact: true, name: "Reemplazar comprobante" }).click();
	await expect(page.getByRole("button", { name: "Reemplazar comprobante: Camila" })).toBeFocused();
	await expect(page.getByText("transferencia-final.png")).toBeVisible();

	// The other tab reviewed the first proof. Its confirmation must leave the replacement intact.
	await stale.getByRole("button", { name: "Dejar pendiente" }).click();
	await expect(stale.getByText(/El pago o su comprobante cambió/)).toBeVisible();
	await expect(stale.getByText("transferencia-final.png")).toBeVisible();
	await stale.close();

	await page.getByRole("button", { name: "Marcar pendiente: Camila" }).click();
	await page.getByRole("button", { name: "Dejar pendiente" }).click();
	await expect(proofLink).not.toBeVisible();
	await page.getByRole("button", { name: "Marcar pagado: Camila" }).click();
	await expect(page.getByRole("dialog")).toContainText("del dinero que ya registraste");
	await page.keyboard.press("Escape");

	await page.getByText("Comprobantes anteriores (2)").click();
	for (const filename of ["transferencia.png", "transferencia-final.png"]) {
		const link = page.getByRole("link", { name: `Ver comprobante anterior ${filename}` });
		const file = await page.request.get((await link.getAttribute("href"))!);
		expect(file.ok()).toBe(true);
		expect(await file.body()).toEqual(Buffer.from(PNG_BYTES));
	}
});

test("asks for a new review when the expense is edited while its payment is open", async ({
	browser,
	page,
}) => {
	await signIn(page, "camila");
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(uniqueName("Pago con monto corregido"));
	await page.getByLabel("Monto (CLP)").fill("9000");
	await selectExpenseParticipants(page, ["Alvaro", "Camila", "Trinidad"]);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await saveNewExpense(page);
	await page.getByRole("button", { name: "Marcar pagado: Camila" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("Camila debe $3.000 a Alvaro.");

	const payerContext = await browser.newContext();
	try {
		const payerPage = await payerContext.newPage();
		await signIn(payerPage, "alvaro");
		await payerPage.goto(`${page.url()}/edit`);
		await payerPage.getByLabel("Monto (CLP)").fill("12000");
		await payerPage.getByRole("button", { name: "Guardar cambios" }).click();
		await payerPage.getByRole("dialog").getByRole("button", { name: "Guardar cambios" }).click();
		await payerPage.waitForURL(page.url());
	} finally {
		await payerContext.close();
	}

	// Nothing is recorded at the old amount, and the open dialog shows what is owed now.
	const confirm = dialog.getByRole("button", { name: "Marcar pagado sin comprobante" });
	await confirm.click();
	await expect(dialog.getByRole("alert")).toContainText("No registramos ningún pago");
	await expect(dialog).toContainText("Camila debe $4.000 a Alvaro.");
	await confirm.click();
	await expect(page.getByRole("button", { name: "Marcar pendiente: Camila" })).toBeVisible();
});
