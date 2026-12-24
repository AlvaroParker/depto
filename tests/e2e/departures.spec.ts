import { type Browser, expect, type Page, test } from "@playwright/test";
import { signIn, uniqueName } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

/** Joins the household that `admin` runs with a new account, already signed in. */
async function join(browser: Browser, admin: Page, name: string) {
	const password = process.env.E2E_PASSWORD!;
	const displayName = uniqueName(name);
	const username = `salida-${crypto.randomUUID().slice(0, 12)}`;
	const { invitation } = (await (
		await admin.request.post("/api/admin/invitations", { data: { role: "member" } })
	).json()) as { invitation: { token: string } };
	const context = await browser.newContext({
		reducedMotion: "reduce",
		viewport: admin.viewportSize(),
	});
	const page = await context.newPage();
	const registered = await page.request.post("/api/invitations/register", {
		data: {
			displayName,
			email: `${username}@example.com`,
			password,
			passwordConfirmation: password,
			token: invitation.token,
			username,
		},
	});
	expect(registered.ok()).toBe(true);
	await signIn(page, username, password);
	const { participants } = (await (await admin.request.get("/api/participants")).json()) as {
		participants: { id: string; name: string }[];
	};
	return {
		context,
		displayName,
		householdId: (await registered.json()).household.householdId as string,
		page,
		participantId: participants.find((participant) => participant.name === displayName)!.id,
	};
}

async function leave(page: Page) {
	await page.goto("/households");
	await page.getByRole("button", { name: /^Salir de / }).click();
	await page
		.getByRole("dialog", { name: "Salir de la casa" })
		.getByRole("button", { name: "Salir de la casa" })
		.click();
	await page.getByRole("link", { name: /Sin acceso desde el/ }).click();
	await expect(
		page.getByRole("heading", { level: 1, name: /Lo que te quedó pendiente/ }),
	).toBeVisible();
}

test("after removal, the departure list and the household header change together", async ({
	browser,
	page,
}) => {
	await signIn(page);
	const guest = await join(browser, page, "Ana");
	const other = await guest.page.request.post("/api/households", {
		data: { name: "Casa del sur" },
	});
	expect(other.status()).toBe(201);
	const selected = await guest.page.request.put("/api/households/current", {
		data: { householdId: guest.householdId },
	});
	expect(selected.ok()).toBe(true);
	await guest.page.goto("/settings");
	await expect(guest.page.getByRole("link", { name: /Casa actual: Casa E2E/ })).toBeVisible();

	// This navigation retains the current layout while the server selects the remaining home.
	const { users } = await (await page.request.get("/api/admin/users")).json();
	const member = users.find(
		(user: { participantId: string }) => user.participantId === guest.participantId,
	);
	expect((await page.request.delete("/api/admin/users/" + member.id)).status()).toBe(204);
	await guest.page.getByRole("link", { name: /Salidas de la casa/ }).click();
	await expect(guest.page.getByRole("heading", { name: "Salidas de la casa" })).toBeVisible();
	await expect(guest.page.getByRole("link", { name: /Casa actual: Casa del sur/ })).toBeVisible();
	await guest.context.close();
});

