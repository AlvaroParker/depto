import { expect, type Locator, type Page, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import {
	expectMinimumTouchTarget,
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
} from "./ui-quality";

interface PurchaseItem {
	label: string;
	netAmountMinor: number;
	/** Defaults to both Alvaro and Camila. */
	only?: string;
}

/** Saves a purchase shared by Alvaro and Camila, opens it and returns its itemized detail. */
async function openPurchase(
	page: Page,
	items: PurchaseItem[],
	discountMinor = 0,
): Promise<Locator> {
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
			amountMinor: items.reduce((sum, item) => sum + item.netAmountMinor, 0) - discountMinor,
			expenseDate: "2026-12-05",
			itemization: {
				discountMinor,
				items: items.map(({ label, netAmountMinor, only }) => ({
					label,
					netAmountMinor,
					...(only ? { participantIds: [idOf(only)] } : {}),
				})),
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
	return page.getByRole("region", { name: "Detalle de la compra" });
}

/** Focused, inside the viewport and not covered by the fixed mobile navigation. */
async function expectFocusedInReach(locator: Locator): Promise<void> {
	await expect(locator).toBeFocused();
	await expect
		.poll(() =>
			locator.evaluate((element) => {
				const { bottom, top } = element.getBoundingClientRect();
				const navigation = document.querySelector("[data-mobile-navigation]");
				const floor = navigation?.getBoundingClientRect().top || window.innerHeight;
				return top >= 0 && bottom <= floor;
			}),
		)
		.toBe(true);
}

test("keeps the reading position when a long receipt expands and shortens", async ({ page }) => {
	await page.setViewportSize({ height: 667, width: 375 });
	await signIn(page, "camila");
	const detail = await openPurchase(
		page,
		Array.from({ length: 64 }, (_, index) => ({
			label: `Producto ${index + 1}`,
			netAmountMinor: 1_001,
		})),
	);

	// With the button at the top edge, scroll anchoring used to hold the totals in view instead.
	const expand = detail.getByRole("button", { name: "Ver 52 productos más" });
	await expand.evaluate((button) =>
		window.scrollBy({ behavior: "instant", top: button.getBoundingClientRect().top - 8 }),
	);
	await expand.click();
	const next = detail.locator("summary").filter({ hasText: /^Producto 13/ });
	await expectFocusedInReach(next);

	const shorten = detail.getByRole("button", { name: "Mostrar menos productos" });
	await shorten.click();
	await page.setViewportSize({ height: 320, width: 667 });
	await detail.getByRole("button", { name: "Abrir todos" }).click();
	await expect(detail.getByRole("button", { name: "Cerrar todos" })).toBeFocused();
	await expect(detail.locator("details[open]")).toHaveCount(64);
	await shorten.press("Enter");
	await expectFocusedInReach(expand);
});

test("explains a stored receipt and the signed-in person's own part of it", async ({ page }) => {
	await signIn(page, "camila");
	const detail = await openPurchase(
		page,
		[
			{ label: "Pan marraqueta", netAmountMinor: 4_000 },
			{ label: "Café en grano", netAmountMinor: 6_000, only: "Alvaro" },
		],
		1_000,
	);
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
