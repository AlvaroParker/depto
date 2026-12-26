import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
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

test("a pending bill warns before a category goes over its limit", async ({ page }, testInfo) => {
	test.setTimeout(120000);
	const month = testInfo.project.name === "chromium" ? "2037-03" : "2038-03";
	await signIn(page);
	const { participants } = await (await page.request.get("/api/participants")).json();
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const payer = participants.find((p: { name: string }) => p.name === "Alvaro").id;
	const limit = 20_000;
	const huge = 9_000_000_000_000_000;
	const cases = [
		{ bills: [21_600] },
		{ bills: [21_600, undefined] },
		{ bills: [15_000, undefined] },
		{ bills: [5_000], spent: 25_000 },
		{ bills: [huge] },
	].map((entry, i) => ({ ...entry, kind: kinds[i] as { id: string; name: string } }));
	for (const { bills, kind, spent } of cases) {
		const budget = { amountMinor: limit, kindId: kind.id, month, revision: null };
		for (const scope of ["personal", "household"])
			expect(
				(await page.request.put("/api/monthly-budgets", { data: { ...budget, scope } })).status(),
			).toBe(204);
		for (const expectedAmountMinor of bills) {
			const label = uniqueName("Cuenta");
			const rule = await page.request.put("/api/household-bills/rules", {
				data: {
					enabled: true,
					endMonth: month,
					expectedAmountMinor,
					// Purchases in the category are not a possible match for this bill.
					expenseName: label,
					id: crypto.randomUUID(),
					intervalMonths: 1,
					kindId: kind.id,
					label,
					participantIds: [payer],
					startMonth: month,
					updatedAt: null,
				},
			});
			expect(rule.status()).toBe(204);
		}
		if (spent) {
			const created = await page.request.post("/api/expenses", {
				data: {
					amountMinor: spent,
					expenseDate: `${month}-02`,
					kindId: kind.id,
					name: uniqueName("Compra"),
					paidByParticipantId: payer,
					participantIds: [payer],
					sendEmailNotifications: false,
				},
			});
			expect(created.ok()).toBe(true);
		}
	}
	const [over, overPartial, unknown, exceeded, large] = cases.map(({ kind }) =>
		page
			.getByRole("region", { name: "Presupuestos por categoría" })
			.getByRole("listitem")
			.filter({ has: page.getByRole("heading", { name: kind.name, exact: true }) }),
	);

	await page.goto(`/household/budgets?month=${month}&scope=personal`);
	await expect(over).toContainText("Exceso proyectado de $1.600");
	await expect(over).toContainText("Disponible $20.000 antes de sumar las cuentas");
	await expect(over.getByRole("term")).toHaveText([
		"Gastado",
		"+ Cuentas por sumar",
		"= Cierre estimado",
		"Límite",
	]);
	await expect(over.getByRole("definition")).toHaveText(["$0", "$21.600", "$21.600", "$20.000"]);
	await expect(over).toContainText("Previsto originalmente en cuentas: $21.600");
	await expect(overPartial).toContainText("Exceso proyectado de al menos $1.600");
	await expect(overPartial).toContainText("= Cierre parcial");
	await expect(unknown).toContainText("Disponible $20.000 antes de sumar las cuentas");
	await expect(unknown.getByRole("definition")).toHaveText(["$0", "$15.000", "$15.000", "$20.000"]);
	await expect(unknown).not.toContainText("Exceso");
	await expect(exceeded).toContainText("Exceso de $5.000");
	await expect(exceeded).toContainText("Con las cuentas por sumar, el exceso llegaría a $10.000");
	await expect(large).toContainText("Exceso proyectado de $8.999.999.999.980.000");
	await expect(page.getByText("Tu parte estimada").first()).toBeVisible();
	await expectNoAccessibilityViolations(page, "projected budget overage");
	const viewport = page.viewportSize()!;
	await page.setViewportSize({ width: 360, height: 800 });
	await expectNoHorizontalOverflow(page, "projected budget overage");
	await page.setViewportSize(viewport);

	await page.getByRole("button", { name: "Casa", exact: true }).click();
	await expect(page).toHaveURL(/scope=household/);
	await expect(over).toContainText("Exceso proyectado de $1.600");
	await expect(page.getByText("Tu parte estimada")).toHaveCount(0);
});
