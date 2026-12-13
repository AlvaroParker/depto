import type { ExpenseShare } from "@/lib/types/expense";

export const MAX_PAYMENT_PROOF_SIZE_BYTES = 10 * 1024 * 1024;
export const SHARED_PAYMENT_PROOF_HINT =
	"JPG, PNG o WebP · máximo 10 MB. Todo el hogar podrá ver el archivo. Puede quedar en el historial de pagos.";
export const PAYMENT_CHANGED = {
	code: "PAYMENT_CHANGED",
	message:
		"El pago o su comprobante cambió. Revisa el monto, a quién le debes y el archivo actual antes de volver a intentarlo.",
};
export const PAYMENT_REVIEW_UNAVAILABLE = {
	code: PAYMENT_CHANGED.code,
	message:
		"Esta versión no puede verificar el pago. Este intento no guardó cambios. Espera a que termine la actualización y revisa el pago antes de volver a intentarlo.",
};
export const PAYMENT_REVIEW_HEADER = "x-payment-review";

/** Public values from the displayed share. Only the server knows the underlying object key. */
export function paymentReview(share: ExpenseShare) {
	return encodeURIComponent(
		JSON.stringify([
			share.id,
			share.shareAmountMinor,
			share.remainingMinor,
			share.paidToParticipantId,
			share.status,
			share.paidAt,
			share.paymentProof?.uploadedAt,
		]),
	);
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

export type PaymentProofContentType = (typeof PAYMENT_PROOF_CONTENT_TYPES)[number];

export const PAYMENT_PROOF_EXTENSION_BY_TYPE: Record<PaymentProofContentType, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
};
