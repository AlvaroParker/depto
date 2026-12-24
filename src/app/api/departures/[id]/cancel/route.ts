import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { departureChangeResponse, readJsonBody } from "@/lib/api/departure-responses";
import { cancelDeparture } from "@/lib/db/departures";
import { DepartureCancelSchema } from "@/lib/types/departure";

interface DepartureRouteContext {
	params: Promise<{ id: string }>;
}

export async function POST(request: Request, { params }: DepartureRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, DepartureCancelSchema);
	if (!body.ok) return body.response;
	return departureChangeResponse(
		await cancelDeparture(authorization.actor, {
			departureId: (await params).id,
			version: body.data.version,
		}),
	);
}
