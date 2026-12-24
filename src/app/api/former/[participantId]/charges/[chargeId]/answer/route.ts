import {
	authorizeFormerMember,
	chargeChangeResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { answerCharge } from "@/lib/db/departure-charges";
import { ChargeAnswerSchema } from "@/lib/types/departure";

interface FormerChargeRouteContext {
	params: Promise<{ chargeId: string; participantId: string }>;
}

export async function POST(
	request: Request,
	{ params }: FormerChargeRouteContext,
): Promise<Response> {
	const { chargeId, participantId } = await params;
	const authorization = await authorizeFormerMember(request, participantId);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, ChargeAnswerSchema);
	if (!body.ok) return body.response;
	return chargeChangeResponse(await answerCharge(authorization.actor, chargeId, body.data.answer));
}
