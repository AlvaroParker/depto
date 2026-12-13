import type { ExpenseShare } from "@/lib/types/expense";

export const MAX_PAYMENT_PROOF_SIZE_BYTES = 10 * 1024 * 1024;
export const PAYMENT_CHANGED = {
	code: "PAYMENT_CHANGED",
	message:
		"El pago o su comprobante cambió. Revisa el monto, a quién le debes y el archivo actual antes de volver a intentarlo.",
};
export const PAYMENT_REVIEW_HEADER = "x-payment-review";
export const SHARE_AMOUNT_LOCKED_MESSAGE =
	"Hay pagos aplicados a esta parte. En Transferencias, abre cada pago y elige Dejar de aplicar antes de cambiar el monto. Anula una transferencia solo si nunca se hizo.";

/** Public values from the displayed share. Only the server knows the underlying object key. */
export function paymentReview(
	{ paymentEffect, ...share }: ExpenseShare,
	unappliedMinor = paymentEffect?.unappliedMinor ?? 0,
) {
	return encodeURIComponent(
		JSON.stringify([
			share.id,
			share.shareAmountMinor,
			share.remainingMinor,
			share.paidToParticipantId,
			share.status,
			share.paidAt,
			share.paymentProof?.uploadedAt,
			...(paymentEffect
				? [paymentEffect.revision, paymentEffect.kind, paymentEffect.amountMinor]
				: []),
			...(paymentEffect?.kind === "record" ? [unappliedMinor] : []),
		]),
	);
}

/** Older clients can still pay an unchanged share. An edited or partial amount needs confirmation. */
export function matchesPaymentReview(
	share: ExpenseShare,
	review: string | null | undefined,
	expectedRemainingMinor?: number,
) {
	if (expectedRemainingMinor !== undefined && expectedRemainingMinor !== share.remainingMinor)
		return false;
	if (review != null && review === paymentReview(share)) return true;
	if (share.paymentEffect?.requiresReview) return false;
	if (review == null && share.paymentEffect?.requiresAmount && expectedRemainingMinor === undefined)
		return false;
	return review == null || review === paymentReview({ ...share, paymentEffect: undefined });
}
/** This request stopped before storing a payment or changing its proof. */
export const PAYMENT_PROOF_NOT_SAVED = {
	code: "PAYMENT_PROOF_NOT_SAVED",
	message: "Este intento no guardó el comprobante. Puedes volver a intentarlo.",
};
export const PAYMENT_PROOF_UNCONFIRMED = {
	code: "PAYMENT_PROOF_UNCONFIRMED",
	message:
		"No pudimos confirmar si se guardaron el pago y su comprobante. Actualiza la página y revisa ambos antes de volver a intentarlo.",
};

export const PAYMENT_PROOF_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const SHARED_PAYMENT_PROOF_HINT =
	"JPG, PNG o WebP · máximo 10 MB. Todo el hogar podrá ver este archivo, incluso en el historial de pagos.";

/** Carries what the share owed when it was reviewed, beside a raw image body. */
export const EXPECTED_REMAINING_HEADER = "x-expected-remaining-minor";
export const SHARE_CHANGED_CODE = "SHARE_CHANGED";
/** Editing an expense's amounts replaces its shares, so a page opened earlier may hold an old ID. */
export const SHARE_NOT_FOUND_CODE = "SHARE_NOT_FOUND";
export const SHARE_CHANGED_MESSAGE =
	"No registramos ningún pago. Cambió el saldo o el pago disponible. Revisa qué se registrará y confirma otra vez.";

export type PaymentProofContentType = (typeof PAYMENT_PROOF_CONTENT_TYPES)[number];

export const PAYMENT_PROOF_EXTENSION_BY_TYPE: Record<PaymentProofContentType, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};
