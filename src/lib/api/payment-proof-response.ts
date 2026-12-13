import "server-only";

import { NextResponse } from "next/server";
import { getBindings } from "@/lib/db/bindings";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";
import { receiptContentDisposition } from "@/lib/util/receipts";

/** Streams a private proof whose access was already checked. Null means there is none to show. */
export async function paymentProofFileResponse(
	proof: PaymentProofStorageMetadata | null,
): Promise<Response> {
	const object = proof && (await getBindings().RECEIPTS.get(proof.objectKey));
	if (!object) {
		return NextResponse.json({ message: "No encontramos ese comprobante." }, { status: 404 });
	}
	return new Response(object.body, {
		headers: {
			"cache-control": "private, no-store",
			"content-disposition": receiptContentDisposition(proof.filename),
			"content-length": String(object.size),
			"content-type": proof.contentType,
			"x-content-type-options": "nosniff",
		},
	});
}
