import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import {
	archiveHouseholdInformation,
	updateHouseholdInformation,
} from "@/lib/db/household-information";
import {
	HouseholdInformationInputSchema,
	type HouseholdInformationResponse,
} from "@/lib/types/household-information";

interface HouseholdInformationRouteContext {
	params: Promise<{ id: string }>;
}

export async function PATCH(
	request: Request,
	{ params }: HouseholdInformationRouteContext,
): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdInformationInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await updateHouseholdInformation(
		authorization.actor.householdId,
		(await params).id,
		parsed.data,
		authorization.actor.userId,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese dato de la casa." }, { status: 404 });
	}
	return NextResponse.json<HouseholdInformationResponse>({ item: result.val.item });
}

export async function DELETE(
	request: Request,
	{ params }: HouseholdInformationRouteContext,
): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const result = await archiveHouseholdInformation(
		authorization.actor.householdId,
		(await params).id,
		authorization.actor.userId,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese dato de la casa." }, { status: 404 });
	}
	return new Response(null, { status: 204 });
}
