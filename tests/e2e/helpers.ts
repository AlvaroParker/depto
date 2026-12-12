import { expect, type Page } from "@playwright/test";

export async function signIn(page: Page, username = "alvaro", passwordOverride?: string) {
	const password = passwordOverride ?? process.env.E2E_PASSWORD;
	if (!password) throw new Error("E2E_PASSWORD was not configured.");
	await page.goto("/login");
	await page.getByLabel("Usuario").fill(username);
	await page.getByLabel("Contraseña").fill(password);
	await page.getByRole("button", { name: "Ingresar" }).click();
	await page.waitForURL("/");
}

/** The browser's own buttons. `page.goBack()` would wait forever for a navigation that is refused. */
export async function pressHistoryButton(page: Page, step: -1 | 1) {
	const browser = await page.context().newCDPSession(page);
	const { currentIndex, entries } = await browser.send("Page.getNavigationHistory");
	await browser.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex + step].id });
	await browser.detach();
}

export async function selectExpenseParticipants(page: Page, names: string[]): Promise<void> {
	const participantGroup = page.getByRole("group", { name: "¿Entre quiénes se divide?" });
	for (const checkbox of await participantGroup.getByRole("checkbox").all()) {
		await checkbox.uncheck();
	}
	for (const name of names) {
		await participantGroup.getByRole("checkbox", { exact: true, name }).check();
	}
}

/** Admin tools live in the sidebar on desktop, so check the Settings card that every viewport has. */
export async function expectHouseholdAdmin(page: Page, admin: boolean): Promise<void> {
	await page.goto("/settings");
	await expect(page.getByRole("link", { name: /Administrar usuarios/ })).toHaveCount(admin ? 1 : 0);
}

/** The current-household link is in the sidebar on desktop and in a top bar on small screens. */
export function currentHouseholdLink(page: Page, householdName: string) {
	return page
		.getByRole("link", { name: new RegExp(`Casa actual: ${householdName}`) })
		.filter({ visible: true });
}

export function uniqueName(prefix: string): string {
	return `${prefix} ${Date.now()}-${Math.round(Math.random() * 10_000)}`;
}
