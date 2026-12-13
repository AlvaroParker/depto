import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import { transferChangeResponse } from "@/lib/api/transfer-responses";
import { applyTransfer } from "@/lib/db/transfers";
import { ApplyTransferSchema } from "@/lib/types/transfer";

/** Applies a transfer's unapplied money exactly as reviewed. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const parsed = ApplyTransferSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return transferChangeResponse(
		await applyTransfer(authorization.actor, { ...parsed.data, transferId: (await params).id }),
	);
}
