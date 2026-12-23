import { createHash, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { publishCurrentDraft, signIn, uniqueName } from "./helpers";
import {
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
	expectNoHorizontalOverflowWithin,
} from "./ui-quality";

async function connect(page: Page) {
	const resource = new URL(page.url()).origin;
	const redirect_uri = resource + "/oauth/callback";
	const scope = "bills:observe";
	const registration = await page.request.post("/oauth/register", {
		data: { client_name: "Buzón de boletas", redirect_uris: [redirect_uri], scope },
	});
	expect(registration.status()).toBe(201);
	const { client_id } = await registration.json();
	const code_verifier = randomUUID() + randomUUID();
	await page.goto(
		"/oauth/authorize?" +
			new URLSearchParams({
				client_id,
				redirect_uri,
				resource,
				scope,
				state: "test",
				response_type: "code",
				code_challenge_method: "S256",
				code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
			}),
	);
	await expect(page.getByText(/Enviar avisos de boletas/)).toBeVisible();
	await expect(page.getByText(/Ver gastos, saldos/)).toHaveCount(0);
	await page.getByRole("button", { name: "Permitir conexión" }).click();
	await page.waitForURL(/callback\?code=/);
	const response = await page.request.post("/oauth/token", {
		form: {
			grant_type: "authorization_code",
			client_id,
			redirect_uri,
			resource,
			code_verifier,
			code: new URL(page.url()).searchParams.get("code")!,
		},
	});
	const token = await response.json();
	expect(token.scope).toBe(scope);
	const headers = { authorization: "Bearer " + token.access_token };
	expect((await page.request.get("/api/expenses", { headers })).status()).toBe(403);
	expect(
		(await page.request.patch("/api/household-bills/observations", { headers, data: {} })).status(),
	).toBe(401);
	return async (args: Record<string, unknown>) => {
		const response = await page.request.post("/mcp", {
			headers: { ...headers, accept: "application/json, text/event-stream" },
			data: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "record_bill_observation", arguments: args },
			},
		});
		const { result } = await response.json();
		expect(result.structuredContent.replayed).toBe(false);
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
	const send = await connect(page);
	const input = {
		idempotencyKey: randomUUID(),
		providerName,
		amountMinor: 22410,
		month: "2024-01",
		dueDate: "2024-01-04",
	};
	await send(input);
	await page.goto("/household/bills?month=" + month);
	const button = page.getByRole("button", { name: new RegExp(providerName + " .*Buzón") });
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
	await expectNoHorizontalOverflowWithin(dialog, "bill notice");
	await expectNoAccessibilityViolations(page, "bill notice");
	await send({ ...input, version: 2, amountMinor: 22300 });
	const save = dialog.getByRole("button", { name: "Guardar boleta" });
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
});
