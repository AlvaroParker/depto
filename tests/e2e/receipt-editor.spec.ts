import { expect, type Page, test } from "@playwright/test";
import { pressHistoryButton, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test.use({ contextOptions: { reducedMotion: "reduce" } });

const originalImage = {
	buffer: Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	),
	mimeType: "image/png",
	name: "boleta.png",
};

/** A supermarket receipt: 36 plain products, one with an offer, a charge and a card discount. */
const groceries = [
	...Array.from({ length: 36 }, (_, index) => `Producto ${index + 1}\t1.000`),
	"Café en grano 8.990",
	"Oferta -2.000",
	"Alimento gato 12.000",
	"+ Despacho 2.990",
	"Descuento tarjeta -3.000",
	"Total 54.980",
];

const editor = (page: Page) => page.getByRole("region", { name: "Líneas de la boleta" });

async function checkPage(page: Page, context: string) {
	await expectNoHorizontalOverflow(page, context);
	await expectNoAccessibilityViolations(page, context);
}

async function expectPeople(page: Page, amounts: Record<string, string>) {
	// Phones keep the amounts behind a button. Wide screens always show them.
	const toggle = editor(page).getByRole("button", { name: "Por persona" });
	if (await toggle.isVisible()) await toggle.click();
	const totals = editor(page).getByLabel("Lo que le toca a cada persona").filter({ visible: true });
	for (const [name, amount] of Object.entries(amounts))
		await expect(totals.locator("div").filter({ hasText: name })).toContainText(amount);
	if (await toggle.isVisible()) await toggle.click();
}

async function choosePeople(page: Page, names: string[]) {
	const picker = page.getByRole("dialog");
	for (const name of names) await picker.getByRole("checkbox", { name }).press("Space");
	await page.keyboard.press("Enter");
	await expect(picker).toHaveCount(0);
}

