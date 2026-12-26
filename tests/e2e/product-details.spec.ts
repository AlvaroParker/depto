import { expect, test } from "@playwright/test";
import { publishCurrentDraft, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test.use({ contextOptions: { reducedMotion: "reduce" } });

test("keeps the whole measurement until an ambiguous entry is corrected or removed", async ({
	page,
}) => {
	await signIn(page);
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(uniqueName("Envases"));
	await page.getByRole("radio", { name: /Por productos/ }).check();
	await page.getByLabel("Nombre del producto 1").fill("Leche");
	await page.getByRole("button", { name: /^Detalles del producto 1/ }).click();
	const details = page.getByRole("group", { name: "Detalles del producto 1" });
	const quantity = details.getByLabel("Cantidad", { exact: true });
	const size = details.getByLabel("Contenido del envase");
	const count = details.getByLabel("Envases por pack");
	await quantity.fill("1");
	await size.pressSequentially("2x500 g");
	await size.blur();
	await expect(size).toHaveValue("2x500 g");
	await expect(size).toHaveAttribute("aria-invalid", "true");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(size).toBeFocused();
	await expect(page).toHaveURL(/\/expenses\/new$/);
	await page.getByRole("radio", { name: /Partes iguales/ }).check();
	await page.getByRole("radio", { name: /Por productos/ }).check();
	await expect(size).toHaveValue("2x500 g");
	await size.selectText();
	await page.keyboard.type("500");
	await expect(size).toBeFocused();
	await expect(size).toHaveValue("500");
	await size.fill("1 L");
	await quantity.clear();
	await quantity.pressSequentially("1 lb");
	await quantity.press("Tab");
	await expect(quantity).toHaveValue("1 lb");
	await expect(quantity).toHaveAttribute("aria-invalid", "true");
	await quantity.fill("1 k");
	await quantity.press("Escape");
	await expect(quantity).toBeFocused();
	await expect(quantity).toHaveValue("1 k");
	await quantity.fill("1 un");
	await count.pressSequentially("6,5");
	await count.blur();
	await expect(count).toHaveValue("6,5");
	await expect(count).toHaveAttribute("aria-invalid", "true");
	await details.getByRole("button", { name: "Quitar detalles" }).click();
	await expect(details).toHaveCount(0);
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+$/);
});