test("a departure bill stays in place, survives accidents, and is sent once", async ({
	browser,
	page,
}) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await signIn(page);
	const leaver = await join(browser, page, "Persona que sale");
	const stated = await page.request.put("/api/departures", {
		data: { departureOn: "2026-03-10", participantId: leaver.participantId, version: null },
	});
	const { departure } = (await stated.json()) as { departure: { id: string } };
	await page.goto(`/departures/${departure.id}`);
	const opener = page.getByRole("button", { name: "Agregar una cuenta" });
	await opener.click();
	const form = page.getByRole("dialog", { name: "Cuenta del último periodo" });
	const bill = uniqueName("Agua de marzo");
	await form.getByLabel("¿Qué cuenta es?").fill(bill);
	await form.getByLabel("Total de la cuenta").fill("31.000");
	await form.getByLabel("¿Quién la pagó?").selectOption({ label: "Tú" });
	// Other specs leave people in this household. Only these two share the bill.
	for (const person of await form.getByRole("checkbox").all()) await person.uncheck();
	await form.getByRole("checkbox", { exact: true, name: "Tú" }).check();

	// Fields appear and disappear below the answer, never under the pointer. It stays fully in view,
	// because a browser scrolls on its own to show a control that is not.
	const pending = form.getByRole("radio", { name: "Todavía no" });
	await pending.evaluate((radio) => {
		radio.closest("[data-charge-fields]")!.scrollTop = 20;
	});
	const before = await pending.boundingBox();
	await pending.click();
	await expect(form.getByRole("button", { name: "Anotar cuenta" })).toBeVisible();
	expect(await pending.boundingBox()).toEqual(before);
	await form.getByRole("radio", { name: "Sí, tengo el total" }).click();
	expect(await pending.boundingBox()).toEqual(before);

	// The browser closes a dialog by itself when Escape repeats without any other action.
	for (let press = 0; press < 3; press++) await page.keyboard.press("Escape");
	await expect(form.getByText("¿Salir sin enviar?")).toBeVisible();
	await expectNoAccessibilityViolations(page, "departure bill leave prompt");
	await form.getByRole("button", { name: "Seguir editando" }).click();
	await page.mouse.click(2, 2);
	await form.getByRole("button", { name: "Seguir editando" }).click();
	await expect(form.getByLabel("Total de la cuenta")).toHaveValue("31.000");

	const send = form.getByRole("button", { name: "Enviar propuesta" });
	await page.route("**/charges", (route) => route.abort());
	await send.click();
	await expect(form.getByRole("alert")).toContainText("No pudimos conectarnos");
	await expectNoHorizontalOverflow(page, "departure bill");
	await expectNoAccessibilityViolations(page, "departure bill");
	await page.unroute("**/charges");
	await send.click();
	await expect(form).toBeHidden();
	const proposal = page.getByRole("listitem", { name: bill });
	await expect(proposal).toHaveCount(1);
	await expect(proposal).toContainText("Reembolso para ti$5.000");

	await opener.click();
	await form.getByLabel("¿Qué cuenta es?").fill("Gas");
	await form.getByRole("button", { name: "Cancelar" }).click();
	await form.getByRole("button", { name: "Descartar" }).click();
	await expect(form).toBeHidden();
	await expect(opener).toBeFocused();
	await leaver.context.close();
});

