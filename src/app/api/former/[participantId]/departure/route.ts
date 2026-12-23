import {
	authorizeFormerMember,
	departureChangeResponse,
	readJsonBody,
} from "@/lib/api/departure-responses";
import { setDepartureDay } from "@/lib/db/departures";
import { DepartureDateSchema } from "@/lib/types/departure";

interface FormerRouteContext {
	params: Promise<{ participantId: string }>;
}

export async function PUT(request: Request, { params }: FormerRouteContext): Promise<Response> {
	const authorization = await authorizeFormerMember(request, (await params).participantId);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, DepartureDateSchema);
	if (!body.ok) return body.response;
	const { actor } = authorization;
	return departureChangeResponse(
		await setDepartureDay(actor, { ...body.data, participantId: actor.participantId }),
	);
}
