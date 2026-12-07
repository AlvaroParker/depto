import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	bootstrapInstallation,
	createHousehold,
	createHouseholdMember,
	endHouseholdMembership,
	listHouseholdMembers,
	setHouseholdMemberRole,
	updateHouseholdMemberAccount,
} from "@/lib/db/households";
import { changeOwnPassword, findAppUserByUsername, hasAnyAccount } from "@/lib/db/users";
import { CreateManagedUserInputSchema } from "@/lib/types/user";
import { verifyPassword } from "@/lib/util/password";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const ADMIN_ID = "admin-user";

describe("bootstrap and household members", () => {
	let bindings: TestBindings;

	beforeEach(async () => {
		bindings = await createTestBindings();
	});

	afterEach(async () => {
		await bindings.dispose();
	});

	async function insertAdmin() {
		await insertTestUser(bindings.database, {
			displayName: "Administradora",
			id: ADMIN_ID,
			participantId: "participant_alvaro",
			role: "admin",
			username: "admin",
		});
	}

	async function createMember(input: {
		displayName: string;
		email: string;
		password: string;
		username: string;
	}) {
		const created = await createHouseholdMember(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			CreateManagedUserInputSchema.parse(input),
			bindings.database,
		);
		if (created.err) throw created.val;
		if (created.val.kind !== "created") throw new Error(`Could not create ${input.username}.`);
		return created.val.user;
	}

	it("bootstraps exactly one first account as admin of a new household", async () => {
		const before = await hasAnyAccount(bindings.database);
		expect(before.ok && before.val).toBe(false);

		const first = await bootstrapInstallation(
			{
				displayName: "Dueña de la casa",
				email: "duena@example.com",
				householdName: "Casa nueva",
				password: "clave-root-segura",
				passwordConfirmation: "clave-root-segura",
				username: "duena",
			},
			bindings.database,
		);
		if (first.err) throw first.val;
		if (first.val.kind !== "created") throw new Error("Bootstrap did not create an account.");
		const membership = await bindings.database
			.prepare("SELECT role, active FROM participants WHERE household_id = ? AND user_id = ?")
			.bind(first.val.householdId, first.val.userId)
			.first<{ active: number; role: string }>();
		expect(membership).toEqual({ active: 1, role: "admin" });

		const second = await bootstrapInstallation(
			{
				displayName: "Otra persona",
				email: "otra@example.com",
				householdName: "Otra casa",
				password: "otra-clave-segura",
				passwordConfirmation: "otra-clave-segura",
				username: "otra",
			},
			bindings.database,
		);
		expect(second.ok && second.val).toEqual({ kind: "already_completed" });
		const count = await bindings.database
			.prepare("SELECT COUNT(*) AS count FROM app_users")
			.first<{ count: number }>();
		expect(count?.count).toBe(1);
	});

	it("keeps an admin through account disabling and hands over the role before leaving", async () => {
		await insertAdmin();
		const second = await createMember({
			displayName: "Segunda",
			email: "segunda@example.com",
			password: "clave-segunda-segura",
			username: "segunda",
		});
		await expect(
			bindings.database
				.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
				.bind(new Date().toISOString(), ADMIN_ID)
				.run(),
		).rejects.toThrow(/last_active_admin/);
		// A member cannot promote themselves; the admin check runs inside the write.
		const selfPromotion = await setHouseholdMemberRole(
			TEST_HOUSEHOLD_ID,
			second.id,
			second.id,
			"admin",
			bindings.database,
		);
		expect(selfPromotion.ok && selfPromotion.val.kind).toBe("not_found");

		const promoted = await setHouseholdMemberRole(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			second.id,
			"admin",
			bindings.database,
		);
		expect(promoted.ok && promoted.val.kind).toBe("updated");
		const removedWithAnotherAdmin = await endHouseholdMembership(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			bindings.database,
		);
		expect(removedWithAnotherAdmin.ok && removedWithAnotherAdmin.val.kind).toBe("updated");
	});

	it("lets an admin create members and remove them while keeping their history", async () => {
		await insertAdmin();
		const member = await createMember({
			displayName: "Invitada",
			email: "Invitada@Example.com",
			password: "clave-user-segura",
			username: "invitada",
		});
		expect(member).toMatchObject({ email: "invitada@example.com", role: "member" });
		const participant = await bindings.database
			.prepare("SELECT name, active, household_id FROM participants WHERE id = ?")
			.bind(member.participantId)
			.first<{ active: number; household_id: string; name: string }>();
		expect(participant).toEqual({ active: 1, household_id: TEST_HOUSEHOLD_ID, name: "Invitada" });

		const usernameTaken = await createHouseholdMember(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			CreateManagedUserInputSchema.parse({
				displayName: "Repetida",
				email: "repetida@example.com",
				password: "clave-user-segura",
				username: "INVITADA",
			}),
			bindings.database,
		);
		expect(usernameTaken.ok && usernameTaken.val.kind).toBe("username_taken");
		const emailTaken = await createHouseholdMember(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			CreateManagedUserInputSchema.parse({
				displayName: "Repetida",
				email: "INVITADA@example.com",
				password: "clave-user-segura",
				username: "repetida",
			}),
			bindings.database,
		);
		expect(emailTaken.ok && emailTaken.val.kind).toBe("email_taken");

		const listed = await listHouseholdMembers(TEST_HOUSEHOLD_ID, ADMIN_ID, bindings.database);
		expect(listed.ok && listed.val.map(({ role, username }) => ({ role, username }))).toEqual([
			{ role: "admin", username: "admin" },
			{ role: "member", username: "invitada" },
		]);

		const removed = await endHouseholdMembership(TEST_HOUSEHOLD_ID, member.id, bindings.database);
		expect(removed.ok && removed.val.kind).toBe("updated");
		const formerParticipant = await bindings.database
			.prepare("SELECT active, left_at, user_id FROM participants WHERE id = ?")
			.bind(member.participantId)
			.first<{ active: number; left_at: string | null; user_id: string }>();
		expect(formerParticipant).toMatchObject({ active: 0, user_id: member.id });
		expect(formerParticipant?.left_at).not.toBeNull();
		const after = await listHouseholdMembers(TEST_HOUSEHOLD_ID, ADMIN_ID, bindings.database);
		expect(after.ok && after.val.map(({ username }) => username)).toEqual(["admin"]);
	});

	it("lets admins edit names and emails but leaves logins to their owners", async () => {
		await insertAdmin();
		const originalPassword = "clave-user-original";
		const user = await createMember({
			displayName: "Invitada original",
			email: "original@example.com",
			password: originalPassword,
			username: "invitada",
		});
		await createMember({
			displayName: "Usuario ocupado",
			email: "ocupado@example.com",
			password: "clave-user-ocupada",
			username: "ocupado",
		});

		const renamed = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{ displayName: "  Invitada renovada  ", email: "RENOVADA@EXAMPLE.COM", username: "invitada" },
			bindings.database,
		);
		expect(renamed.ok && renamed.val).toMatchObject({
			kind: "updated",
			user: { displayName: "Invitada renovada", email: "renovada@example.com" },
		});
		const participant = await bindings.database
			.prepare("SELECT name FROM participants WHERE id = ?")
			.bind(user.participantId)
			.first<{ name: string }>();
		expect(participant?.name).toBe("Invitada renovada");

		// Changing another person's password or username would let an admin sign in as them.
		const edit = { displayName: "Invitada renovada", email: "renovada@example.com" };
		for (const takeover of [
			{ ...edit, password: "clave-del-admin-123", username: "invitada" },
			{ ...edit, username: "otra-cuenta" },
		]) {
			const result = await updateHouseholdMemberAccount(
				TEST_HOUSEHOLD_ID,
				ADMIN_ID,
				user.id,
				takeover,
				bindings.database,
			);
			expect(result.ok && result.val.kind).toBe("owner_only");
		}
		const stored = await findAppUserByUsername("invitada", bindings.database);
		expect(stored.ok && (await verifyPassword(originalPassword, stored.val!.passwordHash))).toBe(
			true,
		);
		const emailConflict = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{ ...edit, email: "OCUPADO@EXAMPLE.COM", username: "invitada" },
			bindings.database,
		);
		expect(emailConflict.ok && emailConflict.val.kind).toBe("email_taken");

		// The owner changes their own password only by proving the current one.
		const wrong = await changeOwnPassword(
			user.id,
			{ currentPassword: "incorrecta", newPassword: "clave-nueva-propia" },
			bindings.database,
		);
		expect(wrong.ok && wrong.val).toBe("wrong_password");
		const changed = await changeOwnPassword(
			user.id,
			{ currentPassword: originalPassword, newPassword: "clave-nueva-propia" },
			bindings.database,
		);
		expect(changed.ok && changed.val).toBe("changed");
	});

	it("protects shared, removed, and missing accounts from profile edits", async () => {
		await insertAdmin();
		const shared = await createMember({
			displayName: "Compartida",
			email: "compartida@example.com",
			password: "clave-compartida-segura",
			username: "compartida",
		});
		const removed = await createMember({
			displayName: "Retirada",
			email: "retirada@example.com",
			password: "clave-retirada-segura",
			username: "retirada",
		});
		// The shared account also administers a household the viewer does not belong to.
		const elsewhere = await createHousehold(
			{ displayName: "Compartida", name: "Otra casa", userId: shared.id },
			bindings.database,
		);
		if (elsewhere.err) throw elsewhere.val;
		await endHouseholdMembership(TEST_HOUSEHOLD_ID, removed.id, bindings.database);

		const edit = { displayName: "No permitido", email: "no-permitido@example.com" };
		const sharedResult = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			shared.id,
			{ ...edit, username: "compartida" },
			bindings.database,
		);
		expect(sharedResult.ok && sharedResult.val.kind).toBe("account_shared");
		for (const id of [removed.id, "missing-user"]) {
			const result = await updateHouseholdMemberAccount(
				TEST_HOUSEHOLD_ID,
				ADMIN_ID,
				id,
				{ ...edit, username: "retirada" },
				bindings.database,
			);
			expect(result.ok && result.val.kind).toBe("not_found");
		}
		const unchanged = await bindings.database
			.prepare("SELECT display_name FROM app_users WHERE id IN (?, ?) ORDER BY display_name")
			.bind(shared.id, removed.id)
			.all<{ display_name: string }>();
		expect(unchanged.results.map(({ display_name }) => display_name)).toEqual([
			"Compartida",
			"Retirada",
		]);

		// Belonging to a household you do not administer never stops you editing your own account.
		await insertTestHousehold(bindings.database, "elsewhere", "Otra", "elsewhere-");
		await prepareTestMembership(bindings.database, {
			householdId: "elsewhere",
			participantId: "elsewhere_admin",
			userId: ADMIN_ID,
		}).run();
		const ownEdit = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			ADMIN_ID,
			{ displayName: "Admin renovada", email: "admin@example.com", username: "admin-nueva" },
			bindings.database,
		);
		expect(ownEdit.ok && ownEdit.val.kind).toBe("updated");
	});
});
