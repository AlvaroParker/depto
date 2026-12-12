import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	bootstrapInstallation,
	endHouseholdMembership,
	setHouseholdMemberRole,
} from "@/lib/db/households";
import { findActiveParticipants } from "@/lib/db/participants";
import { changeOwnEmail, changeOwnPassword, hasAnyAccount, updateOwnProfile } from "@/lib/db/users";
import { hashPassword } from "@/lib/util/password";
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

	async function insertMember(id: string, displayName: string) {
		await insertTestUser(bindings.database, {
			displayName,
			email: `${id}@example.com`,
			id,
			participantId: `participant_${id}`,
			username: id,
		});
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

	it("keeps an admin through account disabling and ends disabled memberships", async () => {
		await insertAdmin();
		await insertMember("segunda", "Segunda");
		await expect(
			bindings.database
				.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
				.bind(new Date().toISOString(), ADMIN_ID)
				.run(),
		).rejects.toThrow(/last_active_admin/);
		// A member cannot promote themselves; the admin check runs inside the write.
		const selfPromotion = await setHouseholdMemberRole(
			TEST_HOUSEHOLD_ID,
			"segunda",
			"segunda",
			"admin",
			bindings.database,
		);
		expect(selfPromotion.ok && selfPromotion.val.kind).toBe("not_found");

		// Disabling any other account ends its memberships, so it cannot join new splits.
		await bindings.database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), "segunda")
			.run();
		const roster = await findActiveParticipants(TEST_HOUSEHOLD_ID, bindings.database);
		expect(roster.unwrap().map(({ id }) => id)).not.toContain("participant_segunda");

		// Alone in the household, the admin can be disabled; like leaving, that closes the household.
		await bindings.database
			.prepare("UPDATE app_users SET disabled_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), ADMIN_ID)
			.run();
		const household = await bindings.database
			.prepare("SELECT archived_at IS NOT NULL AS closed FROM households WHERE id = ?")
			.bind(TEST_HOUSEHOLD_ID)
			.first();
		expect(household).toEqual({ closed: 1 });
	});

	it("lets only the owner change their profile and password", async () => {
		await insertAdmin();
		await insertMember("invitada", "Invitada");
		await insertMember("ocupado", "Ocupado");
		// The profile is shared by every household, including one the account later left.
		await insertTestHousehold(bindings.database, "elsewhere", "Otra", "elsewhere-");
		await prepareTestMembership(bindings.database, {
			householdId: "elsewhere",
			name: "Invitada",
			participantId: "elsewhere_invitada",
			userId: "invitada",
		}).run();
		await endHouseholdMembership("elsewhere", "invitada", bindings.database);

		const renamed = await updateOwnProfile(
			"invitada",
			{ displayName: "  Invitada renovada  ", username: "renovada" },
			bindings.database,
		);
		expect(renamed.unwrap()).toBe("updated");
		const names = await bindings.database
			.prepare("SELECT id, name FROM participants WHERE user_id = 'invitada' ORDER BY id")
			.all<{ id: string; name: string }>();
		// Current households show the new name; the one she left keeps the name it knew.
		expect(names.results).toEqual([
			{ id: "elsewhere_invitada", name: "Invitada" },
			{ id: "participant_invitada", name: "Invitada renovada" },
		]);
		const taken = await updateOwnProfile(
			"invitada",
			{ displayName: "Invitada", username: "OCUPADO" },
			bindings.database,
		);
		expect(taken.unwrap()).toBe("username_taken");
		// The email recovers the account, so the profile form alone can no longer replace it.
		const unconfirmed = await updateOwnProfile(
			"invitada",
			{ displayName: "Invitada", email: "ajeno@example.com", username: "renovada" },
			bindings.database,
		);
		expect(unconfirmed.unwrap()).toBe("email_locked");

		// The owner changes their own password only by proving the current one.
		await bindings.database
			.prepare("UPDATE app_users SET password_hash = ? WHERE id = 'invitada'")
			.bind(await hashPassword("clave-user-original"))
			.run();
		const wrong = await changeOwnPassword(
			"invitada",
			{ currentPassword: "incorrecta", newPassword: "clave-nueva-propia" },
			bindings.database,
		);
		expect(wrong.unwrap()).toBe("wrong_password");
		const changed = await changeOwnPassword(
			"invitada",
			{ currentPassword: "clave-user-original", newPassword: "clave-nueva-propia" },
			bindings.database,
		);
		expect(changed.unwrap()).toBe("changed");
		for (const [outcome, currentPassword, email] of [
			["wrong_password", "clave-user-original", "nueva@example.com"],
			["email_taken", "clave-nueva-propia", "OCUPADO@example.com"],
			["changed", "clave-nueva-propia", "NUEVA@example.com"],
		] as const) {
			const result = await changeOwnEmail(
				"invitada",
				{ currentPassword, email },
				bindings.database,
			);
			expect(result.unwrap()).toBe(outcome);
		}
	});
});
