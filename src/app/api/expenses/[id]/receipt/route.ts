import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import { readReceiptUpload, receiptFileResponse } from "@/lib/api/receipt-upload";
import { actorAuthenticationErrorResponse, databaseErrorResponse } from "@/lib/api/server";
import { getBindings } from "@/lib/db/bindings";
import { findExpenseById } from "@/lib/db/expenses";
import { detachExpenseReceipt, findExpenseReceipt } from "@/lib/db/receipts";
import {
	attachMcpReceipt,
	attachReviewedReceipt,
	type ReviewedReceiptOutcome,
} from "@/lib/services/files";
import { type ReceiptApiError, REPLACES_RECEIPT_HEADER } from "@/lib/types/receipt";

interface ReceiptRouteContext {
	params: Promise<{ id: string }>;
}

/**
 * With `x-receipt-replaces`, replaces only the file the person reviewed. Without it, any file is
 * replaced, as API clients have always done.
 */
export async function PUT(request: Request, { params }: ReceiptRouteContext) {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "expenses:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const expenseId = (await params).id;
	const upload = await readReceiptUpload(request);
	if (upload.response) return upload.response;
	const { householdId } = authenticated.actor;
	const replaces = request.headers.get(REPLACES_RECEIPT_HEADER);
	const outcome: ReviewedReceiptOutcome = replaces
		? await attachReviewedReceipt(authenticated.actor, expenseId, upload.file, replaces)
		: {
				kind: (await attachMcpReceipt(authenticated.actor, expenseId, upload.file))
					? "attached"
					: "failed",
			};
	switch (outcome.kind) {
		case "changed":
			return NextResponse.json(
				{
					code: "RECEIPT_CHANGED",
					message: "El comprobante del gasto cambió. No reemplazamos el archivo actual.",
					receipt: outcome.receipt,
				} satisfies ReceiptApiError,
				{ headers: { "cache-control": "private, no-store" }, status: 409 },
			);
		case "failed":
			return NextResponse.json(
				{
					// The other 5xx answers leave the result unknown. This one is certain.
					...(replaces ? { code: "RECEIPT_NOT_SAVED" } : {}),
					message: "No pudimos guardar el comprobante.",
				},
				{ status: 503 },
			);
		case "not_found":
			return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
		case "unconfirmed":
			return NextResponse.json(
				{
					code: "RECEIPT_UNCONFIRMED",
					message: "No pudimos confirmar si el comprobante quedó guardado.",
				},
				{ status: 503 },
			);
	}
	const expense = await findExpenseById(householdId, expenseId);
	if (expense.err || !expense.val) return databaseErrorResponse();
	return NextResponse.json(expense.val);
}

export async function GET(request: Request, { params }: ReceiptRouteContext) {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const receipt = await findExpenseReceipt(authenticated.actor.householdId, (await params).id);
	if (receipt.err) return databaseErrorResponse();
	return receiptFileResponse(receipt.val);
}

export async function DELETE(request: Request, { params }: ReceiptRouteContext) {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "expenses:write",
	});
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const detached = await detachExpenseReceipt(authenticated.actor, (await params).id);
	if (detached.err) return databaseErrorResponse();
	if (!detached.val.found) {
		return NextResponse.json({ message: "No encontramos ese gasto." }, { status: 404 });
	}
	if (detached.val.objectKey) {
		try {
			await getBindings().RECEIPTS.delete(detached.val.objectKey);
		} catch {
			// Metadata removal is authoritative; object cleanup is best effort.
		}
	}
	return new Response(null, { status: 204 });
}
