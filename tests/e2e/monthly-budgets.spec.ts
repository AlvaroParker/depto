import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import {
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
	expectNoHorizontalOverflowWithin,
} from "./ui-quality";

test("a private monthly limit stays private and a shared limit requires the current admin revision", async ({
	page,
}, testInfo) => {
	test.setTimeout(120000);
	const month = testInfo.project.name === "chromium" ? "2035-12" : "2036-12";
	await signIn(page);
	await page.goto("/household");
	await page.getByRole("link", { name: "Presupuestos" }).click();
	await page.getByRole("button", { name: /Cambiar mes/ }).click();
	await page.getByLabel("Mes del presupuesto").fill(month);
	await page.getByRole("button", { name: "Ver presupuesto" }).click();
	await expect(page).toHaveURL(new RegExp(month));
	const open = page.getByRole("button", { name: "Nuevo límite" });
	const dialog = page.getByRole("dialog");
	const amount = dialog.getByLabel("Límite mensual en CLP");
	const submit = dialog.getByRole("button", { name: "Guardar límite" });
	await open.focus();
	await page.keyboard.press("Enter");
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(open).toBeFocused();
	await open.click();
	await dialog.getByLabel("Categoría").selectOption({ label: "Agua" });
	await amount.fill("4.5");
	await submit.click();
	await expect(dialog.getByRole("alert")).toContainText("número entero");
	await amount.fill(String(Number.MAX_SAFE_INTEGER));
	await expectNoHorizontalOverflowWithin(dialog, "large budget input");
	await submit.click();
	await expect(page.getByText("Disponible $9.007.199.254.740.991")).toBeVisible();
	await expectNoHorizontalOverflow(page, "large personal limit");
	await page.getByRole("button", { name: "Casa", exact: true }).click();
	await expect(page).toHaveURL(/scope=household/);
	await expect(page.getByText(/9.007.199/)).toHaveCount(0);
	await open.click();
	await dialog.getByLabel("Categoría").selectOption({ label: "Agua" });
	const kindId = await dialog.getByLabel("Categoría").inputValue();
	const endpoint = "/api/monthly-budgets";
	const data = { scope: "household", month, kindId, amountMinor: 45000, revision: null };
	expect((await page.request.put(endpoint, { data })).status()).toBe(204);
	await amount.fill("40000");
	await submit.click();
	await expect(dialog.getByRole("alert")).toContainText("El presupuesto cambió");
	await expect(amount).toHaveValue("40000");
	await page.reload();
	await expect(page.getByText("Disponible $45.000")).toBeVisible();
	await page.getByRole("button", { name: "Editar límite de Agua" }).click();
	await amount.fill("50000");
	await submit.click();
	await expect(page.getByText("Disponible $50.000")).toBeVisible();
	await page.getByRole("button", { name: "Mes siguiente" }).click();
	await expect(page).toHaveURL(new RegExp(Number(month.slice(0, 4)) + 1 + "-01&scope=household"));
	await expect(page.getByText("Disponible $50.000")).toHaveCount(0);
	await page.context().clearCookies();
	await signIn(page, "camila");
	await page.goto("/household/budgets?month=" + month + "&scope=household");
	await expect(page.getByText("Disponible $50.000")).toBeVisible();
	await expect(page.getByRole("button", { name: /Editar límite|Nuevo límite/ })).toHaveCount(0);
	expect((await page.request.put(endpoint, { data })).status()).toBe(403);
	await expectNoAccessibilityViolations(page, "shared monthly budgets");
	await page.getByRole("button", { name: "Personal" }).click();
	await expect(page).toHaveURL(/scope=personal/);
	await expect(page.getByText(/9.007.199/)).toHaveCount(0);
	await expect(open).toBeVisible();
});
