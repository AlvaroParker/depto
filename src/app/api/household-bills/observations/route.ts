import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { dismissBillObservation } from "@/lib/db/bill-observations";
import { changeHouseholdBill } from "@/lib/db/household-bills";
import { BillObservationReview } from "@/lib/types/bill-observations";

export async function PATCH(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const review = BillObservationReview.safeParse(await request.json().catch(() => null));
	if (!review.success) return validationErrorResponse(review.error);
	const result =
		review.data.action === "dismiss"
			? await dismissBillObservation(auth.actor, review.data.observationId)
			: await changeHouseholdBill(auth.actor, review.data);
	if (result.err) return databaseErrorResponse();
	if (!result.val)
		return Response.json(
			{
				code: "STALE_REVIEW",
				message: "El aviso o la cuenta cambió. Actualiza la lista antes de volver a revisar.",
			},
			{ status: 409 },
		);
	return new Response(null, { status: 204 });
}
