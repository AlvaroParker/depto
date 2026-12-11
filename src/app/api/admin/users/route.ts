import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse } from "@/lib/api/server";
import { listHouseholdMembers } from "@/lib/db/households";
import type { UserListResponse } from "@/lib/types/user";

export async function GET(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const users = await listHouseholdMembers(authorization.actor.householdId);
	if (users.err) return databaseErrorResponse();
	return NextResponse.json<UserListResponse>({ users: users.val });
}
