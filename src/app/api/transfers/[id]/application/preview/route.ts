import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import {
	databaseErrorResponse,
	unsupportedPaymentCurrencyResponse,
	validationErrorResponse,
} from "@/lib/api/server";
import { transferNotFoundResponse } from "@/lib/api/transfer-responses";
import { previewTransferApplication } from "@/lib/db/transfers";
import { TransferApplicationInputSchema } from "@/lib/types/transfer";

/** Shows what a transfer's unapplied money would pay. Writes nothing. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const parsed = TransferApplicationInputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await previewTransferApplication(authorization.actor, {
		expenseIds: parsed.data.expenseIds,
		transferId: (await params).id,
	});
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (result.val.kind === "not_found") return transferNotFoundResponse();
	return NextResponse.json(result.val, { headers: { "Cache-Control": "no-store" } });
}
