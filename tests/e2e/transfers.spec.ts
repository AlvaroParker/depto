import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { PAYMENT_REVIEW_HEADER, paymentReview } from "../../src/lib/const/payment-proofs";
import type { ExpenseShare } from "../../src/lib/types/expense";
import { pressHistoryButton, signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";
import { PNG_BYTES } from "../fixtures/files";

/** Alvaro owes Trinidad only what each test creates. */
interface Debt {
	creditorId: string;
	names: string[];
	urls: string[];
}

async function json<T>(page: Page, method: string, path: string, data?: object): Promise<T> {
	const response = await page.request.fetch(path, { data, method });
	expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
	return response.json();
}

/** Signs Alvaro in, pays whatever Alvaro owed Trinidad, and adds an expense for each amount owed. */
async function startDebt(page: Page, owed: number[]): Promise<Debt> {
	await signIn(page, "alvaro");
	const { users } = await json<{ users: { participantId: string; username: string }[] }>(
		page,
		"GET",
		"/api/admin/users",
	);
	const id = (name: string) => users.find(({ username }) => username === name)!.participantId;
	const creditorId = id("trinidad");
	const { obligations } = await json<{
		obligations: { expenseId: string; shareId: string; remainingMinor: number }[];
	}>(page, "GET", `/api/reimbursements/pay-all/${creditorId}`);
	for (const { expenseId, remainingMinor, shareId } of obligations) {
		const { shares } = await json<{ shares: ExpenseShare[] }>(
			page,
			"GET",
			`/api/expenses/${expenseId}`,
		);
		const share = shares.find(({ id }) => id === shareId)!;
		const result = await page.request.patch(`/api/expense-shares/${shareId}/status`, {
			headers: { [PAYMENT_REVIEW_HEADER]: paymentReview(share) },
			data: { expectedRemainingMinor: remainingMinor, status: "paid" },
		});
		expect(result.ok()).toBe(true);
	}
	const { kinds } = await json<{ kinds: { id: string }[] }>(
		page,
		"GET",
		"/api/admin/expense-kinds",
	);
	const debt: Debt = { creditorId, names: [], urls: [] };
	for (const [index, amountMinor] of owed.entries()) {
		const name = uniqueName(`Gasto ${index + 1}`);
		const expense = await json<{ id: string }>(page, "POST", "/api/expenses", {
			amountMinor: amountMinor * 2,
			expenseDate: `2026-0${index + 1}-10`,
			kindId: kinds[0].id,
			name,
			paidByParticipantId: creditorId,
			participantIds: [id("alvaro"), creditorId],
			sendEmailNotifications: false,
		});
		debt.names.push(name);
		debt.urls.push(`/expenses/${expense.id}`);
	}
	return debt;
}

async function openForm(page: Page): Promise<void> {
	await page.goto("/");
	await page.getByRole("link", { name: "Registrar otro monto a Trinidad" }).click();
	await expect(
		page.getByRole("heading", { name: "¿Cuánto le transferiste a Trinidad?" }),
	).toBeVisible();
}

async function reviewOldestFirst(page: Page, amount: string): Promise<void> {
	await openForm(page);
	await page.getByLabel("Monto transferido").fill(amount);
	await page.getByRole("button", { name: "Ayer" }).click();
	await page.getByRole("button", { name: "Revisar transferencia" }).click();
	await expect(page.getByRole("heading", { name: "Revisa antes de registrar" })).toBeFocused();
	await acknowledgeRepeatedAmount(page);
}

// A rapid second tap can land on the same spot as “Revisar transferencia”.
// Use a separate keyboard action to confirm these short reviews.
async function confirmAmount(page: Page, amount: string) {
	const button = page.getByRole("button", { name: `Registrar $${amount}` });
	await expect(button).toBeEnabled();
	await button.press("Enter");
}

const confirmation = (page: Page) =>
	page.getByRole("checkbox", { name: /Es otra transferencia|Revisé los cambios/ });

/** Other tests pay Trinidad too, so an amount may already be recorded and need a confirmation. */
async function acknowledgeRepeatedAmount(page: Page): Promise<void> {
	await expect(page.getByRole("heading", { name: "Revisa antes de registrar" })).toBeVisible();
	if (await confirmation(page).count()) await confirmation(page).check();
}

/** An amount in the review, by its label. */
const balance = (page: Page, label: string) =>
	page.getByRole("term").filter({ hasText: label }).locator("xpath=following-sibling::dd");

/** Where an element is in the page, however far it is scrolled. */
const pageTop = (locator: Locator) =>
	locator.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);

