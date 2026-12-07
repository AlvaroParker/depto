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
import { findAppUserByUsername, hasAnyAccount } from "@/lib/db/users";
import { CreateManagedUserInputSchema } from "@/lib/types/user";
import { verifyPassword } from "@/lib/util/password";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestUser } from "../fixtures/households";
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

	it("never removes or demotes the last active admin at the service and database layers", async () => {
		await insertAdmin();
		// With another member still active, the household stays open and needs an admin.
		const second = await createMember({
			displayName: "Segunda",
			email: "segunda@example.com",
			password: "clave-segunda-segura",
			username: "segunda",
		});

		const removed = await endHouseholdMembership(TEST_HOUSEHOLD_ID, ADMIN_ID, bindings.database);
		expect(removed.ok && removed.val.kind).toBe("last_admin");
		const demoted = await setHouseholdMemberRole(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			"member",
			bindings.database,
		);
		expect(demoted.ok && demoted.val.kind).toBe("last_admin");
		await expect(
			bindings.database
				.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
				.bind(new Date().toISOString(), ADMIN_ID)
				.run(),
		).rejects.toThrow(/last_active_admin/);
		const membership = await bindings.database
			.prepare("SELECT role, active FROM participants WHERE user_id = ?")
			.bind(ADMIN_ID)
			.first<{ active: number; role: string }>();
		expect(membership).toEqual({ active: 1, role: "admin" });

		const promoted = await setHouseholdMemberRole(
			TEST_HOUSEHOLD_ID,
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

	it("updates member accounts, preserving or replacing their password as requested", async () => {
		await insertAdmin();
		const originalPassword = "clave-user-original";
		const replacementPassword = "clave-user-renovada";
		const user = await createMember({
			displayName: "Invitada original",
			email: "original@example.com",
			password: originalPassword,
			username: "invitada-original",
		});
		const occupied = await createMember({
			displayName: "Usuario ocupado",
			email: "ocupado@example.com",
			password: "clave-user-ocupada",
			username: "ocupado",
		});

		const renamed = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{
				displayName: "  Invitada renovada  ",
				email: "RENOVADA@EXAMPLE.COM",
				username: "INVITADA.NUEVA",
			},
			bindings.database,
		);
		expect(renamed.ok && renamed.val).toMatchObject({
			kind: "updated",
			user: {
				displayName: "Invitada renovada",
				email: "renovada@example.com",
				username: "invitada.nueva",
			},
		});
		const renamedParticipant = await bindings.database
			.prepare("SELECT name FROM participants WHERE id = ?")
			.bind(user.participantId)
			.first<{ name: string }>();
		expect(renamedParticipant?.name).toBe("Invitada renovada");
		const afterRename = await findAppUserByUsername("invitada.nueva", bindings.database);
		expect(
			afterRename.ok &&
				afterRename.val &&
				(await verifyPassword(originalPassword, afterRename.val.passwordHash)),
		).toBe(true);

		const passwordChanged = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{
				displayName: "Invitada renovada",
				email: "renovada@example.com",
				password: replacementPassword,
				username: "invitada.nueva",
			},
			bindings.database,
		);
		expect(passwordChanged.ok && passwordChanged.val.kind).toBe("updated");
		const afterPasswordChange = await findAppUserByUsername("invitada.nueva", bindings.database);
		if (afterPasswordChange.err || !afterPasswordChange.val) {
			throw new Error("Updated user was not found.");
		}
		expect(await verifyPassword(originalPassword, afterPasswordChange.val.passwordHash)).toBe(
			false,
		);
		expect(await verifyPassword(replacementPassword, afterPasswordChange.val.passwordHash)).toBe(
			true,
		);

		const conflict = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{
				displayName: "Invitada renovada",
				email: "renovada@example.com",
				username: occupied.username,
			},
			bindings.database,
		);
		expect(conflict.ok && conflict.val.kind).toBe("username_taken");
		const emailConflict = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			user.id,
			{
				displayName: "Invitada renovada",
				email: "OCUPADO@EXAMPLE.COM",
				username: "invitada.nueva",
			},
			bindings.database,
		);
		expect(emailConflict.ok && emailConflict.val.kind).toBe("email_taken");
		const afterConflicts = await bindings.database
			.prepare("SELECT email FROM app_users WHERE id = ?")
			.bind(user.id)
			.first<{ email: string }>();
		expect(afterConflicts?.email).toBe("renovada@example.com");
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

		const edit = {
			displayName: "No permitido",
			email: "no-permitido@example.com",
			username: "no-permitido",
		};
		const sharedResult = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			shared.id,
			edit,
			bindings.database,
		);
		expect(sharedResult.ok && sharedResult.val.kind).toBe("account_shared");
		const removedResult = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			removed.id,
			edit,
			bindings.database,
		);
		expect(removedResult.ok && removedResult.val.kind).toBe("not_found");
		const missing = await updateHouseholdMemberAccount(
			TEST_HOUSEHOLD_ID,
			ADMIN_ID,
			"missing-user",
			edit,
			bindings.database,
		);
		expect(missing.ok && missing.val.kind).toBe("not_found");

		const unchanged = await bindings.database
			.prepare("SELECT username FROM app_users WHERE id IN (?, ?) ORDER BY username")
			.bind(shared.id, removed.id)
			.all<{ username: string }>();
		expect(unchanged.results.map(({ username }) => username)).toEqual(["compartida", "retirada"]);
	});
});
