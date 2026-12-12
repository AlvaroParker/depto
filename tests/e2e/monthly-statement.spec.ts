import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test("a member can trace an undated payment without counting it as monthly cash", async ({
	page,
}, testInfo) => {
	const year = testInfo.project.name === "chromium" ? 2023 : 2024;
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
	await page
		.getByRole("button", { name: "Cerrar sesión" })
		.filter({ visible: true })
		.first()
		.click();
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
	await page.getByText("Ver saldo por persona").press("Enter");
	await expect(page.getByText("Sin fecha para el cierre · $12.000.000").first()).toBeVisible();
	await expectNoHorizontalOverflow(page, "open statement");
	await expectNoAccessibilityViolations(page, "statement");
	await page.getByRole("link", { name: "Mes siguiente" }).click();
	await expect(page.locator("time")).toHaveAttribute("datetime", year + 1 + "-01");
	await expect(page.getByRole("row", { name: /Saldo inicial/ })).toContainText("Incierto");
	await page.getByText(/Pagos sin fecha de todos/).click();
	await page.getByRole("link", { name }).click();
	await expect(page).toHaveURL("/expenses/" + id);
});
