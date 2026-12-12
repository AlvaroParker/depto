import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import { readReceiptUpload, receiptFileResponse } from "@/lib/api/receipt-upload";
import { actorAuthenticationErrorResponse, databaseErrorResponse } from "@/lib/api/server";
import { getBindings } from "@/lib/db/bindings";
import { findExpenseById } from "@/lib/db/expenses";
import { detachExpenseReceipt, findExpenseReceipt } from "@/lib/db/receipts";
import { attachMcpReceipt } from "@/lib/services/files";

interface ReceiptRouteContext {
	params: Promise<{ id: string }>;
}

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
	if (!(await attachMcpReceipt(authenticated.actor, expenseId, upload.file))) {
		return NextResponse.json({ message: "No pudimos guardar el comprobante." }, { status: 503 });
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
