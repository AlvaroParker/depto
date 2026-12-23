import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	shareChangedResponse,
	shareNotFoundResponse,
	settlementLinkedResponse,
	validationErrorResponse,
	unsupportedPaymentCurrencyResponse,
} from "@/lib/api/server";
import { paymentProofFileResponse } from "@/lib/api/payment-proof-response";
import { redirectReviewResponse } from "@/lib/api/transfer-responses";
import { EXPECTED_REMAINING_HEADER } from "@/lib/const/payment-proofs";
import {
	PAYMENT_CHANGED,
	PAYMENT_PROOF_NOT_SAVED,
	PAYMENT_PROOF_UNCONFIRMED,
	PAYMENT_REVIEW_HEADER,
	matchesPaymentReview,
} from "@/lib/const/payment-proofs";
import {
	authorizeSharePaymentProofUpload,
	findSharePaymentProof,
	type ShareMutationAccess,
} from "@/lib/db/expense-shares";
import { attachPaymentProofToShare, readExactReceiptBytes } from "@/lib/services/files";
import { ExpectedRemainingSchema } from "@/lib/types/expense";
import { validateReceiptSignature } from "@/lib/util/receipts";
import { validatePaymentProofMetadata } from "@/lib/util/payment-proofs";

interface ProofRouteContext {
	params: Promise<{ id: string }>;
}

function accessErrorResponse(access: Exclude<ShareMutationAccess, { kind: "allowed" }>): Response {
	if (access.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	if (access.kind === "settlement_linked") return settlementLinkedResponse();
	if (access.kind === "not_found") return shareNotFoundResponse();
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
	const remaining = request.headers.get(EXPECTED_REMAINING_HEADER);
	const expectedRemaining = ExpectedRemainingSchema.safeParse(
		remaining === null ? access.val.target.share.remainingMinor : Number(remaining),
	);
	if (!expectedRemaining.success) return validationErrorResponse(expectedRemaining.error);
	if (
		!matchesPaymentReview(
			access.val.target.share,
			reviewed,
			remaining === null ? undefined : expectedRemaining.data,
		)
	)
		// A payment in another tab changes both the balance and the proof being reviewed.
		return reviewed === null && expectedRemaining.data !== access.val.target.share.remainingMinor
			? shareChangedResponse()
			: NextResponse.json(PAYMENT_CHANGED, { status: 409 });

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
		expectedRemaining.data,
	);
	if (attached.kind === "forbidden") return forbiddenResponse();
	if (attached.kind === "redirect_review_required") return redirectReviewResponse();
	if (attached.kind === "changed")
		return reviewed === null
			? shareChangedResponse()
			: NextResponse.json(PAYMENT_CHANGED, { status: 409 });
	if (attached.kind === "unconfirmed")
		return NextResponse.json(PAYMENT_PROOF_UNCONFIRMED, { status: 503 });
	if (attached.kind === "failed") {
		return NextResponse.json(PAYMENT_PROOF_NOT_SAVED, { status: 503 });
	}
	if (attached.kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	return NextResponse.json(attached.share);
}

export async function GET(request: Request, { params }: ProofRouteContext): Promise<Response> {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated")
		return actorAuthenticationErrorResponse(authenticated, request);
	const proof = await findSharePaymentProof(authenticated.actor, (await params).id);
	if (proof.err) return databaseErrorResponse();
	return paymentProofFileResponse(proof.val);
}
