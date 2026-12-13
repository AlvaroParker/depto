import {
	MAX_PAYMENT_PROOF_SIZE_BYTES,
	PAYMENT_PROOF_CONTENT_TYPES,
	type PaymentProofContentType,
} from "@/lib/const/payment-proofs";

/** Tells what is wrong with a chosen proof before uploading it. The server checks it again. */
export function paymentProofFileError(file: File): string | null {
	if (!PAYMENT_PROOF_CONTENT_TYPES.includes(file.type as PaymentProofContentType)) {
		return "Usa un archivo JPG, PNG o WebP.";
	}
	if (file.size > MAX_PAYMENT_PROOF_SIZE_BYTES) return "El comprobante no puede superar 10 MB.";
	if (file.size < 1) return "El comprobante está vacío.";
	return null;
}