test("someone who left agrees on the last bill and settles without household access", async ({
	browser,
	page,
}) => {
	const bill = uniqueName("Luz de marzo");
	await signIn(page);
	const {
		context: guestContext,
		displayName,
		page: guest,
		participantId: leaver,
	} = await join(browser, page, "Persona que sale");
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const { participants } = (await (await page.request.get("/api/participants")).json()) as {
		participants: { id: string; name: string }[];
	};
	const payer = participants.find(({ name }) => name === "Alvaro")!.id;
	const created = await page.request.post("/api/expenses", {
		data: {
			amountMinor: 30000,
			expenseDate: "2026-03-05",
			initialPaidParticipantIds: [],
			kindId: kinds[0].id,
			name: uniqueName("Arriendo"),
			paidByParticipantId: payer,
			participantIds: [leaver, payer],
			sendEmailNotifications: false,
		},
	});
	expect(created.status()).toBe(201);
	const { id: expenseId } = (await created.json()) as { id: string };

	await leave(guest);

	// Only the private page stays open: the rest of the household is gone.
	const settlementUrl = guest.url();
	await guest.goto(`/expenses/${expenseId}`);
	await expect(guest).toHaveURL(/\/households/);
	expect((await guest.request.get("/api/expenses")).status()).toBe(403);
	await guest.goto(settlementUrl);

	await guest.getByLabel("Tu último día en la casa").fill("2026-03-10");
	await guest.getByRole("button", { name: "Guardar el día" }).click();
	await guest.getByRole("button", { name: "Agregar una cuenta" }).click();
	const form = guest.getByRole("dialog", { name: "Cuenta del último periodo" });
	await form.getByLabel("¿Qué cuenta es?").fill(bill);
	await form.getByLabel("Total de la cuenta").fill("31.000");
	await form.getByLabel("¿Quién la pagó?").selectOption({ label: "Alvaro" });
	// Ten of 31 days, shared by two: 5.000 for whoever leaves.
	await expect(form.getByText("10 de 31 días, entre 2 personas")).toBeVisible();
	await expect(form.getByText(/Al enviar, aceptas deber \$5\.000/)).toBeVisible();
	await form.getByRole("button", { name: "Enviar propuesta" }).click();
	const proposal = guest.getByRole("listitem", { name: bill });
	await expect(proposal).toContainText("Por acordar");
	await expect(guest.getByRole("heading", { name: "Debes $15.000" })).toBeVisible();

	await page.goto("/");
	await page
		.getByRole("link", { name: `Hay una propuesta de la salida de ${displayName}` })
		.click();
	await page.getByRole("button", { name: "Acepto recibir $5.000" }).click();
	await expect(page.getByRole("listitem", { name: bill })).toContainText("Acordada");

	await guest.reload();
	await expect(guest.getByRole("heading", { name: "Debes $20.000" })).toBeVisible();
	await guest.getByRole("button", { name: "Registrar una transferencia" }).click();
	const transfer = guest.getByRole("dialog", { name: "Transferencia a Alvaro" });
	await transfer.getByLabel("¿Qué día?").fill("2026-03-15");
	await transfer.getByRole("button", { name: "Revisar" }).click();
	await expect(transfer.getByText("Queda pagado")).toHaveCount(2);
	const record = transfer.getByRole("button", { name: "Registrar transferencia" });
	await expect(record).toBeDisabled();
	await transfer.getByRole("checkbox", { name: /Ya hice esta transferencia/ }).check();
	// The server records it, but the answer never arrives. Repeating it must not record another.
	await guest.route("**/api/former/*/transfers", async (route) => {
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	});
	await record.click();
	await expect(transfer.getByText("No sabemos si quedó registrada")).toBeVisible();
	await expectNoAccessibilityViolations(guest, "unanswered former transfer");
	await guest.unroute("**/api/former/*/transfers");
	await transfer.getByRole("button", { name: "Reintentar registro" }).click();
	await expect(guest.getByText(/No debes nada y nadie te debe/)).toBeVisible();
	await expect(
		guest
			.getByRole("region", { exact: true, name: "Transferencias" })
			.getByRole("heading", { exact: true, name: "A Alvaro" }),
	).toHaveCount(1);

	await guest.getByRole("button", { name: "Guardar estado final" }).click();
	await expect(guest.getByText("El estado final n.º 1 ya guarda esto.")).toBeVisible();
	await expectNoHorizontalOverflow(guest, "former member settlement");
	await expectNoAccessibilityViolations(guest, "former member settlement");
	await guestContext.close();
});

