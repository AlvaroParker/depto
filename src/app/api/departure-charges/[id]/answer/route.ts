import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { chargeChangeResponse, readJsonBody } from "@/lib/api/departure-responses";
import { answerCharge } from "@/lib/db/departure-charges";
import { ChargeAnswerSchema } from "@/lib/types/departure";

interface ChargeRouteContext {
	params: Promise<{ id: string }>;
}

export async function POST(request: Request, { params }: ChargeRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, ChargeAnswerSchema);
	if (!body.ok) return body.response;
	return chargeChangeResponse(
		await answerCharge(authorization.actor, (await params).id, body.data.answer),
	);
}
