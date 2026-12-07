import { format, validate } from "rut.js";
import { z } from "zod";

export const receiptIdentityFields = {
	merchantName: z.string().trim().min(1).max(150).nullable().optional(),
	merchantRut: z
		.string()
		.trim()
		.min(1)
		.max(16)
		.refine(validate, "RUT del comercio inválido.")
		.nullable()
		.optional(),
	receiptType: z.string().trim().min(1).max(50).nullable().optional(),
	folio: z.string().trim().min(1).max(64).nullable().optional(),
};
export type ReceiptIdentity = z.infer<z.ZodObject<typeof receiptIdentityFields>>;
export function normalizeReceiptIdentity(input: ReceiptIdentity) {
	return {
		merchantName: input.merchantName ?? null,
		merchantRut: input.merchantRut ? format(input.merchantRut) : null,
		receiptType: input.receiptType?.toLowerCase() ?? null,
		folio: input.folio?.toUpperCase().replace(/^0+(?=\d+$)/, "") ?? null,
	};
}
