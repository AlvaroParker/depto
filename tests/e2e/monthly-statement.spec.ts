import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test("a member can trace an undated payment without counting it as monthly cash", async ({
	page,
}, testInfo) => {
	// The projects share a household and run in this order. A later year would also carry this debt.
	const year = testInfo.project.name === "chromium" ? 2023 : 2021;
	await signIn(page);
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const { participants } = (await (await page.request.get("/api/participants")).json()) as {
		participants: { id: string; name: string }[];
	};
	const payer = participants.find((p) => p.name === "Alvaro")!.id;
	const debtor = participants.find((p) => p.name === "Camila")!.id;
	const name = uniqueName("Mantención del edificio");
	const response = await page.request.post("/api/expenses", {
		data: {
			name,
			expenseDate: year + "-12-31",
			amountMinor: 24000000,
			kindId: kinds[0].id,
			paidByParticipantId: payer,
			participantIds: [debtor, payer],
			initialPaidParticipantIds: [debtor],
			sendEmailNotifications: false,
		},
	});
	expect(response.status()).toBe(201);
	const { id } = await response.json();
	await page.goto("/settings");
	await page.getByRole("button", { exact: true, name: "Cerrar sesión" }).click();
	await expect(page).toHaveURL(/\/login$/);
	await signIn(page, "camila");
	await page.getByRole("link", { name: "Estado de cuenta" }).click();
	await expect(page.getByRole("heading", { name: "Estado de cuenta" })).toBeVisible();
	await page.goto("/statements?month=" + (year + 1) + "-01");
	const previous = page.getByRole("link", { name: "Mes anterior" });
	await previous.focus();
	await page.keyboard.press("Enter");
	await expect(page.locator("time")).toHaveAttribute("datetime", year + "-12");
	await expect(page.getByRole("row", { name: /Saldo final/ })).toContainText("Incierto");
	await expect(page.getByText("Tu consumo").locator("..")).toContainText("$12.000.000");
	await expect(page.getByText("Enviaste").locator("..")).toContainText("$0");
	// The range names its amount, and then the purchase and the payment behind it.
	await expect(page.getByText("Pagado sin fecha conocida").locator("..")).toContainText(
		"$12.000.000",
	);
	await page.getByText("Ver detalle por gasto").press("Enter");
	await expect(page.getByRole("link", { name }).first()).toBeVisible();
	await expect(
		page.getByRole("link", { name: `Pago sin fecha · $12.000.000 aplicados a ${name}` }).first(),
	).toHaveAttribute("href", /^\/transfers\/./);
	await page.getByText("Ver saldo por persona").press("Enter");
	await expect(page.getByText("Pendiente hoy").locator("..")).toContainText("$0");
	await expectNoHorizontalOverflow(page, "open statement");
	await expectNoAccessibilityViolations(page, "statement");
	await page.getByRole("link", { name: "Mes siguiente" }).click();
	await expect(page.locator("time")).toHaveAttribute("datetime", year + 1 + "-01");
	await expect(page.getByRole("row", { name: /Saldo inicial/ })).toContainText("Incierto");
	// Returning to the current month keeps the keyboard where it was.
	const current = page.getByRole("link", { name: "Mes actual" });
	await current.press("Enter");
	await expect(current).toHaveAttribute("aria-current", "page");
	await expect(current).toBeFocused();
	await page.goBack();
	await expect(page.locator("time")).toHaveAttribute("datetime", year + 1 + "-01");
	const register = page.getByText(/Pagos sin fecha registrados este mes/);
	await expect(register).toHaveCount(0);
	await current.press("Enter");
	await register.press("Enter");
	await expect(
		page.getByRole("link", { name: "Pago sin fecha por $12.000.000" }).first(),
	).toBeVisible();
	const purchase = page.getByRole("link", { name });
	await purchase.press("Enter");
	await expect(page).toHaveURL("/expenses/" + id);
	await page.goBack();
	await expect(purchase).toBeFocused();
	await expect(purchase).toBeInViewport();
	await expect(page.getByText("Pagos sin fecha registrados este mes")).toBeVisible();
});