async function asTrinidad(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
	const context = await browser.newContext();
	const page = await context.newPage();
	await signIn(page, "trinidad");
	await run(page);
	await context.close();
}

test("keeps an open transfer draft only when the same account signs in again", async ({
	page,
	context,
}) => {
	await startDebt(page, [5_000]);
	await openForm(page);
	await page.getByLabel("Monto transferido").fill("3500");
	await page.getByLabel("Comprobante (opcional)").setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "privado.png",
	});
	await expect(page.getByText("privado.png")).toBeVisible();
	const other = await context.newPage();
	// An expired session can be renewed in another tab without changing the person or house.
	await context.clearCookies();
	await signIn(other, "alvaro");
	await expect(other.getByText(/@alvaro/)).toBeAttached();
	await expect(page.getByText("privado.png")).toBeVisible();
	await expect(page.getByLabel("Monto transferido")).toHaveValue("3500");

	await context.clearCookies();
	await signIn(other, "camila");
	await expect(page).toHaveURL("/");
	await expect(page.getByText(/@camila/)).toBeAttached();
	await expect(page.getByText("privado.png")).toHaveCount(0);
	await expect(page.getByLabel("Monto transferido")).toHaveCount(0);
});

test("records a partial transfer once when the answer to the first attempt is lost", async ({
	browser,
	page,
}) => {
	const { names, urls } = await startDebt(page, [5_000, 8_000]);
	await openForm(page);
	await page.getByRole("button", { name: "Revisar transferencia" }).click();
	await expect(page.getByLabel("Monto transferido")).toBeFocused();
	await page.getByLabel("Monto transferido").fill("0");
	await page.getByRole("button", { name: "Revisar transferencia" }).click();
	await expect(page.getByText(/monto mayor que cero/)).toBeVisible();
	await page.getByLabel("Monto transferido").fill("7.000");
	await page.getByRole("button", { name: "Ayer" }).click();
	await page.getByLabel("Comprobante (opcional)").setInputFiles({
		buffer: Buffer.from(PNG_BYTES),
		mimeType: "image/png",
		name: "transferencia.png",
	});
	await page.getByRole("button", { name: "Revisar transferencia" }).click();

	const lines = page.getByRole("listitem");
	await expect(lines.filter({ hasText: names[0] })).toContainText("queda al día");
	await expect(lines.filter({ hasText: names[1] })).toContainText("quedan $6.000");
	await expect(balance(page, "Le debes antes de registrarla")).toHaveText("$13.000");
	await expect(balance(page, "Le deberás después")).toHaveText("$6.000");
	await expectNoAccessibilityViolations(page, "transfer review");

	// The server records the transfer, but the browser never hears back.
	await page.route("**/api/transfers", async (route) => {
		await route.fetch();
		await route.abort();
	});
	await acknowledgeRepeatedAmount(page);
	const record = page.getByRole("button", { name: "Registrar $7.000" });
	await record.click();
	await expect(
		page.getByRole("alert").filter({ hasText: "no se registrará dos veces" }),
	).toBeVisible();
	await page.unroute("**/api/transfers");
	// A replay can also arrive without a readable confirmation. Keep the same attempt.
	await page.route(
		"**/api/transfers",
		async (route) => {
			const replay = await route.fetch();
			expect(replay.status()).toBe(200);
			await route.fulfill({ status: 200, body: '{"payment":', contentType: "application/json" });
		},
		{ times: 1 },
	);
	await record.click();
	await expect(page.getByRole("main").getByRole("alert")).toContainText(
		"No pudimos confirmar el registro",
	);
	// The current debt is only $6.000. The original $7.000 and its file must still be
	// recoverable, even though that amount would be refused for a new payment.
	await page.goBack();
	await expect(page).toHaveURL("/");
	await page.goForward();
	await page.getByRole("button", { name: "Reintentar registro" }).click();

	await expect(page.getByRole("heading", { name: /Transferiste a Trinidad/ })).toContainText(
		"$7.000",
	);
	await expect(page.getByRole("status")).toContainText("ya estaba registrada");
	const detailUrl = page.url();
	const proofUrl = await page
		.getByRole("link", { name: /Ver comprobante transferencia\.png/ })
		.getAttribute("href");
	const privateProof = (viewer: Page) =>
		viewer.getByRole("link", { name: /Ver comprobante de transferencia transferencia\.png/ });
	await page.goto(urls[0]);
	await expect(privateProof(page)).toHaveAttribute("href", proofUrl!);
	await expect(page.getByText("Sin comprobante de pago")).toHaveCount(0);
	await page.getByRole("button", { name: "Agregar comprobante: Alvaro" }).click();
	await expect(page.getByRole("dialog")).toContainText("Todo el hogar podrá ver este archivo");
	await page.keyboard.press("Escape");
	await page.goto("/transfers?filter=sent");
	await expect(page.getByRole("listitem").filter({ hasText: names[0] })).toHaveCount(1);

	await asTrinidad(browser, async (recipient) => {
		await recipient.goto("/transfers?filter=received");
		await recipient.getByRole("link").filter({ hasText: names[0] }).click();
		await expect(recipient.getByRole("heading", { name: /Alvaro te transfirió/ })).toBeVisible();
		await expect(recipient.getByRole("button", { name: /Dejar de aplicar|Anular/ })).toHaveCount(0);
		expect((await recipient.request.get(proofUrl!)).status()).toBe(200);
		await recipient.goto(urls[1]);
		await expect(privateProof(recipient)).toHaveAttribute("href", proofUrl!);
	});
	const outsider = await browser.newContext();
	const outsiderPage = await outsider.newPage();
	await signIn(outsiderPage, "camila");
	await outsiderPage.goto(urls[0]);
	await expect(outsiderPage.getByText("Sin comprobante compartido con el hogar")).toBeVisible();
	await expect(privateProof(outsiderPage)).toHaveCount(0);
	expect((await outsiderPage.request.get(proofUrl!)).status()).toBe(404);
	await outsiderPage.goto(detailUrl);
	await expect(
		outsiderPage.getByRole("heading", { name: "No encontramos lo que buscas" }),
	).toBeVisible();
	await outsider.close();
});

