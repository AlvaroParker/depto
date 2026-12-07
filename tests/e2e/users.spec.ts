import { expect, type Page, test } from "@playwright/test";
import { currentHouseholdLink, expectHouseholdAdmin, signIn } from "./helpers";

function suffix(): string {
	return `${Date.now()}-${Math.round(Math.random() * 10_000)}`;
}

function password(): string {
	const value = process.env.E2E_PASSWORD;
	if (!value) throw new Error("E2E_PASSWORD was not configured.");
	return value;
}

async function createAccess(
	page: Page,
	input: { displayName: string; role: "admin" | "member"; username: string },
) {
	await page.getByLabel("Nombre", { exact: true }).fill(input.displayName);
	await page.getByLabel("Usuario", { exact: true }).fill(input.username);
	await page.getByLabel("Rol en la casa", { exact: true }).selectOption(input.role);
	await page.getByLabel("Correo", { exact: true }).fill(`${input.username}@example.com`);
	await page.getByLabel("Contraseña inicial").fill(password());
	await page.getByRole("button", { name: "Crear acceso" }).click();
	await expect(page.getByText(`@${input.username}`, { exact: true })).toBeVisible();
}

test("blocks members from household administration", async ({ page }) => {
	await signIn(page, "camila");
	const statuses = await page.evaluate(async () => {
		const json = { "content-type": "application/json" };
		return Promise.all([
			fetch("/api/admin/users").then((response) => response.status),
			fetch("/api/admin/users/trinidad", {
				body: JSON.stringify({ displayName: "Sin permiso", username: "sin-permiso" }),
				headers: json,
				method: "PATCH",
			}).then((response) => response.status),
			fetch("/api/admin/users/camila/role", {
				body: JSON.stringify({ role: "admin" }),
				headers: json,
				method: "PUT",
			}).then((response) => response.status),
			fetch("/api/admin/invitations", { body: "{}", headers: json, method: "POST" }).then(
				(response) => response.status,
			),
		]);
	});
	expect(statuses).toEqual([403, 403, 403, 403]);
	await expectHouseholdAdmin(page, false);
	await page.goto("/settings/users");
	await expect(page).toHaveURL(/\/settings$/);
});

test("keeps keyboard focus inside account dialogs and restores the trigger", async ({ page }) => {
	await signIn(page, "alvaro");
	await page.goto("/settings/users");
	const trigger = page.getByRole("button", { name: "Editar a Camila" });

	await trigger.click();
	const dialog = page.getByRole("dialog", { name: "Editar acceso" });
	await expect(dialog.getByRole("button", { name: "Cerrar" })).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Escape");

	await expect(dialog).not.toBeVisible();
	await expect(trigger).toBeFocused();
});

test("lets admins add, edit, and remove member bank details", async ({ page }) => {
	const id = suffix();
	const displayName = `Cuenta bancaria ${id}`;

	await signIn(page, "alvaro");
	await page.goto("/settings/users");
	await createAccess(page, { displayName, role: "member", username: `bank-${id}` });
	const userCard = page
		.locator("article")
		.filter({ has: page.getByRole("heading", { exact: true, name: displayName }) });
	await userCard
		.getByRole("button", { name: `Administrar datos bancarios de ${displayName}` })
		.click();

	let dialog = page.getByRole("dialog", { name: "Datos bancarios" });
	await dialog.getByLabel("RUT").fill("189726317");
	await dialog.getByLabel("Tipo de cuenta").selectOption("Cuenta Vista");
	await dialog.getByLabel("Número de cuenta").fill("001234");
	await dialog.getByLabel("Banco").fill("Banco inicial");
	await dialog.getByRole("button", { name: "Guardar datos bancarios" }).click();
	await expect(page.getByRole("status").first()).toContainText(
		`Datos bancarios de ${displayName} actualizados`,
	);
	await expect(userCard.getByText("Banco inicial · Cuenta Vista", { exact: true })).toBeVisible();

	await userCard
		.getByRole("button", { name: `Administrar datos bancarios de ${displayName}` })
		.click();
	dialog = page.getByRole("dialog", { name: "Datos bancarios" });
	await expect(dialog.getByLabel("RUT")).toHaveValue("18.972.631-7");
	await dialog.getByLabel("Tipo de cuenta").selectOption("Cuenta Corriente");
	await dialog.getByLabel("Banco").fill("Banco actualizado");
	await dialog.getByRole("button", { name: "Guardar datos bancarios" }).click();
	await expect(
		userCard.getByText("Banco actualizado · Cuenta Corriente", { exact: true }),
	).toBeVisible();

	await userCard
		.getByRole("button", { name: `Administrar datos bancarios de ${displayName}` })
		.click();
	await page.getByRole("button", { name: "Eliminar datos bancarios", exact: true }).click();
	const removal = page.getByRole("dialog", { name: "Eliminar datos bancarios" });
	await removal.getByRole("button", { name: "Eliminar datos bancarios" }).click();
	await expect(userCard.getByText("Datos bancarios pendientes", { exact: true })).toBeVisible();
});

