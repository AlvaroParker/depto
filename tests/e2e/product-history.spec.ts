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
	for (const [day, amount, merchantName] of [
		["03", 2500, "Mercado La Estrella"],
		["11", 2000, "Almacén del Sur"],
	] as const) {
		const created = await page.request.post("/api/expenses", {
			data: {
				name: "Compra de café",
				expenseDate: `2026-12-${day}`,
				amountMinor: amount - 100,
				merchantName,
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
	await expect(page.getByRole("region", { name: "Último precio por comercio" })).toContainText(
		"$8.000 por kg",
	);
	const lines = page.getByRole("region", { name: "Líneas de las boletas" });
	await expect(lines).toContainText("Total final $1.900");
	await page.locator("summary", { hasText: "Cómo se calculan" }).press("Enter");
	await expect(page.getByText(/Convertimos gramos/)).toBeVisible();
	await expectNoHorizontalOverflow(page, "product history");
	await expectNoAccessibilityViolations(page, "product history");
	await lines.getByRole("link").first().click();
	await expect(page).toHaveURL(new RegExp(`/expenses/${latestId}$`));
});
