import { NextResponse } from "next/server";
import { authorizeHouseholdAdmin } from "@/lib/api/authorization";
import { databaseErrorResponse, validationErrorResponse } from "@/lib/api/server";
import { deleteParticipantBankAccount, upsertParticipantBankAccount } from "@/lib/db/bank-accounts";
import {
	ParticipantBankAccountInputSchema,
	type ParticipantBankAccountResponse,
} from "@/lib/types/bank-account";

interface BankAccountRouteContext {
	params: Promise<{ participantId: string }>;
}

export async function PUT(
	request: Request,
	{ params }: BankAccountRouteContext,
): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const body: unknown = await request.json().catch(() => null);
	const parsed = ParticipantBankAccountInputSchema.safeParse(body);
	if (!parsed.success) return validationErrorResponse(parsed.error);

	const result = await upsertParticipantBankAccount(
		authorization.actor.householdId,
		(await params).participantId,
		parsed.data,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese participante." }, { status: 404 });
	}
	return NextResponse.json<ParticipantBankAccountResponse>({
		bankAccount: result.val.bankAccount,
	});
}

export async function DELETE(
	request: Request,
	{ params }: BankAccountRouteContext,
): Promise<Response> {
	const authorization = await authorizeHouseholdAdmin(request);
	if (!authorization.allowed) return authorization.response;

	const result = await deleteParticipantBankAccount(
		authorization.actor.householdId,
		(await params).participantId,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese participante." }, { status: 404 });
	}
	return new Response(null, { status: 204 });
}
