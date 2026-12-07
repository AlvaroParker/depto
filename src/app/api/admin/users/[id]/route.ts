import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import {
	accountConflictResponse,
	lastAdminResponse,
	memberNotFoundResponse,
} from "@/lib/api/household-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { endHouseholdMembership, updateHouseholdMemberAccount } from "@/lib/db/households";
import { UpdateManagedUserInputSchema, type ManagedUserResponse } from "@/lib/types/user";

interface UserRouteContext {
	params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, { params }: UserRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const body: unknown = await request.json().catch(() => null);
	const parsed = UpdateManagedUserInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);

	const result = await updateHouseholdMemberAccount(
		authorization.actor.householdId,
		authorization.actor.userId,
		(await params).id,
		parsed.data,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") return memberNotFoundResponse();
	if (result.val.kind === "account_shared") {
		return NextResponse.json(
			{
				message:
					"Esta cuenta también participa en otra casa que no administras. Solo su dueño puede cambiar sus datos.",
			},
			{ status: 403 },
		);
	}
	if (result.val.kind === "owner_only") {
		return NextResponse.json(
			{ message: "Solo la persona dueña de la cuenta puede cambiar su usuario o contraseña." },
			{ status: 403 },
		);
	}
	if (result.val.kind !== "updated") return accountConflictResponse(result.val.kind);
	return NextResponse.json<ManagedUserResponse>({ user: result.val.user });
}

/**
 * Removes the member from this household only. Their history stays, their other households are
 * unaffected, and connections bound to this household stop working.
 */
export async function DELETE(request: Request, { params }: UserRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const result = await endHouseholdMembership(
		authorization.actor.householdId,
		(await params).id,
		undefined,
		undefined,
		authorization.actor.userId,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") return memberNotFoundResponse();
	if (result.val.kind === "last_admin") return lastAdminResponse();
	return new Response(null, { status: 204 });
}
