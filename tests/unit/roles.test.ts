import { describe, expect, it } from "vitest";
import { canManageHousehold, isHouseholdRole } from "@/lib/const/roles";
import { CreateManagedUserInputSchema, UpdateManagedUserInputSchema } from "@/lib/types/user";

const newAccount = {
	displayName: "Persona",
	email: "PERSONA@EXAMPLE.COM",
	password: "una-clave-muy-segura",
	username: "persona",
};

describe("household roles", () => {
	it("lets household admins manage the household but not members", () => {
		expect(canManageHousehold("admin")).toBe(true);
		expect(canManageHousehold("member")).toBe(false);
	});

	it("recognizes exactly the two household roles", () => {
		expect(["admin", "member"].every(isHouseholdRole)).toBe(true);
		expect(["root", "user", "owner"].some(isHouseholdRole)).toBe(false);
		expect(isHouseholdRole(["admin"])).toBe(false);
	});

	it("creates new members by default and rejects retired deployment roles", () => {
		expect(CreateManagedUserInputSchema.parse(newAccount)).toMatchObject({
			email: "persona@example.com",
			role: "member",
		});
		expect(CreateManagedUserInputSchema.parse({ ...newAccount, role: "admin" }).role).toBe("admin");
		for (const role of ["root", "user"]) {
			expect(CreateManagedUserInputSchema.safeParse({ ...newAccount, role }).success).toBe(false);
		}
		expect(
			CreateManagedUserInputSchema.safeParse({ ...newAccount, email: undefined }).success,
		).toBe(false);
	});

	it("allows password-preserving edits but validates a supplied replacement password", () => {
		const edit = {
			displayName: "Nombre actualizado",
			email: "persona@example.com",
			username: "usuario-actualizado",
		};
		expect(UpdateManagedUserInputSchema.safeParse(edit).success).toBe(true);
		expect(UpdateManagedUserInputSchema.safeParse({ ...edit, password: "muy-corta" }).success).toBe(
			false,
		);
	});
});
