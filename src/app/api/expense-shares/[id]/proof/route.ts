import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	unsupportedPaymentCurrencyResponse,
} from "@/lib/api/server";
import { getBindings } from "@/lib/db/bindings";
import {
	PAYMENT_CHANGED,
	PAYMENT_PROOF_NOT_SAVED,
	PAYMENT_PROOF_UNCONFIRMED,
	PAYMENT_REVIEW_HEADER,
	PAYMENT_REVIEW_UNAVAILABLE,
	paymentReview,
} from "@/lib/const/payment-proofs";
import {
	authorizeSharePaymentProofUpload,
	findSharePaymentProof,
	type ShareMutationAccess,
} from "@/lib/db/expense-shares";
import { attachPaymentProofToShare, readExactReceiptBytes } from "@/lib/services/files";
import { receiptContentDisposition, validateReceiptSignature } from "@/lib/util/receipts";
import { validatePaymentProofMetadata } from "@/lib/util/payment-proofs";

interface ProofRouteContext {
	params: Promise<{ id: string }>;
}

function accessErrorResponse(access: Exclude<ShareMutationAccess, { kind: "allowed" }>): Response {
	if (access.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (access.kind === "not_found") {
		return NextResponse.json({ message: "No encontramos ese reembolso." }, { status: 404 });
	}
	if (access.kind === "forbidden") return forbiddenResponse();
	if (access.kind === "zero_amount") {
		return NextResponse.json(
			{ message: "Un monto de $0 no puede tener comprobante de pago." },
			{ status: 400 },
		);
	}
	return NextResponse.json(
		{ message: "La parte de quien pagó no puede tener comprobante." },
		{ status: 400 },
	);
}

export async function PUT(request: Request, { params }: ProofRouteContext): Promise<Response> {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "reimbursements:write",
	});
	if (authenticated.kind !== "authenticated") {
		const error = actorAuthenticationErrorResponse(authenticated, request);
		// This request stopped before reading the file. Keep the request ID
		// and retry guidance while telling the editor it can keep the selection.
		return authenticated.kind === "storage_error"
			? NextResponse.json(PAYMENT_PROOF_NOT_SAVED, { status: error.status, headers: error.headers })
			: error;
	}
	if (request.headers.has("x-expected-remaining-minor"))
		return NextResponse.json(PAYMENT_REVIEW_UNAVAILABLE, { status: 409 });
	const shareId = (await params).id;
	const actor = authenticated.actor;
	const access = await authorizeSharePaymentProofUpload(actor.householdId, shareId, {
		id: actor.userId,
		participantId: actor.participantId,
	});
	if (access.err) return NextResponse.json(PAYMENT_PROOF_NOT_SAVED, { status: 503 });
	const reviewed = request.headers.get(PAYMENT_REVIEW_HEADER);
	if (reviewed !== null && access.val.kind === "not_found")
		return NextResponse.json(PAYMENT_CHANGED, { status: 409 });
	if (access.val.kind !== "allowed") return accessErrorResponse(access.val);
	if (reviewed !== null && reviewed !== paymentReview(access.val.target.share))
		return NextResponse.json(PAYMENT_CHANGED, { status: 409 });

	let metadata;
	try {
		metadata = validatePaymentProofMetadata({
			contentType: request.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
			filename: decodeURIComponent(request.headers.get("x-receipt-filename") ?? ""),
			sizeBytes: Number(request.headers.get("x-receipt-size")),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "El comprobante no es válido.";
		return NextResponse.json({ message }, { status: message.includes("10 MB") ? 413 : 400 });
	}
	if (!request.body) {
		return NextResponse.json({ message: "El comprobante está vacío." }, { status: 400 });
	}

	let bytes: Uint8Array;
	try {
		bytes = await readExactReceiptBytes(request.body, metadata.sizeBytes);
		validateReceiptSignature(bytes, metadata.contentType);
	} catch {
		return NextResponse.json(
			{ message: "El contenido recibido no coincide con el tipo o tamaño del archivo." },
			{ status: 400 },
		);
	}
	const attached = await attachPaymentProofToShare(
		access.val.target,
		{ bytes, contentType: metadata.contentType, filename: metadata.filename },
		actor,
	);
	if (!attached) return NextResponse.json(PAYMENT_PROOF_NOT_SAVED, { status: 503 });
	if ("kind" in attached) {
		if (attached.kind === "changed") return NextResponse.json(PAYMENT_CHANGED, { status: 409 });
		if (attached.kind === "unconfirmed")
			return NextResponse.json(PAYMENT_PROOF_UNCONFIRMED, { status: 503 });
		return accessErrorResponse(attached);
	}
	return NextResponse.json(attached);
}

export async function GET(request: Request, { params }: ProofRouteContext): Promise<Response> {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const proof = await findSharePaymentProof(authenticated.actor.householdId, (await params).id);
	if (proof.err) return databaseErrorResponse();
	if (!proof.val) {
		return NextResponse.json({ message: "No encontramos ese comprobante." }, { status: 404 });
	}
	const object = await getBindings().RECEIPTS.get(proof.val.objectKey);
	if (!object) {
		return NextResponse.json({ message: "No encontramos ese comprobante." }, { status: 404 });
	}
	return new Response(object.body, {
		headers: {
			"cache-control": "private, no-store",
			"content-disposition": receiptContentDisposition(proof.val.filename),
			"content-length": String(object.size),
			"content-type": proof.val.contentType,
			"x-content-type-options": "nosniff",
		},
	});
}
