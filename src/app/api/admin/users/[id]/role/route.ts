import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { lastAdminResponse, memberNotFoundResponse } from "@/lib/api/household-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { setHouseholdMemberRole } from "@/lib/db/households";
import { HouseholdRoleInputSchema } from "@/lib/types/household";

interface RoleRouteContext {
	params: Promise<{ id: string }>;
}

/** Changes a member's role in this household. The last active admin cannot be demoted. */
export async function PUT(request: Request, { params }: RoleRouteContext): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const body: unknown = await request.json().catch(() => null);
	const parsed = HouseholdRoleInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);

	const userId = (await params).id;
	const result = await setHouseholdMemberRole(
		authorization.actor.householdId,
		userId,
		parsed.data.role,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") return memberNotFoundResponse();
	if (result.val.kind === "last_admin") return lastAdminResponse();
	return NextResponse.json({ role: parsed.data.role, userId });
}
