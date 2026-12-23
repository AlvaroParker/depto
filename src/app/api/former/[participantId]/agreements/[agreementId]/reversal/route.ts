import { authorizeFormerMember, formerAgreementResponse } from "@/lib/api/departure-responses";
import { validationErrorResponse } from "@/lib/api/server";
import { proposeAgreement } from "@/lib/db/settlement-actions";
import { z } from "zod";

const ProposeReversalSchema = z.strictObject({ idempotencyKey: z.uuid() });

interface FormerAgreementRouteContext {
	params: Promise<{ agreementId: string; participantId: string }>;
}

/** Asks to undo an agreement the person accepted. Nothing changes until the same people accept. */
export async function POST(
	request: Request,
	{ params }: FormerAgreementRouteContext,
): Promise<Response> {
	const { agreementId, participantId } = await params;
	const authorization = await authorizeFormerMember(request, participantId);
	if (!authorization.allowed) return authorization.response;
	const parsed = ProposeReversalSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return formerAgreementResponse(
		await proposeAgreement(authorization.actor, {
			kind: "reversal",
			reversesId: agreementId,
			token: `reversal:${agreementId}`,
			idempotencyKey: parsed.data.idempotencyKey,
		}),
	);
}