test("turns a pasted supermarket receipt into exact shares, through a draft", async ({ page }) => {
	const name = uniqueName("Supermercado");
	await signIn(page);
	await page.goto("/expenses/new");
	await page.getByLabel("Nombre del gasto").fill(name);
	await page.locator("#receipt").setInputFiles(originalImage);
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await page.getByRole("radio", { name: /Por productos/ }).check();

	// One line cannot be read. The rest goes in and that one stays to be corrected.
	await editor(page).getByRole("button", { name: "Pegar líneas" }).click();
	const paste = page.getByRole("textbox", { name: "Pega o escribe una línea por producto" });
	await paste.fill([...groceries, "Pan sin precio"].join("\n"));
	await expect(page.getByText("Falta el precio al final, como 1.290.")).toBeVisible();
	await checkPage(page, "paste preview");
	await page.getByRole("button", { name: "Agregar 39 líneas" }).click();
	await expect(paste).toHaveValue("Pan sin precio");
	await page.getByRole("button", { exact: true, name: "Descartar" }).click();
	await expect(page.getByLabel("Total de la boleta (CLP)")).toHaveValue("54980");
	await expect(editor(page).getByText("Cuadra con el total")).toBeVisible();

	// Several lines for two people, and one product for a single person.
	await editor(page).getByRole("checkbox", { name: "Seleccionar producto 1: Producto 1" }).check();
	await editor(page)
		.getByRole("checkbox", { name: "Seleccionar producto 6: Producto 6" })
		.click({ modifiers: ["Shift"] });
	const assign = editor(page).getByRole("button", { name: /Asignar/ });
	// Leaving with Escape changes nothing and keeps the lines chosen.
	await assign.click();
	await page.getByRole("dialog").getByRole("checkbox", { name: "Trinidad" }).press("Space");
	await page.keyboard.press("Escape");
	await expect(assign).toBeFocused();
	await expect(
		editor(page).getByRole("button", { name: "Personas del producto 6: todos" }),
	).toBeVisible();
	// From a line far from the bar, Enter opens the same choice.
	await editor(page).getByRole("checkbox", { name: "Seleccionar producto 6: Producto 6" }).focus();
	await page.keyboard.press("Enter");
	await choosePeople(page, ["Alvaro", "Camila"]);
	await expect(editor(page).getByRole("checkbox", { name: /producto 6:/ })).toBeFocused();
	await editor(page).getByRole("button", { name: "Personas del producto 38: todos" }).click();
	await choosePeople(page, ["Trinidad"]);
	await expect(
		editor(page).getByRole("button", { name: "Personas del producto 6: Alvaro, Camila" }),
	).toBeVisible();
	await checkPage(page, "receipt lines");

	// An unfinished line can be kept in a draft, and the review leads back to it.
	await editor(page).getByRole("button", { name: "Agregar producto" }).click();
	await expect(page.getByLabel("Nombre del producto 39")).toBeFocused();
	await page.keyboard.type("Servilletas");
	await page.getByRole("button", { name: "Guardar gasto" }).click();
	await expect(editor(page).getByRole("alert")).toHaveText(
		"Termina las líneas marcadas antes de guardar.",
	);
	await expect(page.getByLabel("Precio del producto 39")).toBeFocused();
	await page.getByRole("button", { name: "Guardar borrador" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+$/);
	await page.getByRole("link", { name: "«Servilletas»: Falta el precio." }).click();
	await expect(page.getByLabel("Precio del producto 39")).toBeFocused();
	await expect(page.getByLabel("Descuento del producto 37")).toHaveValue("2.000");
	await page.getByRole("button", { name: "Quitar producto 39: Servilletas" }).click();
	// Undo must not displace the paste action on a phone with an original attached.
	await expect(editor(page).getByRole("button", { name: "Deshacer" })).toBeVisible();
	await editor(page).getByRole("button", { name: "Pegar líneas" }).click();
	await expect(paste).toBeVisible();
	await editor(page).getByRole("button", { name: "Pegar líneas" }).click();
	await page.getByRole("button", { name: "Guardar y revisar" }).click();

	await expect(page.getByRole("heading", { name: "Así quedará dividido" })).toBeVisible();
	await page.getByRole("button", { name: "Publicar gasto" }).click();
	await page.waitForURL(/\/expenses\/(?!drafts)[^/]+$/);
	const detail = page.getByRole("region", { name: "Detalle de la compra" });
	await expect(detail.getByText("38 productos y 1 cargo")).toBeVisible();
	await expect(detail.getByText("Cuadra exacto: las partes de todos suman $54.980.")).toBeVisible();
	await expect(page.getByRole("link", { name: /Ver boleta\.png/ })).toBeVisible();
});

test("edits a recorded receipt without overwriting a newer version", async ({ page }) => {
	await signIn(page);
	await page.locator('a[href="/expenses/new"]:visible').first().click();
	await page.getByLabel("Nombre del gasto").fill(uniqueName("Feria"));
	await page.getByLabel("¿Quién pagó?").selectOption({ label: "Alvaro" });
	await page.getByRole("radio", { name: /Por productos/ }).check();
	// Other tests add people to this home, and the amounts below are for three.
	const people = page.getByRole("group", { name: "¿Entre quiénes se divide?" });
	for (const person of await people.getByRole("checkbox").all()) await person.uncheck();
	for (const name of ["Alvaro", "Camila", "Trinidad"])
		await people.getByRole("checkbox", { name }).check();

	// Typed with the keyboard alone: Enter goes from the name to the price and on to a new line.
	await page.getByLabel("Nombre del producto 1").focus();
	for (const text of ["Tomate", "3000", "Palta", "6000"]) {
		await page.keyboard.type(text);
		await page.keyboard.press("Enter");
	}
	// The new expense has no stored draft to return to. Back must ask before dropping the lines.
	const question = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
	await pressHistoryButton(page, -1);
	await question;
	await expect(page.getByLabel("Nombre del producto 2")).toHaveValue("Palta");
	await editor(page).getByRole("button", { name: "Usar $9.000 como total" }).click();
	await page.getByRole("button", { name: "Guardar gasto" }).click();
	await page.waitForURL(/\/expenses\/(?!new)[^/]+$/);
	const expenseUrl = page.url();

	await page.goto(`${expenseUrl}/edit`);
	const other = await page.context().newPage();
	await other.goto(`${expenseUrl}/edit`);
	await other.getByLabel("Descripción (opcional)").fill("Puesto 12");
	await other.getByRole("button", { name: "Guardar cambios" }).click();
	await other.waitForURL(expenseUrl);

	await page.getByRole("button", { name: "Personas del producto 2: todos" }).click();
	await choosePeople(page, ["Camila"]);
	await expectPeople(page, { Alvaro: "antes $3.000", Camila: "$7.000" });
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	await expect(page.getByText("El gasto cambió mientras lo editabas")).toBeVisible();
	await checkPage(page, "stale edit");

	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Descartar lo mío y cargarla" }).click();
	await expect(page.getByLabel("Descripción (opcional)")).toHaveValue("Puesto 12");
	await page.getByRole("button", { name: "Personas del producto 2: todos" }).click();
	await choosePeople(page, ["Camila"]);
	await page.getByRole("button", { name: "Guardar cambios" }).click();
	await page.waitForURL(expenseUrl);
	await expect(page.getByText("Solo Camila")).toBeVisible();
	await expect(page.getByText("Puesto 12")).toBeVisible();
});
