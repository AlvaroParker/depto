import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { transferChangeResponse, transferNotFoundResponse } from "@/lib/api/transfer-responses";
import { releaseAllocation } from "@/lib/db/transfers";

/** Stops applying a transfer to one expense. The transfer keeps the money, unapplied. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ allocationId: string; id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const { allocationId, id } = await params;
	if (!/^[1-9]\d{0,14}$/.test(allocationId)) return transferNotFoundResponse();
	return transferChangeResponse(
		await releaseAllocation(authorization.actor, {
			allocationId: Number(allocationId),
			transferId: id,
		}),
	);
}
