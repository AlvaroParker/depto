import { z } from "zod";
import { HOUSEHOLD_ROLES, type HouseholdRole } from "@/lib/const/roles";

export interface HouseholdSummary {
	id: string;
	name: string;
}

/** An account's active membership: its financial participant and role in one household. */
export interface HouseholdMembership {
	householdId: string;
	householdName: string;
	participantId: string;
	role: HouseholdRole;
}

export const HouseholdNameSchema = z
	.string()
	.trim()
	.min(1, "Ingresa un nombre para la casa.")
	.max(80, "El nombre no puede superar los 80 caracteres.");

export const HouseholdInputSchema = z.object({ name: HouseholdNameSchema });

export const HouseholdSelectionSchema = z.object({ householdId: z.string().trim().min(1) });

export const HouseholdRoleInputSchema = z.object({ role: z.enum(HOUSEHOLD_ROLES) });

export const InvitationInputSchema = z.object({
	role: z.enum(HOUSEHOLD_ROLES).default("member"),
});

export const InvitationTokenSchema = z
	.string()
	.regex(/^[A-Za-z0-9_-]{43}$/, "La invitación no es válida.");

/** The account the invitation page showed; another tab may have signed in as someone else. */
export const InvitationAcceptSchema = z.object({
	accountId: z.string().min(1),
	token: InvitationTokenSchema,
});

export interface HouseholdInvitationSummary {
	createdAt: string;
	expiresAt: string;
	id: string;
	role: HouseholdRole;
}

export interface CreatedHouseholdInvitation extends HouseholdInvitationSummary {
	token: string;
}

type InvitationStatus = "pending" | "accepted" | "revoked";

export interface InvitationPreview {
	householdId: string;
	householdName: string;
	role: HouseholdRole;
	status: InvitationStatus;
}