test("withdraws the review if a debt changes currency before confirmation", async ({ page }) => {
	await startDebt(page, [5_000]);
	await reviewOldestFirst(page, "2000");
	await page.route("**/api/transfers", (route) =>
		route.fulfill({
			json: { code: "UNSUPPORTED_CURRENCY", message: "Hay gastos en otra moneda." },
			status: 422,
		}),
	);
	await confirmAmount(page, "2.000");
	await expect(page.getByRole("main").getByRole("alert")).toContainText("Pide ayuda");
	await expect(page.getByRole("main")).not.toContainText("$2.000");
	await expect(page.getByRole("button", { name: /Registrar \$/ })).toHaveCount(0);
	await expectNoHorizontalOverflow(page, "currency warning");
});

test("pays chosen expenses in order and asks again when the debt changes", async ({
	browser,
	page,
}) => {
	const { names, urls } = await startDebt(page, [5_000, 8_000, 3_000]);
	await openForm(page);
	await page.getByLabel("Monto transferido").fill("9000");
	await page.getByRole("button", { name: "Hoy" }).click();
	await page.getByRole("radio", { name: /Elegir los gastos/ }).check();
	const list = page.getByRole("list", { name: "Gastos pendientes" });
	const third = list.getByRole("checkbox", { name: new RegExp(names[2]) });
	const before = await pageTop(third);
	await list.getByRole("checkbox", { name: new RegExp(names[1]) }).check();
	// Choosing an expense must not move the ones still to be chosen.
	expect((await pageTop(third)) - before).toBeCloseTo(0, 0);
	await third.check();

	const order = page.getByRole("list", { name: "Orden en que se pagan" });
	await expect(order.getByRole("listitem").first()).toContainText(names[1]);
	const raise = order.getByRole("button", { name: `Subir ${names[2]}` });
	await raise.focus();
	await page.keyboard.press("Enter");
	await expect(raise).toBeFocused();
	await expect(order.getByRole("listitem").first()).toContainText(names[2]);
	await expect(order.getByRole("listitem").nth(1)).toContainText("Paga $6.000, quedan $2.000");
	await page.getByRole("button", { name: "Revisar transferencia" }).click();
	await acknowledgeRepeatedAmount(page);
	const record = page.getByRole("button", { name: "Registrar $9.000" });
	await expect(record).toBeEnabled();

	await asTrinidad(browser, async (creditor) => {
		await creditor.goto(`${urls[1]}/edit`);
		await creditor.getByLabel("Monto (CLP)").fill("14000");
		await creditor.getByRole("button", { name: "Guardar cambios" }).click();
		await creditor
			.getByRole("dialog", { name: "Revisa la corrección" })
			.getByRole("button", { name: "Guardar cambios" })
			.click();
		await creditor.waitForURL((url) => url.pathname === urls[1]);
	});

	await record.click();
	await expect(page.getByRole("alert").filter({ hasText: "No registramos nada" })).toBeFocused();
	const changed = page.getByRole("listitem").filter({ hasText: names[1] });
	await expect(changed).toContainText("quedan $1.000");
	await expect(changed).toContainText("Actualizado");
	await expect(record).toBeDisabled();
	await confirmation(page).check();
	await record.click();
	await expect(page.getByRole("status")).toContainText("Transferencia registrada");
	await page.goto(urls[0]);
	await expect(page.getByRole("button", { name: "Marcar pagado: Alvaro" })).toBeVisible();
});

