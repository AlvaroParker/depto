export const REDIRECT_REVIEW_REQUIRED = {
	code: "REDIRECT_REVIEW_REQUIRED",
	message:
		"Revisa el pago pendiente en Simplificar deudas y confirma si ya lo enviaste antes de registrar otro pago.",
} as const;

/** Only the trigger's explicit refusal means the payment and its proof cannot still commit. */
export function isRedirectReviewRequired(cause: unknown) {
	return /(?:^|: )redirect_review_required(?:: SQLITE_CONSTRAINT(?:_TRIGGER| \(extended: SQLITE_CONSTRAINT_TRIGGER\))?)?$/.test(
		String(cause),
	);
}
