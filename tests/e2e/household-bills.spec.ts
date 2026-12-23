import { expect, type Page, test } from "@playwright/test";
import { PNG_BYTES } from "../fixtures/files";
import { joinHousehold, leaveHousehold, publishCurrentDraft, signIn, uniqueName } from "./helpers";
import {
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
	expectNoHorizontalOverflowWithin,
} from "./ui-quality";

/** A bill of May 2024 whose boleta already arrived, divided between two people of the household. */
async function receiveBill(admin: Page, title: string, people: string[], amountMinor: number) {
	const { kinds } = await (await admin.request.get("/api/admin/expense-kinds")).json();
	const ruleId = crypto.randomUUID();
	const month = "2024-05";
	const rule = await admin.request.put("/api/household-bills/rules", {
		data: {
			enabled: true,
			endMonth: month,
			id: ruleId,
			intervalMonths: 1,
			kindId: kinds[0].id,
			label: title,
			participantIds: people,
			responsibleId: people[0],
			startMonth: month,
			updatedAt: null,
		},
	});
	expect(rule.status()).toBe(204);
	return {
		ruleId,
		async receive(actualAmountMinor = amountMinor) {
			const { bills } = await (
				await admin.request.get(`/api/household-bills?month=${month}`)
			).json();
			const { revision } = bills.find((bill: { ruleId: string }) => bill.ruleId === ruleId);
			const received = await admin.request.patch("/api/household-bills", {
				data: {
					action: "invoice",
					actualAmountMinor,
					dueDate: null,
					month,
					revision,
					ruleId,
				},
			});
			expect(received.status()).toBe(204);
		},
	};
}

async function expectCleanDialog(page: Page, context: string) {
	await expectNoHorizontalOverflow(page, context);
	await expectNoHorizontalOverflowWithin(page.getByRole("dialog"), context);
	await expectNoAccessibilityViolations(page, context);
}

test("the saved division of a bill becomes a draft, and publishing it links the expense", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await signIn(page);
	const { participants } = await (await page.request.get("/api/participants")).json();
	const people = participants.slice(0, 2).map(({ id }: { id: string }) => id);
	const title = uniqueName("Gas");
	const bill = await receiveBill(page, title, people, 9601);
	const preset = await page.request.post("/api/admin/split-presets", {
		data: {
			action: "create",
			input: {
				defaults: { ruleKey: bill.ruleId },
				members: people.map((participantId: string, i: number) => ({
					participantId,
					value: i ? null : 5000,
				})),
				method: "fixed",
				name: uniqueName("Por pieza"),
			},
		},
	});
	expect(preset.ok()).toBe(true);
	await bill.receive();

	await page.goto("/household/bills?month=2024-05");
	const row = page.getByRole("button", { name: new RegExp(title) });
	await row.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText("División propuesta de la boleta · $9.601")).toBeVisible();
	await expect(dialog.getByText("$4.601")).toBeVisible();
	await expectCleanDialog(page, "proposed split");
	await dialog.getByRole("button", { name: "Preparar gasto" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+\/edit$/);
	const note = page.getByText(/Al publicarlo, el gasto queda vinculado/);
	await expect(note).toBeVisible();

	// Nobody else starts a second one, and the same person continues the first.
	const draftUrl = page.url();
	await page.goto("/household/bills?month=2024-05");
	await expect(row).toContainText("Gasto en preparación");
	await row.click();
	await expect(dialog.getByRole("button", { name: "Preparar gasto" })).toHaveCount(0);
	await dialog.getByRole("link", { name: "Continuar borrador" }).click();
	await page.waitForURL(draftUrl);
	await page.goto(draftUrl.replace(/\/edit$/, ""));
	await publishCurrentDraft(page);
	await page.goto("/household/bills?month=2024-05");
	await expect(row).toContainText("Gasto vinculado");
	await expect(row).toContainText("$4.601 por reembolsar");
	await row.click();
	await expect(dialog.getByRole("link", { name: new RegExp(title) })).toBeVisible();
	await expectCleanDialog(page, "linked bill");
});