test("keeps the entries through Back and a duplicate link, and dates debts from their purchase", async ({
	page,
}) => {
	// Purchases on January 10, February 10 and March 10.
	const { names } = await startDebt(page, [5_000, 8_000, 3_000]);
	const amountMinor = 1_000 + Math.floor(Math.random() * 3_000);
	const amount = new Intl.NumberFormat("es-CL").format(amountMinor);
	const write = async (value: string) => {
		await page.getByLabel("Monto transferido").fill(value);
		await page.getByLabel("Fecha de la transferencia").fill("2026-01-31");
		await page.getByRole("button", { name: "Revisar transferencia" }).click();
		await acknowledgeRepeatedAmount(page);
	};
	await openForm(page);
	await write(amount);
	await confirmAmount(page, amount);
	await expect(page.getByRole("status")).toContainText("Transferencia registrada");
	const recorded = new URL(page.url()).pathname;

	await openForm(page);
	await expect(page.getByLabel("Monto transferido")).toHaveValue("");
	await page.getByRole("radio", { name: /Elegir los gastos/ }).check();
	for (const name of names) await page.getByRole("checkbox", { name: new RegExp(name) }).check();
	await page.setViewportSize({ height: 640, width: 360 });
	const order = page.getByRole("list", { name: "Orden en que se pagan" });
	const lower = order.getByRole("button", { name: `Bajar ${names[0]}` });
	await lower.focus();
	for (const position of [1, 2]) {
		await page.keyboard.press("Enter");
		await expect(order.getByRole("listitem").nth(position)).toContainText(names[0]);
		await expect(lower).toBeFocused();
		// Clear of the navigation fixed at the bottom.
		await expect
			.poll(async () => {
				const button = (await lower.boundingBox())!;
				const navigation = (await page
					.getByRole("navigation", { name: "Principal" })
					.boundingBox())!;
				return button.y >= 0 && button.y + button.height <= navigation.y;
			})
			.toBe(true);
	}
	await write(amount);
	await page
		.getByRole("link", { name: /Ver la del 31/ })
		.first()
		.click();
	await page.waitForURL((url) => url.pathname === recorded);
	await pressHistoryButton(page, -1);

	const restored = page.getByRole("button", { name: "Empezar de nuevo" });
	await expect(restored).toBeVisible();
	await expect(page.getByLabel("Monto transferido")).toHaveValue(amount);
	await expect(page.getByLabel("Fecha de la transferencia")).toHaveValue("2026-01-31");
	await expect(order.getByRole("listitem").last()).toContainText(names[0]);
	await expectNoHorizontalOverflow(page, "recovered transfer at 360px");
	await expectNoAccessibilityViolations(page, "recovered transfer");
	// The amount no longer fits the remaining debt, whatever is chosen.
	await page.getByLabel("Monto transferido").fill("16.000");
	await page.getByRole("button", { name: "Revisar transferencia" }).click();
	await expect(page.getByLabel("Monto transferido")).toBeFocused();
	await expect(
		page.getByText(`lo supera en $${new Intl.NumberFormat("es-CL").format(amountMinor)}`),
	).toBeVisible();

	// Going back from the review keeps the same entries, and only part of the money is for later.
	await page.getByRole("radio", { name: /Los más antiguos primero/ }).check();
	await write("6.000");
	await expect(page.getByRole("listitem").filter({ hasText: names[0] })).not.toContainText(
		"Compra posterior",
	);
	await expect(page.getByRole("listitem").filter({ hasText: names[1] })).toContainText(
		"Compra posterior",
	);
	const later = new Intl.NumberFormat("es-CL").format(1_000 + amountMinor);
	await expect(page.getByText(`$${later} son para una compra posterior`)).toBeVisible();
	await pressHistoryButton(page, -1);
	await page.waitForURL((url) => url.pathname !== "/transfers/new");
	await pressHistoryButton(page, 1);
	await expect(page.getByLabel("Monto transferido")).toHaveValue("6.000");
	await expect(page.getByRole("button", { name: /^Registrar \$/ })).toHaveCount(0);
});

