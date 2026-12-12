import { z } from "zod";
import type { HouseholdRole } from "@/lib/const/roles";
import type { ParticipantBankAccount } from "@/lib/types/bank-account";
import { HouseholdNameSchema, InvitationTokenSchema } from "@/lib/types/household";

/** A login. Household access and roles come from its memberships, never from the account. */
export interface AppUser {
	id: string;
	username: string;
	passwordHash: string;
	displayName: string;
	email: string | null;
	/** Whether the current address was confirmed through an emailed link. */
	emailVerified: boolean;
	disabledAt: string | null;
	sessionVersion: number;
}

export interface SessionUser {
	id: string;
	username: string;
	displayName: string;
}

export interface ManagedUser {
	bankAccount: ParticipantBankAccount | null;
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
	.regex(
		/^[a-zA-Z0-9._-]+$/,
		"Usa letras sin tildes ni ñ, números, puntos, guiones o guiones bajos.",
	);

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

/** An account created together with a household, which it administers. */
export const NewHouseholdInputSchema = z
	.object({
		...accountFields,
		householdName: HouseholdNameSchema,
		passwordConfirmation: z.string(),
	})
	.refine((input) => input.password === input.passwordConfirmation, {
		message: "Las contraseñas no coinciden.",
		path: ["passwordConfirmation"],
	});

export type NewHouseholdInput = z.infer<typeof NewHouseholdInputSchema>;

/** The same form, filled in by someone without an account, with their creation link if any. */
export const HouseholdRegistrationInputSchema = NewHouseholdInputSchema.and(
	z.object({ token: InvitationTokenSchema.optional() }),
);

export type HouseholdRegistrationInput = z.infer<typeof HouseholdRegistrationInputSchema>;

const AccountInputSchema = z.object(accountFields);

export type AccountInput = z.infer<typeof AccountInputSchema>;

/** Only the account owner edits its profile; it is shared by every household it belongs to. */
export const ProfileInputSchema = z.object({
	displayName: displayNameSchema,
	email: emailSchema.optional(),
	username: usernameSchema,
});

export type ProfileInput = z.infer<typeof ProfileInputSchema>;

export const InvitationRegistrationInputSchema = AccountInputSchema.extend({
	passwordConfirmation: z.string(),
	token: InvitationTokenSchema,
}).refine((input) => input.password === input.passwordConfirmation, {
	message: "Las contraseñas no coinciden.",
	path: ["passwordConfirmation"],
});

const accountLinkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const EmailChangeInputSchema = z.object({
	currentPassword: z.string().min(1, "Ingresa tu contraseña actual.").max(128),
	email: emailSchema,
	previousEmail: emailSchema.nullable().optional(),
});

export type EmailChangeInput = z.infer<typeof EmailChangeInputSchema>;

export const PasswordRecoveryInputSchema = z.object({
	identifier: z.string().trim().min(1, "Ingresa tu usuario o tu correo.").max(254),
});

export const AccountLinkInputSchema = z.object({ token: accountLinkTokenSchema });

export const PasswordResetInputSchema = z
	.object({
		newPassword: passwordSchema,
		newPasswordConfirmation: z.string(),
		token: accountLinkTokenSchema,
	})
	.refine((input) => input.newPassword === input.newPasswordConfirmation, {
		message: "Las contraseñas no coinciden.",
		path: ["newPasswordConfirmation"],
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
