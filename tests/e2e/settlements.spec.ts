import { type APIRequestContext, type Browser, type Page, expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

async function createHousehold(page: Page, request: APIRequestContext, browser: Browser) {
	// An isolated household keeps the plan independent of bills left by other tests.
	const invite = async (displayName: string) => {
		const username = "persona-" + crypto.randomUUID().slice(0, 12);
		const created = await page.request.post("/api/admin/invitations", { data: { role: "member" } });
		const { invitation } = await created.json();
		const registered = await request.post("/api/invitations/register", {
			data: {
				username,
				displayName,
				email: username + "@example.com",
				token: invitation.token,
				password: process.env.E2E_PASSWORD,
				passwordConfirmation: process.env.E2E_PASSWORD,
			},
		});
		expect(registered.status()).toBe(201);
		const { household } = await registered.json();
		return { username, ...household };
	};
	await signIn(page);
	const owner = await invite("Ana");
	const admin = await browser.newContext({ storageState: await page.context().storageState() });
	await page.context().clearCookies();
	await signIn(page, owner.username);
	const home = await page.request.post("/api/households", { data: { name: "Casa del sur" } });
	expect(home.status()).toBe(201);
	const { household: ana } = await home.json();
	// A second session removes Ana from her first home while she has its dashboard open.
	const select = await page.request.put("/api/households/current", {
		data: { householdId: owner.householdId },
	});
	expect(select.ok()).toBe(true);
	await page.goto("/");
	await expect(page.getByRole("link", { name: /Casa actual: Casa E2E/ })).toBeVisible();
	const { users } = await (await admin.request.get("/api/admin/users")).json();
	const member = users.find((u: { username: string }) => u.username === owner.username);
	expect((await admin.request.delete("/api/admin/users/" + member.id)).status()).toBe(204);
	await admin.close();
	await page.getByRole("link", { name: "Simplificar deudas" }).click();
	await expect(page.getByText(/No hay deudas pendientes en la casa/)).toBeVisible();
	await expect(page.getByRole("link", { name: /Casa actual: Casa del sur/ })).toBeVisible();
	const beto = await invite("Beto");
	const caro = await invite("Carolina");
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const owe = async (name: string, from: string, to: string, amountMinor = 30000) => {
		const expense = await page.request.post("/api/expenses", {
			data: {
				name,
				expenseDate: "2026-07-10",
				amountMinor,
				kindId: kinds[0].id,
				paidByParticipantId: to,
				participantIds: [from],
				sendEmailNotifications: false,
			},
		});
		expect(expense.status()).toBe(201);
		return (await expense.json()).id;
	};
	return { ana, beto, caro, owe };
}

test("a household can trace a hypothetical payment without changing its debts", async ({
	page,
	request,
	browser,
}) => {
	const { ana, beto, caro, owe } = await createHousehold(page, request, browser);
	const light = await owe("Luz", ana.participantId, beto.participantId);
	const gas = await owe("Gas", beto.participantId, caro.participantId);
	await page.goto("/");
	await page.getByRole("link", { name: "Simplificar deudas" }).press("Enter");
	const plan = page.getByRole("region", { name: "Transferencias sugeridas" });
	await expect(plan).toContainText("Espera el acuerdo antes de pagarle a otra persona");
	await expect(page.getByRole("region", { name: "Tus deudas de hoy" })).toContainText(
		"Le debes a Beto",
	);
	await expect(plan).toContainText("Le pagarías a Carolina");
	await plan.getByText(/Ver de qué deudas sale/).press("Enter");
	await expect(plan.getByRole("link", { name: "Luz" })).toHaveAttribute(
		"href",
		"/expenses/" + light,
	);
	await expect(plan.getByRole("link", { name: "Gas" })).toHaveAttribute("href", "/expenses/" + gas);
	await expect(plan).toContainText("tú, Beto y Carolina");
	await page.getByText(/Ver deudas actuales/).press("Enter");
	const current = page.getByRole("region", { name: "Deudas actuales" });
	await expect(current).toContainText("Le debes a Beto");
	await expect(current).toContainText("Beto le debe a Carolina");
	await expectNoHorizontalOverflow(page, "expanded suggestion");
	await expectNoAccessibilityViolations(page, "settlement simulation");
	await plan.getByRole("link", { name: "Luz" }).press("Enter");
	await expect(page).toHaveURL("/expenses/" + light);
	await page.goBack();
	await expect(plan.getByRole("link", { name: "Luz" })).toBeFocused();
	await expect(plan.getByRole("link", { name: "Luz" })).toBeInViewport();

	// A longer chain doesn't always mean fewer transfers.
	await owe("Agua", ana.participantId, beto.participantId);
	await page.reload();
	await expect(plan).toContainText("Seguirían siendo 2 transferencias");
});

test("an offset needs every answer and losing the proposal response cannot repeat it", async ({
	page,
	browser,
	request,
}) => {
	const { ana, beto, owe } = await createHousehold(page, request, browser);
	const light = await owe("Luz", ana.participantId, beto.participantId);
	await owe("Gas", beto.participantId, ana.participantId);
	await page.goto("/settlements");
	await page.getByRole("button", { name: /Proponer compensación/ }).click();
	const proposal = page.getByRole("dialog");
	await expect(proposal).toContainText("Luz");
	await expect(proposal).toContainText("Gas");
	await expectNoHorizontalOverflow(page, "offset proposal");
	await expectNoAccessibilityViolations(page, "offset proposal");
	await proposal.getByRole("button", { name: "Cancelar" }).click();
	await page.getByRole("button", { name: /Proponer compensación/ }).press("Enter");
	await page.route(
		"**/api/settlements",
		async (route) => {
			expect((await route.fetch()).ok()).toBe(true);
			await route.abort();
		},
		{ times: 1 },
	);
	const confirm = proposal.getByRole("button", { name: "Proponer y aceptar" });
	await confirm.press("Enter");
	await expect(proposal.getByRole("alert")).toBeVisible();
	await confirm.press("Enter");
	await expect(page.getByRole("heading", { name: "Faltan respuestas" })).toBeVisible();
	const url = new URL(page.url()).pathname;
	const other = await browser.newPage();
	try {
		await signIn(other, beto.username);
		await other.goto("/settlements");
		await expect(other.getByRole("link", { name: /Falta tu respuesta/ })).toHaveCount(1);
		await expect(other.getByRole("region", { name: "Tus deudas de hoy" })).toContainText("$30.000");
		await other.getByRole("link", { name: /Falta tu respuesta/ }).click();
		await expect(other).toHaveURL(url);
		await other.goto(`${url}?aviso=guardado`);
		await expect(other.getByText("Tu aceptación quedó registrada.")).toHaveCount(0);
		await expect(other.getByRole("heading", { name: "Falta tu respuesta" })).toBeVisible();
		await other.getByRole("button", { name: "Revisar y aceptar" }).click();
		await other.getByRole("dialog").getByRole("button", { name: "Aceptar compensación" }).click();
		await expect(other.getByRole("heading", { name: "Compensación aplicada" })).toBeVisible();
		await expect(other.getByRole("status")).toBeFocused();
		await page.goto("/expenses/" + light);
		await expect(page.getByText(/\$30.000 por acuerdo/)).toBeVisible();
		await expect(page.getByRole("button", { name: /Marcar pendiente/ })).toHaveCount(0);
		await page.goto("/settlements");
		await expect(page.getByText(/No hay deudas pendientes en la casa/)).toBeVisible();
	} finally {
		await other.close();
	}
});

test("a redirected payment needs everyone and only the sender can confirm it", async ({
	page,
	browser,
	request,
}) => {
	const { ana, beto, caro, owe } = await createHousehold(page, request, browser);
	await owe("Luz", ana.participantId, beto.participantId, 50_000);
	await owe("Gas", beto.participantId, caro.participantId);
	await owe("Agua", beto.participantId, caro.participantId, 20_000);
	await page.goto("/settlements");
	const plan = page.getByRole("region", { name: "Transferencias sugeridas" });
	await expect(plan).toContainText("Seguirían siendo 2 transferencias");
	const breakdowns = plan.getByText(/Ver de qué deudas sale/);
	await expect(breakdowns).toHaveCount(2);
	await expect(breakdowns.filter({ hasText: "$30.000" })).toHaveCount(1);
	await expect(breakdowns.filter({ hasText: "$20.000" })).toHaveCount(1);
	const firstAmount = (await breakdowns.first().textContent())!.includes("$30.000")
		? "$30.000"
		: "$20.000";
	await breakdowns.first().press("Enter");
	await breakdowns.last().press("Enter");
	await expect(plan.getByText(/elige cuál proponer primero/)).toBeVisible();
	const choices = plan.getByRole("button", { name: /Proponer pago/ });
	await expect(choices).toHaveCount(2);
	await choices.first().click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("Carolina");
	await dialog.getByRole("button", { name: "Proponer y aceptar" }).click();
	await expect(page.getByRole("heading", { name: "Faltan respuestas" })).toBeVisible();
	const path = new URL(page.url()).pathname;
	await page.goto("/settlements");
	await breakdowns.last().press("Enter");
	await expect(plan.getByText(/tiene una propuesta en curso/)).toBeVisible();
	await expect(choices).toHaveCount(0);
	const middle = await browser.newPage();
	const last = await browser.newPage();
	try {
		for (const [actor, other] of [
			[beto, middle],
			[caro, last],
		] as const) {
			await signIn(other, actor.username);
			await other.goto(path);
			await other.getByRole("button", { name: "Revisar y aceptar" }).click();
			await other.getByRole("dialog").getByRole("button", { name: "Aceptar propuesta" }).click();
			await expect(other.getByRole("status")).toBeFocused();
			await expect(other.getByLabel("Fecha de la transferencia")).toHaveCount(0);
		}
		await page.goto("/");
		await page.getByRole("link", { name: "Revisar pago acordado" }).click();
		await expect(page.getByRole("heading", { name: "Falta revisar el pago" })).toBeVisible();
		await page.getByLabel("Fecha de la transferencia").fill("2026-07-12");
		await page.getByRole("button", { name: "Revisar pago" }).click();
		await expect(dialog).toContainText(`${firstAmount} a Carolina`);
		await expectNoHorizontalOverflow(page, "redirect payment");
		await expectNoAccessibilityViolations(page, "redirect payment");
		await page.route(
			"**/api/settlements/*/payment",
			async (route) => {
				expect((await route.fetch()).ok()).toBe(true);
				await route.abort();
			},
			{ times: 1 },
		);
		const confirm = dialog.getByRole("button", { name: "Registrar y aplicar" });
		await confirm.click();
		await expect(dialog.getByRole("alert")).toBeVisible();
		await confirm.press("Enter");
		await expect(page.getByRole("heading", { name: "Pago por acuerdo registrado" })).toBeVisible();
		await page.getByRole("link", { name: "Ver transferencia", exact: true }).click();
		await expect(page.getByText(/Este pago redujo varias deudas/)).toBeVisible();
		await expect(page.getByRole("button", { name: "Anular transferencia" })).toHaveCount(0);
		await middle.reload();
		await expect(
			middle.getByRole("heading", { name: "Pago por acuerdo registrado" }),
		).toBeVisible();
		await expect(middle.getByRole("link", { name: "Ver transferencia", exact: true })).toHaveCount(
			0,
		);
		await last.reload();
		await expect(last.getByRole("link", { name: "Ver transferencia", exact: true })).toBeVisible();
		await page.goto("/settlements");
		await expect(breakdowns).toHaveCount(1);
		await expect(breakdowns).toContainText(firstAmount === "$30.000" ? "$20.000" : "$30.000");
		await breakdowns.press("Enter");
		await expect(plan.getByRole("button", { name: /Proponer pago/ })).toBeVisible();
	} finally {
		await Promise.all([middle.close(), last.close()]);
	}
});
