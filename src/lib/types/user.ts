import { z } from "zod";
import { HOUSEHOLD_ROLES, type HouseholdRole } from "@/lib/const/roles";
import type { ParticipantBankAccount } from "@/lib/types/bank-account";
import { HouseholdNameSchema } from "@/lib/types/household";

/** A login. Household access and roles come from its memberships, never from the account. */
export interface AppUser {
	id: string;
	username: string;
	passwordHash: string;
	displayName: string;
	email: string | null;
	disabledAt: string | null;
}

export interface SessionUser {
	id: string;
	username: string;
	displayName: string;
}

export interface ManagedUser {
	bankAccount: ParticipantBankAccount | null;
	/** False when the account also belongs to a household the viewer does not administer. */
	canEditAccount: boolean;
	createdAt: string;
	displayName: string;
	email: string | null;
	id: string;
	participantId: string;
	role: HouseholdRole;
	username: string;
}

const usernameSchema = z
	.string()
	.trim()
	.min(3, "El usuario debe tener al menos 3 caracteres.")
	.max(32, "El usuario no puede superar los 32 caracteres.")
	.regex(/^[a-zA-Z0-9._-]+$/, "Usa solamente letras, números, puntos, guiones y guiones bajos.");

const passwordSchema = z
	.string()
	.min(12, "La contraseña debe tener al menos 12 caracteres.")
	.max(128, "La contraseña no puede superar los 128 caracteres.");

const displayNameSchema = z
	.string()
	.trim()
	.min(1, "Ingresa un nombre.")
	.max(80, "El nombre no puede superar los 80 caracteres.");

export const emailSchema = z
	.string()
	.trim()
	.toLowerCase()
	.email("Ingresa un correo válido.")
	.max(254, "El correo no puede superar los 254 caracteres.");

const accountFields = {
	displayName: displayNameSchema,
	email: emailSchema,
	password: passwordSchema,
	username: usernameSchema,
};

/** The first login on an empty installation creates its first household and becomes its admin. */
export const BootstrapInputSchema = z
	.object({
		...accountFields,
		householdName: HouseholdNameSchema,
		passwordConfirmation: z.string(),
	})
	.refine((input) => input.password === input.passwordConfirmation, {
		message: "Las contraseñas no coinciden.",
		path: ["passwordConfirmation"],
	});

export type BootstrapInput = z.infer<typeof BootstrapInputSchema>;

const AccountInputSchema = z.object(accountFields);

export type AccountInput = z.infer<typeof AccountInputSchema>;

/** Admins create a new login that joins the current household. Invitees default to member. */
export const CreateManagedUserInputSchema = z.object({
	...accountFields,
	role: z.enum(HOUSEHOLD_ROLES).default("member"),
});

export type CreateManagedUserInput = z.infer<typeof CreateManagedUserInputSchema>;

export const UpdateManagedUserInputSchema = z.object({
	displayName: displayNameSchema,
	email: emailSchema,
	password: passwordSchema.optional(),
	username: usernameSchema,
});

export interface UpdateManagedUserInput extends z.infer<typeof UpdateManagedUserInputSchema> {
	password?: string;
}

export const InvitationRegistrationInputSchema = AccountInputSchema.extend({
	passwordConfirmation: z.string(),
	token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "La invitación no es válida."),
}).refine((input) => input.password === input.passwordConfirmation, {
	message: "Las contraseñas no coinciden.",
	path: ["passwordConfirmation"],
});

export const PasswordChangeInputSchema = z
	.object({
		currentPassword: z.string().min(1, "Ingresa tu contraseña actual.").max(128),
		newPassword: passwordSchema,
		newPasswordConfirmation: z.string(),
	})
	.refine((input) => input.newPassword === input.newPasswordConfirmation, {
		message: "Las contraseñas no coinciden.",
		path: ["newPasswordConfirmation"],
	});

export interface ManagedUserResponse {
	user: ManagedUser;
}

export interface BootstrapStatus {
	needsBootstrap: boolean;
}

export interface UserListResponse {
	users: ManagedUser[];
}

export type LoginAttemptScope = "username" | "ip";

export interface LoginAttempt {
	scope: LoginAttemptScope;
	keyHash: string;
	attemptCount: number;
	windowStartedAt: string;
	lockedUntil: string | null;
	updatedAt: string;
}