test("lets admins update member logins, roles, and removal", async ({ page }) => {
	const id = suffix();
	const memberUsername = `editable-${id}`;
	const editedUsername = `edited-${id}`;
	const editedDisplayName = `Miembro renovado ${id}`;
	const editedPassword = `${password()}-nuevo`;
	const adminUsername = `segunda-${id}`;

	await signIn(page, "alvaro");
	await page.goto("/settings/users");
	await createAccess(page, {
		displayName: `Miembro ${id}`,
		role: "member",
		username: memberUsername,
	});
	await createAccess(page, { displayName: `Admin ${id}`, role: "admin", username: adminUsername });

	await page.getByRole("button", { name: `Editar a Miembro ${id}` }).click();
	const editDialog = page.getByRole("dialog", { name: "Editar acceso" });
	await editDialog.getByLabel("Nombre visible").fill(editedDisplayName);
	await editDialog.getByLabel("Usuario", { exact: true }).fill(editedUsername);
	await editDialog.getByLabel("Correo", { exact: true }).fill(`${editedUsername}@example.com`);
	await editDialog.getByLabel("Nueva contraseña").fill(editedPassword);
	await editDialog.getByRole("button", { name: "Guardar cambios" }).click();
	await expect(editDialog).not.toBeVisible();
	await expect(page.getByText(`@${editedUsername}`, { exact: true })).toBeVisible();

	await page.getByRole("button", { name: `Cambiar rol de ${editedDisplayName}` }).click();
	const roleDialog = page.getByRole("dialog", { name: `Rol de ${editedDisplayName}` });
	await roleDialog.getByLabel("Administrador").check();
	await roleDialog.getByRole("button", { name: "Guardar rol" }).click();
	await expect(page.getByRole("status").first()).toHaveText(
		`${editedDisplayName} ahora es administrador.`,
	);

	await page.getByRole("button", { name: `Quitar a Admin ${id} de la casa` }).click();
	await page
		.getByRole("dialog", { name: "Quitar de la casa" })
		.getByRole("button", { name: "Quitar acceso" })
		.click();
	const notice = page.getByRole("status").first();
	await expect(notice).toHaveText(`Admin ${id} ya no tiene acceso a esta casa.`);
	await expect(notice).toBeFocused();

	// Without another household, the removed account has no ledger access at all.
	await page.context().clearCookies();
	await page.goto("/login");
	await page.getByLabel("Usuario").fill(adminUsername);
	await page.getByLabel("Contraseña").fill(password());
	await page.getByRole("button", { name: "Ingresar" }).click();
	await page.waitForURL(/\/households$/);
	await expect(
		page.getByRole("heading", { name: "Todavía no participas en ninguna casa." }),
	).toBeVisible();

	await page.context().clearCookies();
	await signIn(page, editedUsername, editedPassword);
	await expectHouseholdAdmin(page, true);
});

test("lets one account work in two households with different roles", async ({ browser, page }) => {
	const id = suffix();
	const ownerUsername = `duena-${id}`;
	const guestUsername = `invitada-${id}`;

	await signIn(page, "alvaro");
	await page.goto("/settings/users");
	await createAccess(page, { displayName: `Dueña ${id}`, role: "member", username: ownerUsername });

	await page.context().clearCookies();
	await signIn(page, ownerUsername);
	await expectHouseholdAdmin(page, false);
	await page.goto("/households");
	await page.getByLabel("Nombre de la casa").fill(`Cabaña ${id}`);
	await page.getByRole("button", { name: "Crear casa" }).click();
	await page.waitForURL("/");
	await expect(currentHouseholdLink(page, "Cabaña")).toBeVisible();

	// The only admin of the new household cannot demote themselves.
	const demotion = await page.evaluate(async (username) => {
		const { users } = (await (await fetch("/api/admin/users")).json()) as {
			users: Array<{ id: string; username: string }>;
		};
		const self = users.find((user) => user.username === username);
		if (!self) throw new Error("The household creator is not on the roster.");
		return (
			await fetch(`/api/admin/users/${self.id}/role`, {
				body: JSON.stringify({ role: "member" }),
				headers: { "content-type": "application/json" },
				method: "PUT",
			})
		).status;
	}, ownerUsername);
	expect(demotion).toBe(409);

	await page.goto("/settings/users");
	await page.getByRole("button", { name: "Crear enlace" }).click();
	const invitationLink = await page
		.locator("code")
		.filter({ hasText: "/invitations/" })
		.innerText();

	const guestContext = await browser.newContext();
	const guest = await guestContext.newPage();
	await guest.goto(invitationLink);
	await expect(guest.getByRole("heading", { name: `Únete a Cabaña ${id}` })).toBeVisible();
	await guest.getByLabel("Tu nombre").fill(`Invitada ${id}`);
	await guest.getByLabel("Usuario", { exact: true }).fill(guestUsername);
	await guest.getByLabel("Correo", { exact: true }).fill(`${guestUsername}@example.com`);
	await guest.getByLabel("Contraseña", { exact: true }).fill(password());
	await guest.getByLabel("Repetir contraseña").fill(password());
	await guest.getByRole("button", { name: "Crear cuenta y unirme" }).click();
	await guest.waitForURL("/");
	await expect(currentHouseholdLink(guest, "Cabaña")).toBeVisible();
	await guestContext.close();

	await page.goto("/households");
	await page
		.getByRole("listitem")
		.filter({ hasText: "Casa E2E" })
		.getByRole("button", { name: "Abrir" })
		.click();
	await page.waitForURL("/");
	await expect(currentHouseholdLink(page, "Casa E2E")).toBeVisible();
	await expectHouseholdAdmin(page, false);
});
