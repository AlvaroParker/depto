import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
	connectApplication,
	currentHouseholdLink,
	openOnThisOrigin,
	publishCurrentDraft,
	signIn,
	uniqueName,
} from "./helpers";
import {
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
	expectNoHorizontalOverflowWithin,
} from "./ui-quality";

async function connect(page: Page) {
	const scope = "bills:observe bills:read";
	const { call, headers } = await connectApplication(page, "Buzón de boletas", scope, async () => {
		await expect(page.getByText(/Enviar avisos de boletas/)).toBeVisible();
		await expect(page.getByText(/Ver las cuentas del mes/)).toBeVisible();
		await expect(page.getByText(/Ver gastos, saldos/)).toHaveCount(0);
		await expectNoAccessibilityViolations(page, "bill permissions consent");
	});
	expect((await page.request.get("/api/expenses", { headers })).status()).toBe(403);
	expect(
		(await page.request.patch("/api/household-bills/observations", { headers, data: {} })).status(),
	).toBe(401);
	return {
		list: (month: string) => call("list_household_bills", { month, pageSize: 100 }),
		async send(args: Record<string, unknown>): Promise<string> {
			const result = await call("record_bill_observation", args);
			expect(result.replayed).toBe(false);
			return result.reviewUrl;
		},
	};
}

test("the household reviews a notice, takes the bill to its expense and reviews corrections separately", async ({
	page,
}) => {
	test.setTimeout(120000);
	await signIn(page);
	const providerName = uniqueName("Aguas");
	const month = "2023-12";
	const { participants } = await (await page.request.get("/api/participants")).json();
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const labels = [providerName + " norte", providerName + " sur"];
	for (const label of labels) {
		const rule = await page.request.put("/api/household-bills/rules", {
			data: {
				id: randomUUID(),
				label,
				updatedAt: null,
				merchantName: providerName,
				startMonth: month,
				endMonth: month,
				kindId: kinds[0].id,
				responsibleId: participants[0].id,
				participantIds: participants.slice(0, 2).map(({ id }: { id: string }) => id),
			},
		});
		expect(rule.ok()).toBe(true);
	}
	const { list, send } = await connect(page);
	const input = {
		idempotencyKey: randomUUID(),
		providerName,
		amountMinor: 22410,
		month: "2024-01",
		dueDate: "2024-01-04",
	};
	const reviewUrl = await send(input);
	const button = page.getByRole("button", { name: new RegExp(providerName + " .*Buzón") });
	// Creating a house selects it in this browser. The link must still open the connected one.
	const other = await page.request.post("/api/households", { data: { name: "Otra casa" } });
	const { householdId } = (await other.json()).household;
	try {
		await page.goto("/household/bills");
		await expect(currentHouseholdLink(page, "Otra casa")).toBeVisible();
		await expect(button).toHaveCount(0);
		expect(await openOnThisOrigin(page, reviewUrl)).toBe("/household/bills?month=2024-01#avisos");
		await expect(currentHouseholdLink(page, "Casa E2E")).toBeVisible();
		await expect(button).toBeVisible();
	} finally {
		await page.request.post("/api/households/leave", { data: { householdId } });
	}
	await page.goto("/household/bills?month=" + month);
	const dialog = page.getByRole("dialog");
	const row = page.getByRole("button", { name: new RegExp(labels[0]) });
	await button.focus();
	await page.keyboard.press("Enter");
	await expect(dialog.getByText(/No hay cuentas para este mes/)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(button).toBeFocused();
	async function select() {
		await button.click();
		await dialog.getByLabel("Mes de facturación").fill(month);
		const candidate = dialog.getByRole("radio", { name: new RegExp(labels[0]) });
		await expect(candidate).not.toBeChecked();
		await expect(dialog.getByRole("button", { name: "Guardar boleta" })).toBeDisabled();
		await candidate.check();
	}
	await select();
	const save = dialog.getByRole("button", { name: "Guardar boleta" });
	// Measure settled colors, not a button halfway through its enabled transition.
	await expect(save).toHaveCSS("opacity", "1");
	await expectNoHorizontalOverflowWithin(dialog, "bill notice");
	await expectNoAccessibilityViolations(page, "bill notice");
	await send({ ...input, version: 2, amountMinor: 22300 });
	await save.click();
	await expect(dialog.getByRole("alert")).toContainText("cambió");
	await dialog.getByRole("button", { name: "Actualizar lista" }).click();
	await expect(button).toContainText("22.300");
	await expect(row).toContainText("Por recibir");
	await select();
	await save.click();
	await expect(row).toContainText("$22.300");
	await expect(row).toContainText("Por pagar al proveedor");
	await expect(row).toContainText("Sin gasto vinculado");
	const listed = (await list(month)).bills.filter((b: { label: string }) =>
		labels.includes(b.label),
	);
	expect(listed).toMatchObject([
		{ label: labels[0], actualAmountMinor: 22300, status: "received" },
		{ label: labels[1], actualAmountMinor: null, status: "expected" },
	]);
	await row.click();
	await expect(dialog.getByText(/Último aviso usado/)).toContainText("Buzón de boletas");
	await expectNoAccessibilityViolations(page, "bill received from a notice");
	await dialog.getByRole("button", { name: "Preparar gasto" }).click();
	await page.waitForURL(/\/expenses\/drafts\/[^/]+\/edit$/);
	await page.goto(page.url().replace(/\/edit$/, ""));
	await publishCurrentDraft(page);
	await page.goto("/household/bills?month=" + month);
	await expect(row).toContainText("$11.150 por reembolsar");
	await expect(row).toContainText("Por pagar al proveedor");

	await send({ ...input, version: 3 });
	await page.reload();
	await select();
	await expect(dialog.getByRole("checkbox", { name: /Reemplazar/ })).not.toBeChecked();
	await expect(dialog.getByText(/El gasto vinculado de \$22\.300 no cambiará/)).toBeVisible();
	await expectNoHorizontalOverflowWithin(dialog, "notice for a linked bill");
	await dialog.getByRole("button", { name: "Descartar aviso" }).click();
	await dialog.getByRole("button", { name: "Confirmar descarte" }).click();
	await expect(button).toHaveCount(0);
	await expect(row).toContainText("$22.300");
	await expectNoHorizontalOverflow(page, "reviewed bills");
	await page.goto("/settings");
	const application = page.getByRole("listitem").filter({ hasText: "Buzón de boletas" }).first();
	await expect(application).toContainText("Lectura de las cuentas del mes");
	await expect(application).toContainText("Envío de avisos de boletas para revisión");
	await expect(application).not.toContainText("Lectura de gastos");
});
