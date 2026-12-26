import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test("compares matching purchases only on request and opens the original expense", async ({
	page,
}) => {
	await signIn(page);
	const { participants } = await (await page.request.get("/api/participants")).json();
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const name = uniqueName("Café de grano");
	let latestId = "";
	for (const [day, amount, merchantName, merchantRut] of [
		["03", 2500, "Mercado La Estrella", "76.543.210-3"],
		["11", 2000, "Almacén del Sur", "76.123.456-0"],
	] as const) {
		const created = await page.request.post("/api/expenses", {
			data: {
				name: "Compra de café",
				expenseDate: `2026-12-${day}`,
				amountMinor: amount - 100,
				merchantName,
				merchantRut,
				kindId: kinds[0].id,
				paidByParticipantId: participants[0].id,
				participantIds: [participants[0].id],
				sendEmailNotifications: false,
				itemization: {
					discountMinor: 100,
					items: [
						{
							label: "CAFÉ MOL 250",
							netAmountMinor: amount,
							product: { name, brand: "Bosque", quantityUnit: "g", quantityMilli: 250000 },
						},
					],
				},
			},
		});
		expect(created.ok()).toBe(true);
		latestId = (await created.json()).id;
	}
	await page.goto("/expenses");
	await page.getByRole("link", { name: "Productos", exact: true }).press("Enter");
	const search = page.getByLabel("Producto, marca o código");
	await search.fill(name);
	await search.press("Enter");
	await expect(page.getByRole("heading", { name: "2 resultados" })).toBeVisible();
	await expectNoAccessibilityViolations(page, "product search");
	await page.getByRole("checkbox", { name: /Agrupar también/ }).press("Space");
	await page.getByRole("button", { name: "Buscar" }).press("Enter");
	const product = page.getByRole("link", { name: /Sugerencia por nombre/ });
	await expect(product).toContainText("Bajó 20 %");
	await product.press("Enter");
	await expect(page.getByRole("heading", { name })).toBeVisible();
	const shops = page.getByRole("region", { name: "Último precio por comercio" });
	await expect(shops).toContainText("$8.000 por kg");
	await expect(shops.getByRole("listitem")).toHaveCount(2);
	// Both shops have a RUT. It's the product without a code that needs the opt-in.
	await shops.getByRole("link", { name: "Dejar de comparar por nombre" }).press("Enter");
	await expect(shops.getByRole("listitem")).toHaveCount(1);
	const include = shops.getByRole("link", { name: "Comparar también por nombre" });
	await expect(include).toBeFocused();
	await include.press("Enter");
	await expect(shops.getByRole("listitem")).toHaveCount(2);
	const lines = page.getByRole("region", { name: "Líneas de las boletas" });
	await expect(lines).toContainText("Total final $1.900");
	await page.locator("summary", { hasText: "Cómo se calculan" }).press("Enter");
	await expect(page.getByText(/Convertimos gramos/)).toBeVisible();
	await expectNoHorizontalOverflow(page, "product history");
	await expectNoAccessibilityViolations(page, "product history");
	await lines.getByRole("link").first().click();
	await expect(page).toHaveURL(new RegExp(`/expenses/${latestId}$`));
});

test("adds merchants without a RUT from the product itself, only when asked", async ({ page }) => {
	await signIn(page);
	const { participants } = await (await page.request.get("/api/participants")).json();
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const name = uniqueName("Avena");
	for (const [day, merchantName] of [
		["04", "Feria Norte"],
		["12", "Almacén Azul"],
	]) {
		const created = await page.request.post("/api/expenses", {
			data: {
				name: "Compra de avena",
				expenseDate: `2026-12-${day}`,
				amountMinor: 1500,
				merchantName,
				kindId: kinds[0].id,
				paidByParticipantId: participants[0].id,
				participantIds: [participants[0].id],
				sendEmailNotifications: false,
				itemization: {
					discountMinor: 0,
					items: [
						{
							label: "AVENA 500",
							netAmountMinor: 1500,
							product: { name, gtin: "7801234567894", quantityUnit: "g", quantityMilli: 500000 },
						},
					],
				},
			},
		});
		expect(created.ok()).toBe(true);
	}
	const filters = { q: name, dateFrom: "2026-12-01", dateTo: "2026-12-31" };
	await page.goto(`/expenses/products?${new URLSearchParams(filters)}`);
	await page.getByRole("link", { name: /Código de barras 7801234567894/ }).press("Enter");
	const shops = page.getByRole("region", { name: "Último precio por comercio" });
	await expect(shops).toContainText("2 compras fuera de la comparación");
	await expect(shops).not.toContainText("Feria Norte");
	const strictUrl = page.url();
	const include = shops.getByRole("link", { name: "Comparar también por nombre" });
	await expect(include).toHaveAccessibleDescription(/podrían coincidir por error/);
	await include.press("Enter");

	await expect(shops).toContainText("Feria Norte");
	await expect(shops).toContainText("Almacén Azul");
	const expected = new URL(strictUrl);
	expected.searchParams.set("matchNames", "true");
	expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual(
		Object.fromEntries(expected.searchParams),
	);
	const exclude = shops.getByRole("link", { name: "Dejar de comparar por nombre" });
	await expect(exclude).toBeFocused();
	await expectNoHorizontalOverflow(page, "merchants matched by name");
	await expectNoAccessibilityViolations(page, "merchants matched by name");
	await exclude.press("Enter");
	await expect(shops).not.toContainText("Feria Norte");
	await expect(page).toHaveURL(strictUrl);
});
