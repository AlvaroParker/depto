/** Roles an account holds within one household. There are no deployment-wide roles. */
export const HOUSEHOLD_ROLES = ["admin", "member"] as const;

export type HouseholdRole = (typeof HOUSEHOLD_ROLES)[number];

export const HOUSEHOLD_ROLE_LABELS: Record<HouseholdRole, string> = {
	admin: "Administrador",
	member: "Miembro",
};

/** Admins manage the roster, invitations, roles, categories, and household settings. */
export function canManageHousehold(role: HouseholdRole): boolean {
	return role === "admin";
}

export function isHouseholdRole(value: unknown): value is HouseholdRole {
	return typeof value === "string" && HOUSEHOLD_ROLES.some((role) => role === value);
}
