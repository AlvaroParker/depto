import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { departureChangeResponse, readJsonBody } from "@/lib/api/departure-responses";
import { setDepartureDay } from "@/lib/db/departures";
import { DepartureInputSchema } from "@/lib/types/departure";

/** States or corrects someone's last day in the household: their own, or anyone's for admins. */
export async function PUT(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readJsonBody(request, DepartureInputSchema);
	if (!body.ok) return body.response;
	return departureChangeResponse(await setDepartureDay(authorization.actor, body.data));
}
