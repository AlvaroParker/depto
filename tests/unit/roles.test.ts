import { describe, expect, it } from "vitest";
import { CreateManagedUserInputSchema, UpdateManagedUserInputSchema } from "@/lib/types/user";

const newAccount = {
	displayName: "Persona",
	email: "PERSONA@EXAMPLE.COM",
	password: "una-clave-muy-segura",
	username: "persona",
};

describe("household roles", () => {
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
