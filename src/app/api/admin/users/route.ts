import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { accountConflictResponse } from "@/lib/api/household-responses";
import { createHouseholdMember, listHouseholdMembers } from "@/lib/db/households";
import {
	CreateManagedUserInputSchema,
	type ManagedUserResponse,
	type UserListResponse,
} from "@/lib/types/user";

/** Lists the current members of the admin's selected household. */
export async function GET(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;
	const users = await listHouseholdMembers(
		authorization.actor.householdId,
		authorization.actor.userId,
	);
	if (users.err) return databaseErrorResponse();
	return NextResponse.json<UserListResponse>({ users: users.val });
}

/** Creates a new login that joins only this household. New members default to `member`. */
export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const body: unknown = await request.json().catch(() => null);
	const parsed = CreateManagedUserInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);

	const created = await createHouseholdMember(
		authorization.actor.householdId,
		authorization.actor.userId,
		parsed.data,
	);
	if (created.err) return databaseErrorResponse();
	if (created.val.kind !== "created") return accountConflictResponse(created.val.kind);
	return NextResponse.json<ManagedUserResponse>({ user: created.val.user }, { status: 201 });
}
