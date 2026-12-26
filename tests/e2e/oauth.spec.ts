import { expect, test } from "@playwright/test";
import {
	connectApplication,
	currentHouseholdLink,
	openOnThisOrigin,
	signIn,
	uniqueName,
} from "./helpers";
import {
	expectNoAccessibilityViolations,
	expectNoHorizontalOverflow,
	expectNoHorizontalOverflowWithin,
} from "./ui-quality";

async function register(page: import("@playwright/test").Page, name: string, origin: string) {
	const response = await page.request.post("/oauth/register", {
		data: {
			client_name: name,
			grant_types: ["authorization_code", "refresh_token"],
			redirect_uris: [`${origin}/oauth/callback`],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
	});
	expect(response.status()).toBe(201);
	const client = await response.json();
	expect(client.scope.split(" ")).not.toContain("bills:observe");
	return client as { client_id: string };
}

function authorizationUrl(clientId: string, state: string, origin: string) {
	return `/oauth/authorize?${new URLSearchParams({
		client_id: clientId,
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
		redirect_uri: `${origin}/oauth/callback`,
		resource: origin,
		response_type: "code",
		scope: "drafts:read drafts:write expenses:read offline_access",
		state,
	}).toString()}`;
}

test("approves, denies, lists, and disconnects OAuth applications", async ({ context, page }) => {
	await signIn(page, "alvaro");
	const origin = new URL(page.url()).origin;
	await page.setViewportSize({ height: 700, width: 200 });

	const deniedName = "ClienteExtraordinariamenteLargo".repeat(4).slice(0, 100);
	const denied = await register(page, deniedName, origin);
	await page.goto(authorizationUrl(denied.client_id, "deny-state", origin));
	await expect(page.getByRole("heading", { name: `¿Conectar ${deniedName}?` })).toBeVisible();
	await expectNoHorizontalOverflow(page, "OAuth consent with a 100-character client name");
	await page.getByRole("button", { name: "Cancelar" }).click();
	await expect(page).toHaveURL(/\/oauth\/callback\?error=access_denied&state=deny-state/);

	const approvedName = uniqueName("Cliente aprobado");
	const approved = await register(page, approvedName, origin);
	await page.goto(authorizationUrl(approved.client_id, "approve-state", origin));
	await expect(page.getByText(approved.client_id, { exact: true })).toBeVisible();
	await expect(page.getByText("Permisos solicitados", { exact: true })).toBeVisible();
	await expect(page.getByText("Ver tus borradores, incluso los privados")).toBeVisible();
	await expect(page.getByText(/Ver gastos, productos y sus precios/)).toBeVisible();
	await page.getByRole("button", { name: "Permitir conexión" }).click();
	await expect(page).toHaveURL(/\/oauth\/callback\?code=[A-Za-z0-9_-]+&state=approve-state/);

	await page.goto("/settings");
	await expect(page.getByRole("heading", { name: "Aplicaciones conectadas" })).toBeVisible();
	// Verify the list itself before testing a replacement while a disconnect is in flight.
	const listed = await page.request.get("/api/oauth/grants");
	expect(listed.ok()).toBe(true);
	const { grants } = await listed.json();
	expect(grants).toContainEqual(
		expect.objectContaining({
			clientId: approved.client_id,
			scopes: ["drafts:read", "drafts:write", "expenses:read", "offline_access"],
			status: "awaiting_exchange",
		}),
	);
	expect(grants).not.toContainEqual(expect.objectContaining({ clientId: denied.client_id }));
	await expectNoHorizontalOverflow(page, "connected applications at 200x700");
	const application = page.getByRole("listitem").filter({ hasText: approvedName });
	await expect(application).toContainText("Lectura de gastos, productos y precios");
	await expect(application).toContainText("Lectura de borradores");
	await expect(application).toContainText("Esperando que la aplicación complete la conexión");
	await application.getByRole("button", { name: "Desconectar aplicación" }).click();
	const disconnectDialog = page.getByRole("dialog", { name: "Desconectar aplicación" });
	await expect(disconnectDialog).toContainText(approvedName);
	await expect(disconnectDialog).toContainText("Casa E2E");
	await expectNoHorizontalOverflowWithin(disconnectDialog, "disconnect dialog at 200x700");
	await expect(disconnectDialog).toContainText(approved.client_id);
	const disconnect = disconnectDialog.getByRole("button", { name: "Desconectar aplicación" });
	// The application is connected again in another tab before the successful answer arrives here.
	// Changing Playwright's routing as the response arrives can interrupt the immediate list refresh.
	const disconnectRoute = "**/api/oauth/grants/*";
	await page.route(disconnectRoute, async (route) => {
		const result = await route.fetch();
		expect(result.status()).toBe(204);
		const otherTab = await context.newPage();
		await otherTab.goto(authorizationUrl(approved.client_id, "again-state", origin));
		await otherTab.getByRole("button", { name: "Permitir conexión" }).click();
		await expect(otherTab).toHaveURL(/\/oauth\/callback\?code=[A-Za-z0-9_-]+&state=again-state/);
		await otherTab.close();
		await route.fulfill({ response: result });
	});
	await disconnect.press("Enter");
	const notice = page.getByRole("region", { name: "Aplicaciones conectadas" }).getByRole("status");
	await expect(notice).toContainText("La aplicación tiene otra conexión, que sigue en la lista.");
	await expect(notice).toBeFocused();
	await expectNoHorizontalOverflow(page, "replaced connection notice at 200x700");
	// The new connection is listed without reloading, and only ends when the person confirms it.
	await expect(application).toHaveCount(1);
	await page.unroute(disconnectRoute);
	await application.getByRole("button", { name: "Desconectar aplicación" }).click();
	await disconnect.press("Enter");
	await expect(notice).toHaveText(`Se cerró esta conexión de ${approvedName} con Casa E2E.`);
	await expect(notice).toBeFocused();
	await expect(application).not.toBeVisible();
	await expect(page.getByText(deniedName)).not.toBeVisible();
});

test("explains report permissions and opens each report in the connected house", async ({
	page,
}) => {
	await signIn(page, "alvaro");
	await page.setViewportSize({ height: 700, width: 200 });
	const { participants } = await (await page.request.get("/api/participants")).json();
	const camila = participants.find(({ name }: { name: string }) => name === "Camila");
	const name = uniqueName("Informes");
	const { call } = await connectApplication(
		page,
		name,
		"reimbursements:preview settlements:read statements:read",
		async () => {
			await expect(page.getByText(/Este permiso no permite registrar pagos/)).toBeVisible();
			await expect(page.getByText(/no permite proponer ni aceptar acuerdos/)).toBeVisible();
			await expect(page.getByText(/Ver tu estado de cuenta de cada mes/)).toBeVisible();
			await expect(page.getByText(/Ver gastos, saldos/)).toHaveCount(0);
			await expectNoHorizontalOverflow(page, "report permissions consent at 200x700");
			await expectNoAccessibilityViolations(page, "report permissions consent");
		},
	);
	const { plan, reviewUrl: settlements } = await call("get_settlement_plan");
	const { reviewUrl: statement } = await call("get_monthly_statement", { month: "2024-01" });
	expect(plan.people).toContainEqual(expect.objectContaining({ id: plan.callerParticipantId }));
	const { code } = await call("preview_reimbursement", {
		amountMinor: Number.MAX_SAFE_INTEGER,
		paidToParticipantId: camila.id,
	});
	expect(code).toBe("INSUFFICIENT_BALANCE");

	// Creating a house selects it in this browser. The links must still open the connected one.
	const other = await page.request.post("/api/households", { data: { name: "Otra casa" } });
	const { householdId } = (await other.json()).household;
	try {
		for (const [url, path, heading] of [
			[settlements, "/settlements", "Simplificar deudas"],
			[statement, "/statements?month=2024-01", "Estado de cuenta"],
		]) {
			await page.request.put("/api/households/current", { data: { householdId } });
			await page.goto("/");
			await expect(currentHouseholdLink(page, "Otra casa")).toBeVisible();
			expect(await openOnThisOrigin(page, url)).toBe(path);
			await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
			await expect(currentHouseholdLink(page, "Casa E2E")).toBeVisible();
		}
	} finally {
		await page.request.post("/api/households/leave", { data: { householdId } });
	}
	await page.goto("/settings");
	const application = page.getByRole("listitem").filter({ hasText: name });
	await expect(application).toContainText("Cálculo previo de tus pagos");
	await expect(application).toContainText("Lectura de deudas de la casa y cómo simplificarlas");
	await expect(application).toContainText("Lectura de tus estados de cuenta");
	await expect(application).not.toContainText("Lectura de gastos");
	await expectNoHorizontalOverflow(page, "report permissions in settings at 200x700");
});
