import { agreementResponse } from "@/lib/api/agreement-responses";
import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import { RedirectDecision, resolveRedirect } from "@/lib/db/redirect-payment";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const parsed = RedirectDecision.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return validationErrorResponse(parsed.error);
	return agreementResponse(await resolveRedirect(auth.actor, (await params).id, parsed.data));
}