test("reuses released money instead of paying twice, and voids with its consequences", async ({
	page,
}) => {
	const { names, urls } = await startDebt(page, [5_000, 8_000]);
	await reviewOldestFirst(page, "2000");
	await confirmAmount(page, "2.000");
	await expect(page.getByRole("status")).toContainText("Transferencia registrada");
	await reviewOldestFirst(page, "6000");
	await confirmAmount(page, "6.000");
	await expect(page.getByRole("status")).toContainText("Transferencia registrada");
	const detailUrl = page.url();

	// Both share links lead to this same transfer. Follow the February allocation.
	await page.goto("/statements?month=2026-02");
	const balances = page.getByText("Ver saldo por persona");
	await balances.press("Enter");
	const allocation = (name: string) =>
		page.getByRole("link", { name: new RegExp("aplicados a " + name + "$") });
	await allocation(names[1]).press("Enter");
	const release = `Dejar de aplicar a ${names[1]}, 10 feb 2026, $3.000`;
	await page.getByRole("button", { name: release, exact: true }).click();
	await page
		.getByRole("dialog", { name: "Dejar de aplicar a este gasto" })
		.getByRole("button", { name: "Dejar de aplicar" })
		.click();
	await expect(page.getByRole("status")).toBeFocused();
	await expect(page.getByRole("status")).toContainText("$3.000 quedaron sin aplicar");

	// The original link no longer exists. Back must not focus the January allocation.
	await page.goBack();
	await expect(balances).toBeFocused();
	await expect(allocation(names[1])).toHaveCount(0);
	await expect(allocation(names[0]).first()).toBeVisible();

	// Every other way to pay warns first.
	await page.goto("/");
	await page.getByRole("button", { name: /^Registrar pago total a Trinidad:/ }).click();
	const bulk = page.getByRole("dialog", { name: "Registrar pago a Trinidad" });
	const payAll = bulk.getByRole("button", { name: /^Registrar pago de \$/ });
	await expect(bulk.getByText(/\$3\.000 transferidos a Trinidad/)).toBeVisible();
	await expect(payAll).toBeDisabled();
	await bulk.getByRole("checkbox", { name: /Es otra transferencia/ }).check();
	await expect(payAll).toBeEnabled();
	await page.keyboard.press("Escape");
	await page.goto(urls[1]);
	await page.getByRole("button", { name: "Marcar pagado: Alvaro" }).click();
	await page
		.getByRole("dialog", { name: "Registrar pago" })
		.getByRole("link", { name: "Aplicar ese dinero" })
		.click();

	await expect(page.getByRole("heading", { name: "Aplicar $3.000" })).toBeVisible();
	// A session refresh during the preview must neither restart it nor leave the form disabled.
	const requested = Promise.withResolvers<void>();
	const releasePreview = Promise.withResolvers<void>();
	await page.route(
		"**/api/transfers/*/application/preview",
		async (route) => {
			const response = await route.fetch();
			requested.resolve();
			await releasePreview.promise;
			await route.fulfill({ response });
		},
		{ times: 1 },
	);
	await page.getByRole("button", { name: "Revisar" }).click();
	await requested.promise;
	const renewal = await page.context().newPage();
	try {
		await page.context().clearCookies();
		await signIn(renewal, "alvaro");
		await expect(renewal.getByText(/@alvaro/)).toBeAttached();
		await expect(page.getByRole("heading", { name: "Aplicar $3.000" })).toBeVisible();
	} finally {
		releasePreview.resolve();
		await renewal.close();
	}
	await expect(page.getByRole("button", { name: "Aplicar $3.000" })).toBeEnabled();
	await page.getByRole("button", { name: "Aplicar $3.000" }).press("Enter");
	await expect(page.getByRole("status")).toContainText("Aplicamos el dinero");
	expect(page.url()).toBe(detailUrl);
	await expect(page.getByRole("button", { name: `${release} · Reasignado el` })).toBeVisible();

	await page.getByRole("button", { name: "Anular transferencia" }).click();
	const voiding = page.getByRole("dialog", { name: "Anular transferencia" });
	// The first transfer also paid part of this expense, and that part stays.
	await expect(voiding.getByRole("listitem").filter({ hasText: names[0] })).toContainText(
		"Se mantienen $2.000 de otros pagos",
	);
	await voiding.getByRole("button", { name: "Anular transferencia" }).click();
	await expect(page.getByRole("status")).toContainText("Transferencia anulada");
	await page.getByText("Lo que pagó antes (3)").click();
	await expect(page.getByText("Se anuló la transferencia")).toHaveCount(2);
	await page.goto("/");
	await expect(
		page.getByRole("button", { name: "Registrar pago total a Trinidad: $11.000" }),
	).toBeVisible();

	await page.setViewportSize({ height: 800, width: 360 });
	for (const path of ["/", "/transfers", "/transfers/new", new URL(detailUrl).pathname]) {
		await page.goto(path);
		await expectNoHorizontalOverflow(page, `${path} at 360px`);
		await expectNoAccessibilityViolations(page, path);
	}
});
