import type { PaymentProofContentType } from "@/lib/const/payment-proofs";

export interface PaymentProof {
	contentType: PaymentProofContentType;
	filename: string;
	sizeBytes: number;
	uploadedAt: string;
	uploadedByUserId: string;
}

/** A proof that no share shows anymore: it was replaced, or its payment was reopened or reset. */
export interface PreviousPaymentProof extends PaymentProof {
	id: number;
	/** The transfer it supports. Null when that is unknown. */
	reimbursementId: string | null;
	/** The share it was attached to. An edited expense may no longer have it. */
	shareId: string;
	uploadedByName: string | null;
}

export interface PaymentProofStorageMetadata {
	contentType: PaymentProofContentType;
	filename: string;
	objectKey: string;
	sizeBytes: number;
}

export interface StoredPaymentProof extends PaymentProof {
	objectKey: string;
}