test("a bill that spans a departure is prorated there and linked once both accept", async ({
	browser,
	page,
}) => {
	test.setTimeout(150_000);
	await signIn(page);
	const guest = await joinHousehold(browser, page, "Persona que sale");
	const { participants } = await (await page.request.get("/api/participants")).json();
	const alvaro = participants.find(({ name }: { name: string }) => name === "Alvaro").id;
	const title = uniqueName("Internet");
	const bill = await receiveBill(page, title, [alvaro, guest.participantId], 31000);
	const departure = await page.request.put("/api/departures", {
		data: { departureOn: "2024-05-10", participantId: guest.participantId, version: null },
	});
	expect(departure.ok()).toBe(true);
	await bill.receive();

	await page.goto("/household/bills?month=2024-05");
	const row = page.getByRole("button", { name: new RegExp(title) });
	await row.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByText(/Reparte la cuenta por días/)).toBeVisible();
	await expectCleanDialog(page, "bill with a departure");
	await dialog.getByRole("link", { name: /Repartir por días/ }).click();
	await page.waitForURL(/\/departures\//);
	await expect(dialog.getByLabel("Total de la cuenta")).toHaveValue("31.000");
	await expect(dialog.getByLabel("Total de la cuenta")).not.toBeEditable();
	await expect(dialog.getByText(/10 de 31\s+días, entre 2 personas/)).toBeVisible();
	await expectCleanDialog(page, "prorated bill");
	await dialog.getByRole("button", { name: "Enviar propuesta" }).click();
	const charge = page.getByRole("listitem", { name: new RegExp(title) });
	await expect(charge).toContainText("Falta su respuesta");
	const departureUrl = new URL(page.url()).pathname;
	await page.getByRole("link", { name: "Cuentas del mes" }).first().click();
	await expect(row).toContainText("Por acordar en una salida");

	await guest.page.goto(departureUrl);
	const sign = guest.page.getByRole("button", { name: "Acepto pagar $5.000" });
	await expect(sign).toBeVisible();
	// A correction after opening the proposal must stop consent on the old amount.
	await bill.receive(24_800);
	await sign.click();
	await expect(guest.page.getByText("Hay que rehacerla", { exact: true })).toBeVisible();
	await expect(sign).toHaveCount(0);
	await expect(guest.page.getByRole("link", { name: "Ver el gasto" })).toHaveCount(0);

	await page.reload();
	await row.click();
	await expect(dialog.getByText(/monto de la propuesta difiere/)).toBeVisible();
	await dialog.getByRole("link", { name: /Ver la salida de/ }).click();
	await expect(dialog.getByLabel("Total de la cuenta")).toHaveValue("24.800");
	await dialog.getByRole("button", { name: "Enviar propuesta" }).click();
	await expect(dialog).toHaveCount(0);
	await guest.page.reload();
	await guest.page.getByRole("button", { name: "Acepto pagar $4.000" }).click();
	await expect(guest.page.getByRole("link", { name: "Ver el gasto" })).toBeVisible();
	await page.goto("/household/bills?month=2024-05");
	await expect(row).toContainText("Gasto vinculado");
	await expect(row).toContainText("$4.000 por reembolsar");
	await leaveHousehold(guest.page);
	await guest.context.close();
});

