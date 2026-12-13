import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { unsupportedPaymentCurrencyResponse } from "@/lib/api/server";
import {
	invalidTransferRequestResponse,
	readTransferForm,
	transferNotFoundResponse,
	transferServiceErrorResponse,
} from "@/lib/api/transfer-responses";
import { TRANSFER_CHANGED_CODE } from "@/lib/const/transfers";
import { attachActorTransferProof } from "@/lib/services/transfers";

/** Adds a proof to a recorded transfer. Repeating the same file adds nothing. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readTransferForm(request);
	if (!body.ok) return body.response;
	if (!body.proof) return invalidTransferRequestResponse();
	const result = await attachActorTransferProof(authorization.actor, (await params).id, body.proof);
	if (result.err) return transferServiceErrorResponse(result.val);
	if (result.val.kind === "not_found") return transferNotFoundResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "voided") {
		return NextResponse.json(
			{
				code: TRANSFER_CHANGED_CODE,
				message: "La transferencia está anulada y no acepta comprobantes.",
			},
			{ status: 409 },
		);
	}
	return new Response(null, { status: 204 });
}
