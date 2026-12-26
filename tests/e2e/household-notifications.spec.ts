import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test("a member opts in by keyboard, keeps their own choices, and a stale tab cannot undo them", async ({
	context,
	page,
}) => {
	await signIn(page, "camila");
	await page.goto("/settings");
	await page.getByRole("link", { name: /Avisos por correo/ }).click();
	const card = page.getByRole("region", { name: "Tu resumen" });
	const receive = card.getByRole("checkbox", { name: "Recibir el resumen por correo" });
	await expect(card.getByText("Sin verificar")).toBeVisible();
	await expect(page.getByRole("region", { name: "Preferencias de la casa" })).toHaveCount(0);

	// The mobile and desktop projects share this account, so start from the same choice.
	const save = card.getByRole("button", { name: "Guardar mis avisos" });
	if (await receive.isChecked()) {
		await card.getByRole("radio", { name: "Usar las de la casa" }).check();
		await receive.uncheck();
		await save.click();
		await expect(card.getByRole("status")).toContainText("No recibirás avisos");
		await page.reload();
	}
	const stale = await context.newPage();
	await stale.goto("/settings/notifications");

	const height = (await card.boundingBox())!.height;
	await receive.focus();
	await page.keyboard.press("Space");
	await card.getByRole("radio", { checked: true }).focus();
	await page.keyboard.press("ArrowDown");
	await expect(card.getByRole("radio", { name: "Elegir las mías" })).toBeChecked();
	const refunds = card.getByRole("checkbox", { exact: true, name: "Reembolsos pendientes" });
	await refunds.focus();
	await page.keyboard.press("Space");
	await card.getByLabel("Enviar desde las").selectOption("19");
	await save.focus();
	await page.keyboard.press("Enter");
	await expect(card.getByRole("status")).toContainText("Empezaremos cuando verifiques tu correo");
	expect((await card.boundingBox())!.height).toBe(height);
	await expectNoHorizontalOverflow(page, "notification settings");
	await expect(save).toBeFocused();
	await expectNoAccessibilityViolations(page, "notification settings");

	await page.reload();
	await expect(receive).toBeChecked();
	await expect(refunds).not.toBeChecked();
	await expect(card.getByLabel("Enviar desde las")).toHaveValue("19");

	const staleCard = stale.getByRole("region", { name: "Tu resumen" });
	await staleCard.getByRole("button", { name: "Guardar mis avisos" }).click();
	await expect(staleCard.getByRole("alert")).toContainText("cambiaron en otra pestaña");
	await staleCard.getByRole("button", { name: "Cargar versión actual" }).click();
	await expect(
		staleCard.getByRole("checkbox", { name: "Recibir el resumen por correo" }),
	).toBeChecked();
});

test("an admin sets the household preferences without turning on mail for anyone", async ({
	page,
}) => {
	await signIn(page);
	await page.goto("/settings/notifications");
	const own = page.getByRole("region", { name: "Tu resumen" });
	const household = page.getByRole("region", { name: "Preferencias de la casa" });
	await household.getByLabel("Enviar desde las").selectOption("8");
	await household.getByRole("button", { name: "Guardar para la casa" }).click();
	await expect(household.getByRole("status")).toContainText("guardadas");
	await expect(own.getByLabel("Enviar desde las")).toHaveValue("8");
	await page.reload();
	await expect(own.getByLabel("Enviar desde las")).toHaveValue("8");
	await expect(
		own.getByRole("checkbox", { name: "Recibir el resumen por correo" }),
	).not.toBeChecked();
});

test("saving one card in an older tab does not refresh the other card's choices", async ({
	context,
	page,
}) => {
	await signIn(page);
	await page.goto("/settings/notifications");
	const own = page.getByRole("region", { name: "Tu resumen" });
	const household = page.getByRole("region", { name: "Preferencias de la casa" });
	const receive = own.getByRole("checkbox", { name: "Recibir el resumen por correo" });
	const saveOwn = own.getByRole("button", { name: "Guardar mis avisos" });
	if (!(await receive.isChecked())) {
		await receive.check();
		await saveOwn.click();
		await expect(own.getByRole("status")).toContainText("Guardado");
	}
	const stale = await context.newPage();
	await stale.goto("/settings/notifications");
	const staleOwn = stale.getByRole("region", { name: "Tu resumen" });
	const staleHousehold = stale.getByRole("region", { name: "Preferencias de la casa" });

	// Mail goes off here. The older tab still shows it on, and saves the household first.
	await receive.uncheck();
	await saveOwn.click();
	await expect(own.getByRole("status")).toContainText("No recibirás avisos");
	await staleHousehold.getByLabel("Enviar desde las").selectOption("9");
	await staleHousehold.getByRole("button", { name: "Guardar para la casa" }).click();
	await expect(staleHousehold.getByRole("status")).toContainText("guardadas");
	await staleOwn.getByRole("button", { name: "Guardar mis avisos" }).click();
	await expect(staleOwn.getByRole("alert")).toContainText("cambiaron en otra pestaña");
	await staleOwn.getByRole("button", { name: "Cargar versión actual" }).click();
	await expect(
		staleOwn.getByRole("checkbox", { name: "Recibir el resumen por correo" }),
	).not.toBeChecked();

	// The reverse order: this tab saves its own card, then its older household choices.
	await saveOwn.click();
	await expect(own.getByRole("status")).toContainText("No recibirás avisos");
	await household.getByLabel("Enviar desde las").selectOption("10");
	await household.getByRole("button", { name: "Guardar para la casa" }).click();
	await expect(household.getByRole("alert")).toContainText("cambiaron en otra pestaña");
	await page.reload();
	await expect(household.getByLabel("Enviar desde las")).toHaveValue("9");
	await expect(receive).not.toBeChecked();
});