test("an admin schedules a provider and a member records, attaches, pays and matches explicitly", async ({
	page,
}) => {
	test.setTimeout(120000);
	const title = uniqueName("Agua");
	const dialog = page.getByRole("dialog");
	const row = page.getByRole("button", { name: new RegExp(title) });
	await signIn(page);
	const provider = await page.request.post("/api/household-information", {
		data: {
			title,
			customerReference: "00125",
			providerName: "Aguas del Valle",
			iconKey: "water",
			fields: [],
		},
	});
	expect(provider.ok()).toBe(true);
	const { item } = await provider.json();
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const { participants } = await (await page.request.get("/api/participants")).json();
	const created = await page.request.post("/api/expenses", {
		data: {
			name: title,
			kindId: kinds[0].id,
			amountMinor: 20900,
			expenseDate: "2024-03-03",
			paidByParticipantId: participants[0].id,
			participantIds: participants.slice(0, 2).map((p: { id: string }) => p.id),
			sendEmailNotifications: false,
		},
	});
	expect(created.ok()).toBe(true);

	await page.goto("/household");
	await page.getByRole("link", { name: "Cuentas del mes" }).click();
	await page.getByRole("button", { name: /Cambiar mes/ }).click();
	await page.getByLabel("Mes de la cuenta").fill("2024-02");
	await page.getByRole("button", { name: "Ver cuentas" }).click();
	await expect(page).toHaveURL(/month=2024-02/);
	const opener = page.getByRole("button", { name: /Crear primera regla|^Reglas$/ });
	const existing = (await opener.textContent())?.includes("Reglas");
	await opener.click();
	if (existing) await dialog.getByRole("button", { name: "Crear regla" }).click();
	await dialog.getByLabel("Nombre de la cuenta").fill(title);
	await dialog.getByLabel("Proveedor de Casa").selectOption(item.id);
	await dialog.getByLabel("Responsable").selectOption({ label: "Camila" });
	await dialog.getByLabel("Estimado en CLP").fill("18000");
	await dialog.getByLabel("Día de vencimiento").fill("31");
	await dialog.getByRole("button", { name: "Guardar regla" }).click();
	await expect(row).toContainText("29 feb");
	await expect(row).toContainText("$18.000");
	await page.getByRole("button", { name: "Mes anterior" }).click();
	await expect(page).toHaveURL(/month=2024-01/);
	await expect(row).toHaveCount(0);
	await page.context().clearCookies();
	await signIn(page, "camila");
	await page.goto("/household/bills?month=2024-02");
	await expect(page.getByRole("button", { name: "Reglas" })).toHaveCount(0);
	expect((await page.request.put("/api/household-bills/rules", { data: {} })).status()).toBe(403);
	await row.focus();
	await page.keyboard.press("Enter");
	await expect(dialog.getByText(/00125/)).toBeVisible();
	await expect(dialog.getByText("Aguas del Valle")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(row).toBeFocused();
	await row.click();
	await dialog.getByText("Registrar boleta").click();
	await dialog.getByLabel("Monto de la boleta en CLP").fill("20900");
	await dialog.getByLabel("Fecha de vencimiento").fill("2024-03-06");
	await dialog.getByRole("button", { name: "Guardar boleta" }).click();
	await expect(row).toContainText("$20.900");
	await row.click();
	await dialog.getByText("Adjuntar archivo").click();
	const input = dialog.locator('input[type="file"]');
	await input.setInputFiles({
		name: "agua.png",
		mimeType: "image/png",
		buffer: Buffer.from(PNG_BYTES),
	});
	await dialog.getByRole("button", { name: "Guardar archivo" }).click();
	await expect(page.getByText("Archivo guardado.", { exact: true })).toBeVisible();
	await row.click();
	const file = await dialog.getByRole("link", { name: /agua.png/ }).getAttribute("href");
	const response = await page.request.get(file!);
	expect(await response.body()).toEqual(Buffer.from(PNG_BYTES));
	expect(response.headers()["cache-control"]).toContain("no-store");
	await dialog.getByText("Marcar pago al proveedor").click();
	await dialog.getByLabel("Fecha de pago").fill("2024-03-03");
	await dialog.getByRole("button", { name: "Guardar pago" }).click();
	await expect(row).toContainText("Proveedor pagado");
	await expect(row).toContainText("Sin gasto vinculado");
	expect((await page.request.get(file!)).status()).toBe(404);
	await row.click();
	const latest = await dialog.getByRole("link", { name: /agua.png/ }).getAttribute("href");
	expect(await (await page.request.get(latest!)).body()).toEqual(Buffer.from(PNG_BYTES));
	await dialog.getByText("Buscar gasto").click();
	const candidate = dialog.getByRole("radio", { name: new RegExp(title) });
	await expect(candidate).not.toBeChecked();
	await candidate.check();
	await expectNoHorizontalOverflowWithin(dialog, "matching");
	await dialog.getByRole("button", { name: "Vincular gasto" }).click();
	await expect(row).toContainText("$10.450 por reembolsar");
	await expectNoHorizontalOverflow(page, "inbox");
	await expectNoAccessibilityViolations(page, "inbox");
	await row.click();
	await dialog.getByText("Desvincular gasto", { exact: true }).click();
	await dialog.getByRole("button", { name: "Confirmar desvinculación" }).click();
	await expect(row).toContainText("Sin gasto vinculado");
	await expect(row).toContainText("Proveedor pagado");
});
