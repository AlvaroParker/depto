import { NextResponse } from "next/server";
import { accountConflictResponse, rememberHousehold } from "@/lib/api/household-responses";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { bootstrapInstallation } from "@/lib/db/households";
import { hasAnyAccount } from "@/lib/db/users";
import { BootstrapInputSchema, type BootstrapStatus } from "@/lib/types/user";

function alreadyCompletedResponse() {
	return NextResponse.json(
		{ message: "La configuración inicial ya fue completada." },
		{ status: 409 },
	);
}

export async function GET(): Promise<Response> {
	const configured = await hasAnyAccount();
	if (configured.err) return databaseErrorResponse();
	return NextResponse.json<BootstrapStatus>({ needsBootstrap: !configured.val });
}

/**
 * On an empty installation, creates the first account together with its household. That account
 * is the household's first admin and an ordinary participant; there is no operator account.
 */
export async function POST(request: Request): Promise<Response> {
	const configured = await hasAnyAccount();
	if (configured.err) return databaseErrorResponse();
	if (configured.val) return alreadyCompletedResponse();

	const body: unknown = await request.json().catch(() => null);
	const parsed = BootstrapInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);

	const created = await bootstrapInstallation(parsed.data);
	if (created.err) return databaseErrorResponse();
	if (created.val.kind === "already_completed") return alreadyCompletedResponse();
	if (created.val.kind !== "created") return accountConflictResponse(created.val.kind);
	return rememberHousehold(
		NextResponse.json({ householdId: created.val.householdId }, { status: 201 }),
		created.val.householdId,
	);
}
