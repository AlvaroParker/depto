import { expect, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import {
	expectMinimumTouchTarget,
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
} from "./ui-quality";

test("explains a stored receipt and the signed-in person's own part of it", async ({ page }) => {
	await signIn(page, "camila");
	const { participants } = (await (await page.request.get("/api/participants")).json()) as {
		participants: { id: string; name: string }[];
	};
	const idOf = (name: string) => participants.find((person) => person.name === name)!.id;
	await page.goto("/expenses/new");
	const kindId = await page
		.getByLabel("Categoría")
		.locator("option")
		.evaluateAll((options) =>
			options.map((option) => (option as HTMLOptionElement).value).find(Boolean),
		);
	const created = await page.request.post("/api/expenses", {
		data: {
			amountMinor: 9_000,
			expenseDate: "2026-12-05",
			itemization: {
				discountMinor: 1_000,
				items: [
					{ label: "Pan marraqueta", netAmountMinor: 4_000 },
					{ label: "Café en grano", netAmountMinor: 6_000, participantIds: [idOf("Alvaro")] },
				],
			},
			kindId,
			name: uniqueName("Compra detallada"),
			paidByParticipantId: idOf("Alvaro"),
			participantIds: [idOf("Alvaro"), idOf("Camila")],
			sendEmailNotifications: false,
		},
	});
	expect(created.ok()).toBe(true);
	const { id } = (await created.json()) as { id: string };

	await page.goto(`/expenses/${id}`);
	const detail = page.getByRole("region", { name: "Detalle de la compra" });
	await expect(detail.getByText("Cuadra exacto: las partes de todos suman $9.000.")).toBeVisible();
	const bread = detail.getByRole("listitem").filter({ hasText: "Pan marraqueta" });
	await expectMinimumTouchTarget(bread.locator("summary"), "receipt product");
	await bread.locator("summary").press("Enter");
	await expect(bread.getByText("Camila (tú)")).toBeVisible();
	await expect(bread).toContainText("Camila (tú)$1.800");
	await expectNoHorizontalOverflow(page, "whole purchase");
	await expectNoAccessibilityViolations(page, "whole purchase");

	await detail.getByRole("tab", { name: "Tu parte $1.800" }).click();
	const own = detail.getByRole("tabpanel", { name: /Tu parte/ });
	await expect(own.getByRole("listitem")).toHaveCount(1);
	await expect(own).toContainText("Participas en 1 de 2 productos.");
	await expectNoAccessibilityViolations(page, "own part of the purchase");
});
