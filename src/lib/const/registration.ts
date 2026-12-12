/**
 * Who may create an account together with a new household, once the installation has been set up.
 * Joining an existing household with its invitation, and creating another household from an
 * existing account, work in every mode.
 *
 * - `private`: nobody.
 * - `invite_only`: whoever holds a creation link issued by the operator.
 * - `public`: anyone, with or without a link.
 */
const REGISTRATION_MODES = ["private", "invite_only", "public"] as const;

export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

/** A missing or misspelled mode must never open registration, so it reads as `private`. */
export function parseRegistrationMode(value: unknown): RegistrationMode {
	return REGISTRATION_MODES.find((mode) => mode === value) ?? "private";
}

type RegistrationAccess = "allowed" | "closed" | "invitation_required";

export function registrationAccess(mode: RegistrationMode, hasToken: boolean): RegistrationAccess {
	if (mode === "private") return "closed";
	return mode === "public" || hasToken ? "allowed" : "invitation_required";
}
