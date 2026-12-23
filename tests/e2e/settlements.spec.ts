import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import { expectNoAccessibilityViolations, expectNoHorizontalOverflow } from "./ui-quality";

test("a household can trace a hypothetical payment without changing its debts", async ({
	page,
	request,
}) => {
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
	await page.context().clearCookies();
	await signIn(page, owner.username);
	const home = await page.request.post("/api/households", { data: { name: "Casa del sur" } });
	expect(home.status()).toBe(201);
	const { household: ana } = await home.json();
	const left = await page.request.post("/api/households/leave", {
		data: { householdId: owner.householdId },
	});
	expect(left.ok()).toBe(true);
	const beto = await invite("Beto");
	const caro = await invite("Carolina");
	const { kinds } = await (await page.request.get("/api/admin/expense-kinds")).json();
	const owe = async (name: string, from: string, to: string) => {
		const expense = await page.request.post("/api/expenses", {
			data: {
				name,
				expenseDate: "2026-07-10",
				amountMinor: 30000,
				kindId: kinds[0].id,
				paidByParticipantId: to,
				participantIds: [from],
				sendEmailNotifications: false,
			},
		});
		expect(expense.status()).toBe(201);
		return (await expense.json()).id;
	};
	const light = await owe("Luz", ana.participantId, beto.participantId);
	const gas = await owe("Gas", beto.participantId, caro.participantId);
	await page.goto("/");
	await page.getByRole("link", { name: "Simplificar deudas" }).press("Enter");
	const plan = page.getByRole("region", { name: "Transferencias sugeridas" });
	await expect(plan).toContainText("Por ahora, paga solo a quien le debes");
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
});
