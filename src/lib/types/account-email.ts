export type EmailVerificationOutcome =
	"sent" | "limited" | "ineligible" | "mail_failed" | "mail_unavailable" | "storage_error";

export interface EmailChangeResponse {
	email: string;
	verification: EmailVerificationOutcome | "unchanged";
}
