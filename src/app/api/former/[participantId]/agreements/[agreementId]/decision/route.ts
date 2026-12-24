import {
	authorizeFormerMember,
	formerAgreementResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { decideAgreement, DecisionInput } from "@/lib/db/settlement-actions";

interface FormerAgreementRouteContext {
	params: Promise<{ agreementId: string; participantId: string }>;
}

/** Answers a request to undo an agreement. Any other agreement reads as a missing one. */
export async function POST(
	request: Request,
	{ params }: FormerAgreementRouteContext,
): Promise<Response> {
	const { agreementId, participantId } = await params;
	const authorization = await authorizeFormerMember(request, participantId);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, DecisionInput);
	if (!body.ok) return body.response;
	const { actor } = authorization;
	return formerAgreementResponse(await decideAgreement(actor, agreementId, body.data.decision));
}