test("an agreement is undone after someone left only when the same people accept", async ({
	browser,
	page,
}) => {
	test.setTimeout(180_000);
	await signIn(page);
	// A previous run leaves an open debt to someone who has left. The planner
	// correctly withholds suggestions in that household, so start a separate one.
	const owner = await join(browser, page, "Titular");
	const admin = owner.page;
	const home = await admin.request.post("/api/households", {
		data: { name: uniqueName("Casa de cierre") },
	});
	expect(home.status()).toBe(201);
	const leaver = await join(browser, admin, "Persona que sale");
	const middle = await join(browser, admin, "Del medio");
	const last = await join(browser, admin, "Quien recibe");
	const { kinds } = await (await admin.request.get("/api/admin/expense-kinds")).json();
	for (const [debtor, creditor, name] of [
		[leaver, middle, "Arriendo"],
		[middle, last, "Regalo privado"],
	] as const) {
		const created = await creditor.page.request.post("/api/expenses", {
			data: {
				amountMinor: 10_000,
				expenseDate: "2026-03-05",
				initialPaidParticipantIds: [],
				kindId: kinds[0].id,
				name: uniqueName(name),
				paidByParticipantId: creditor.participantId,
				participantIds: [debtor.participantId],
				sendEmailNotifications: false,
			},
		});
		expect(created.status()).toBe(201);
	}
	const accept = async ({ page }: typeof leaver, path: string) => {
		await page.goto(path);
		await page.getByRole("button", { exact: true, name: "Revisar y aceptar" }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: /^Aceptar/ }).click();
		await expect(dialog).toBeHidden();
	};
	await leaver.page.goto("/settlements");
	await leaver.page
		.getByText(/Ver de qué deudas sale/)
		.filter({ hasText: last.displayName })
		.click();
	await leaver.page.getByRole("button", { name: /Proponer pago/ }).click();
	await leaver.page.getByRole("button", { name: "Proponer y aceptar" }).click();
	await expect(leaver.page.getByRole("heading", { level: 1 })).toContainText("Faltan respuestas");
	const path = new URL(leaver.page.url()).pathname;
	for (const person of [middle, last]) await accept(person, path);
	await leaver.page.reload();
	await leaver.page.getByLabel("Fecha de la transferencia").fill("2026-03-06");
	await leaver.page.getByRole("button", { name: "Revisar pago" }).click();
	const payment = leaver.page.getByRole("dialog");
	await expect(payment).toContainText(`Transferiste $10.000 a ${last.displayName}`);
	await payment.getByRole("button", { name: "Registrar y aplicar" }).click();
	await expect(
		leaver.page.getByRole("heading", { name: "Pago por acuerdo registrado" }),
	).toBeVisible();

	await leave(leaver.page);
	const agreement = leaver.page.getByRole("listitem", { name: /^Tu pago directo/ });
	await leaver.page.getByText("Acuerdos aplicados (1)").click();
	await expect(agreement).toContainText("También descuenta una deuda entre otras personas.");
	await expect(leaver.page.getByText("Regalo privado")).toHaveCount(0);
	await agreement.getByRole("button", { name: "Pedir deshacerlo" }).click();
	const ask = leaver.page.getByRole("dialog", { name: "Pedir deshacer el acuerdo" });
	await expect(ask).toContainText(`Vuelves a deber $10.000 a ${middle.displayName}.`);
	await expectNoAccessibilityViolations(leaver.page, "undo dialog");
	await ask.getByRole("button", { name: "Pedir deshacerlo" }).click();
	await expect(ask).toBeHidden();
	await expect(agreement).toContainText("Pediste deshacerlo.");
	await expectNoHorizontalOverflow(leaver.page, "former agreements");
	await expectNoAccessibilityViolations(leaver.page, "former agreements");

	// Running the household does not count as anyone's answer.
	await admin.goto(path);
	await expect(admin.getByRole("heading", { level: 1 })).toContainText(
		"No encontramos lo que buscas",
	);
	await middle.page.goto(path);
	await middle.page.getByRole("link", { name: "Ver solicitud de reversa" }).click();
	await expect(middle.page.getByRole("heading", { level: 1 })).toContainText("Falta tu respuesta");
	const undoPath = new URL(middle.page.url()).pathname;
	for (const person of [middle, last]) await accept(person, undoPath);

	await leaver.page.reload();
	await expect(leaver.page.getByRole("heading", { name: "Debes $10.000" })).toBeVisible();
	await expect(leaver.page.getByText(/\$10\.000 no están pagando nada/)).toBeVisible();
	for (const { context } of [leaver, middle, last, owner]) await context.close();
});
