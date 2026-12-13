import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import { transferChangeResponse, transferNotFoundResponse } from "@/lib/api/transfer-responses";
import { releaseAllocation } from "@/lib/db/transfers";
import { ReleaseAllocationSchema } from "@/lib/types/transfer";

/** Stops applying a transfer to one expense. The transfer keeps the money, unapplied. */
export async function POST(
	request: Request,
	{ params }: { params: Promise<{ allocationId: string; id: string }> },
): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const { allocationId, id } = await params;
	if (!/^[1-9]\d{0,14}$/.test(allocationId)) return transferNotFoundResponse();
	const parsed = ReleaseAllocationSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return transferChangeResponse(
		await releaseAllocation(authorization.actor, {
			allocationId: Number(allocationId),
			remainingMinor: parsed.data.remainingMinor,
			transferId: id,
		}),
	);
}
