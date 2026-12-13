import { NextResponse } from "next/server";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import {
	transferReviewErrorResponse,
	transferServiceErrorResponse,
} from "@/lib/api/transfer-responses";
import { reviewActorTransfer } from "@/lib/services/transfers";
import { TransferPreviewInputSchema } from "@/lib/types/transfer";

/** Shows what a transfer would pay. Writes nothing. */
export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const parsed = TransferPreviewInputSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await reviewActorTransfer(authorization.actor, parsed.data);
	if (result.err) return transferServiceErrorResponse(result.val);
	if (result.val.kind !== "review") return transferReviewErrorResponse(result.val);
	return NextResponse.json(result.val.review, { headers: { "Cache-Control": "no-store" } });
}