test("adds product details to a receipt without slowing down or changing its lines", async ({
	page,
}) => {
	await signIn(page);
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(uniqueName("Verdulería"));
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await page.getByRole("radio", { name: /Por productos/ }).check();

	// The details never get in the way of typing names and prices.
	await page.getByLabel("Nombre del producto 1").focus();
	for (const text of ["Tomate", "1483", "Leche", "2180"]) {
		await page.keyboard.type(text);
		await page.keyboard.press("Enter");
	}
	await expect(page.getByLabel("Nombre del producto 3")).toBeFocused();
	const lines = page.getByRole("region", { name: "Líneas de la boleta" });
	await lines.getByRole("button", { name: "Usar $3.663 como total" }).click();

	const tomatoes = page.getByRole("button", { name: /^Detalles del producto 1/ });
	await tomatoes.press("Enter");
	const details = page.getByRole("group", { name: "Detalles del producto 1" });
	await details.getByLabel("Cantidad", { exact: true }).pressSequentially("0,745 kg");
	await expect(details.getByLabel("Unidad de la cantidad")).toHaveValue("kg");
	// Nobody guesses a price with decimals, and closing the panel would hide what is wrong.
	const unitPrice = details.getByLabel("Precio impreso por kg");
	await unitPrice.fill("1.990,50");
	await page.keyboard.press("Escape");
	await expect(unitPrice).toBeFocused();
	await expect(unitPrice).toHaveValue("1.990,50");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(unitPrice).toHaveAttribute("aria-invalid", "true");
	await expect(page).toHaveURL(/\/expenses\/new$/);
	await unitPrice.fill("1990");
	await expect(details.getByText("≈ $1.991 por kg")).toBeVisible();
	await details.getByLabel("Código de barras").fill("7801234567891");
	await expectNoHorizontalOverflow(page, "product details");
	await expectNoAccessibilityViolations(page, "product details");
	await page.keyboard.press("Escape");
	await expect(details).toHaveCount(0);
	await expect(tomatoes).toBeFocused();

	// The example on the package field is in litres even when the selector starts in grams.
	await page.getByRole("button", { name: /^Detalles del producto 2/ }).click();
	const milk = page.getByRole("group", { name: "Detalles del producto 2" });
	await milk.getByLabel("Cantidad", { exact: true }).fill("1");
	await milk.getByLabel("Contenido del envase").fill("1 L");
	await milk.getByLabel("Contenido del envase").blur();
	await expect(milk.getByLabel("Unidad del contenido")).toHaveValue("l");
	await expect(milk.getByText(/\$2\.180 por\s+L/)).toBeVisible();

	// A wrong code can wait in a draft, and the review leads back to the field itself.
	await page.getByLabel("RUT del comercio").fill("76.543.210-0");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+$/);
	await page.getByRole("link", { name: "«Tomate»: Revisa los detalles del producto." }).click();
	await expect(page.getByLabel("Código de barras")).toBeFocused();
	await page.getByLabel("Código de barras").fill("7801234567894");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();
	await page.getByRole("link", { name: "RUT del comercio inválido." }).click();
	await expect(page.getByLabel("RUT del comercio")).toBeFocused();
	await page.getByLabel("RUT del comercio").fill("76.543.210-3");
	await page.getByRole("button", { name: "Guardar y revisar" }).click();
	await publishCurrentDraft(page);

	const receipt = page.getByRole("tabpanel", { name: /Toda la compra/ });
	await receipt.locator("summary", { hasText: "Tomate" }).click();
	await expect(receipt.getByText("Precio impreso por kg")).toBeVisible();
	await expect(receipt.getByText("7801234567894")).toBeVisible();
	await receipt.locator("summary", { hasText: "Leche" }).click();
	await expect(receipt.getByText(/\$2\.180 por\s+L/).first()).toBeVisible();
	await expect(page.getByText("Cuadra exacto: las partes de todos suman $3.663.")).toBeVisible();
	// Next puts the title back a moment after moving to another page.
	await expect(page).toHaveTitle(/.+/);
	await expectNoAccessibilityViolations(page, "recorded product details");
});

test("explains an invalid price beside it while the details stay open on a phone", async ({
	page,
}) => {
	await page.setViewportSize({ width: 360, height: 800 });
	await signIn(page);
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(uniqueName("Pan"));
	await page.getByRole("radio", { name: /Por productos/ }).check();
	await page.getByLabel("Nombre del producto 1").fill("Pan");
	await page.getByRole("button", { name: /^Detalles del producto 1/ }).click();
	const details = page.getByRole("group", { name: "Detalles del producto 1" });
	const size = details.getByLabel("Contenido del envase");
	await size.fill("500 g");
	const price = page.getByLabel("Precio del producto 1");
	await price.pressSequentially("12,50");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(price).toBeFocused();
	await expect(price).toHaveValue("12,50");
	await expect(price).toHaveAccessibleDescription(/precio en pesos enteros/);
	await expect(size).toHaveValue("500");
	await expect(size).toHaveAttribute("aria-invalid", "false");
	const message = page.getByText("Escribe el precio en pesos enteros, como 1.290.");
	await expect(message).toBeInViewport({ ratio: 1 });
	const [priceBox, messageBox, detailsBox] = await Promise.all(
		[price, message, details].map(async (part) => (await part.boundingBox())!),
	);
	expect(messageBox.y).toBeGreaterThanOrEqual(priceBox.y + priceBox.height);
	expect(messageBox.y + messageBox.height).toBeLessThanOrEqual(detailsBox.y);
	// The bars over the lines do not cover it either.
	expect(
		await message.evaluate((node) => {
			const { left, top, height } = node.getBoundingClientRect();
			return node.contains(document.elementFromPoint(left + 12, top + height / 2));
		}),
	).toBe(true);
	await expectNoAccessibilityViolations(page, "invalid price with details");

	// A wrong measurement keeps its own message in the details.
	await price.fill("1250");
	await size.fill("2x500 g");
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await expect(size).toBeFocused();
	await expect(size).toHaveAccessibleDescription("Usa una medida, como 500 g.");
	await expect(price).toHaveAttribute("aria-invalid", "false");
	await expect(message).toHaveCount(0);
});
