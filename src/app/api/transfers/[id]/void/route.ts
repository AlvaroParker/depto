import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import { transferChangeResponse } from "@/lib/api/transfer-responses";
import { voidTransfer } from "@/lib/db/transfers";
import { VoidTransferSchema } from "@/lib/types/transfer";

/** Declares that a transfer never happened. It cannot be undone. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const parsed = VoidTransferSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return transferChangeResponse(
		await voidTransfer(authorization.actor, { ...parsed.data, transferId: (await params).id }),
	);
}
