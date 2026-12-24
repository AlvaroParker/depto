import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { chargeChangeResponse, readJsonBody } from "@/lib/api/departure-responses";
import { proposeCharge } from "@/lib/db/departure-charges";
import { ChargeInputSchema } from "@/lib/types/departure";

interface DepartureRouteContext {
	params: Promise<{ id: string }>;
}

export async function POST(request: Request, { params }: DepartureRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, ChargeInputSchema);
	if (!body.ok) return body.response;
	return chargeChangeResponse(
		await proposeCharge(authorization.actor, (await params).id, body.data),
	);
}
