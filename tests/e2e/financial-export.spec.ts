import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test("keeps export controls above navigation and starts a fresh visit with personal data only", async ({
	page,
}) => {
	await page.setViewportSize({ width: 320, height: 568 });
	await signIn(page);
	await page.goto("/settings");
	const shortcut = page.getByRole("link", { name: /^Exportar datos/ });
	const section = page.getByRole("region", { name: "Exportar datos" });
	await page.getByRole("link", { name: /^Tus casas/ }).focus();
	await page.keyboard.press("Tab");
	await expect(shortcut).toBeFocused();
	// Visibility alone misses actions covered by the fixed mobile navigation.
	const reachable = (element: HTMLElement) => {
		const { x, y, width, height } = element.getBoundingClientRect();
		return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
	};
	await expect.poll(() => shortcut.evaluate(reachable)).toBe(true);
	await page.keyboard.press("Enter");
	await expect(section).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(section.getByRole("radio", { name: /^Mis movimientos/ })).toBeFocused();
	await page.keyboard.press("ArrowDown");
	const attachments = section.getByRole("checkbox");
	await attachments.check();
	const household = section.getByRole("button", { name: "Descargar ZIP de la casa" });
	await expect.poll(() => household.evaluate(reachable)).toBe(true);
	await shortcut.focus();
	await page.keyboard.press("Enter");
	await expect(section).toBeFocused();
	await expect(attachments).not.toBeChecked();
	const personal = section.getByRole("button", { name: "Descargar ZIP personal" });
	// Pressing Enter while returning to the shortcut must also move the viewport.
	await expect.poll(() => personal.evaluate(reachable)).toBe(true);
	const ready = page.waitForEvent("download");
	await personal.click();
	const file = await ready;
	expect(file.suggestedFilename()).toBe("depto-personal.zip");
	expect(await file.failure()).toBeNull();
});
