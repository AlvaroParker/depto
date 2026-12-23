import { NextResponse } from "next/server";
import { authenticateRequestActor } from "@/lib/auth/actor";
import { redirectReviewResponse } from "@/lib/api/transfer-responses";
import {
	actorAuthenticationErrorResponse,
	databaseErrorResponse,
	forbiddenResponse,
	unsupportedPaymentCurrencyResponse,
} from "@/lib/api/server";
import {
	BULK_PAYMENT_CHANGED_CODE,
	BULK_PAYMENT_CONFIRMATION_HEADER,
	BULK_PAYMENT_CONFIRMATION_REQUIRED_CODE,
	SEPARATE_TRANSFER_HEADER,
} from "@/lib/const/bulk-payments";
import {
	payAllActorDebt,
	previewActorBulkPayment,
	type BulkPaymentProofFile,
} from "@/lib/services/bulk-payments";
import { readExactReceiptBytes } from "@/lib/services/files";
import type { ApiError } from "@/lib/types/api";
import type {
	BulkPaymentError,
	BulkPaymentPreview,
	BulkPaymentResponse,
} from "@/lib/types/bulk-payment";
import { bulkPaymentChangedMessage } from "@/lib/util/bulk-payments";
import { validatePaymentProofMetadata } from "@/lib/util/payment-proofs";

interface BulkPaymentRouteContext {
	params: Promise<{ paidToParticipantId: string }>;
}

function invalidTargetResponse(
	kind: "not_found" | "self_target" | "unsupported_currency",
): NextResponse<ApiError> {
	if (kind === "unsupported_currency") return unsupportedPaymentCurrencyResponse();
	return kind === "not_found"
		? NextResponse.json({ message: "No encontramos a esa persona." }, { status: 404 })
		: NextResponse.json({ message: "No puedes pagarte a ti mismo." }, { status: 400 });
}

export async function GET(
	request: Request,
	{ params }: BulkPaymentRouteContext,
): Promise<NextResponse<ApiError> | NextResponse<BulkPaymentPreview>> {
	const authenticated = await authenticateRequestActor(request, { requiredScope: "expenses:read" });
	if (authenticated.kind !== "authenticated") {
		return actorAuthenticationErrorResponse(authenticated, request);
	}
	const result = await previewActorBulkPayment(
		(await params).paidToParticipantId,
		authenticated.actor,
	);
	if (result.err) return databaseErrorResponse();
	if (result.val.kind !== "preview") return invalidTargetResponse(result.val.kind);
	return NextResponse.json(result.val.preview, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(
	request: Request,
	{ params }: BulkPaymentRouteContext,
): Promise<NextResponse<BulkPaymentError> | NextResponse<BulkPaymentResponse>> {
	const authenticated = await authenticateRequestActor(request, {
		requiredScope: "reimbursements:write",
	});
	if (authenticated.kind !== "authenticated") {
		return actorAuthenticationErrorResponse(authenticated, request);
	}
	const confirmationToken = request.headers.get(BULK_PAYMENT_CONFIRMATION_HEADER);
	if (!confirmationToken) {
		return NextResponse.json(
			{
				code: BULK_PAYMENT_CONFIRMATION_REQUIRED_CODE,
				message: "Actualiza la página y revisa los gastos antes de confirmar el pago.",
			},
			{ status: 400 },
		);
	}
	let loadProof: (() => Promise<BulkPaymentProofFile>) | null = null;
	const declaredFilename = request.headers.get("x-receipt-filename");
	const declaredSize = request.headers.get("x-receipt-size");
	const contentType = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
	const hasProof =
		declaredFilename !== null ||
		declaredSize !== null ||
		(request.body !== null && request.headers.get("content-length") !== "0") ||
		(Number(request.headers.get("content-length")) || 0) > 0 ||
		contentType.startsWith("image/");
	if (hasProof) {
		let metadata;
		try {
			metadata = validatePaymentProofMetadata({
				contentType,
				filename: decodeURIComponent(declaredFilename ?? ""),
				sizeBytes: Number(declaredSize),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : "El comprobante no es válido.";
			return NextResponse.json({ message }, { status: message.includes("10 MB") ? 413 : 400 });
		}
		if (!request.body) {
			return NextResponse.json({ message: "El comprobante está vacío." }, { status: 400 });
		}
		loadProof = async () => ({
			bytes: await readExactReceiptBytes(request.body, metadata.sizeBytes),
			contentType: metadata.contentType,
			filename: metadata.filename,
		});
	}

	const result = await payAllActorDebt(
		(await params).paidToParticipantId,
		confirmationToken,
		loadProof,
		authenticated.actor,
		request.headers.get(SEPARATE_TRANSFER_HEADER) === "true",
	);
	if (result.err) {
		if (result.val.kind === "forbidden") return forbiddenResponse();
		if (result.val.kind === "database_error") return databaseErrorResponse();
		if (result.val.kind === "invalid_proof") {
			return NextResponse.json(
				{ message: "El contenido recibido no coincide con el tipo o tamaño del comprobante." },
				{ status: 400 },
			);
		}
		return NextResponse.json(
			{ message: "No pudimos guardar el comprobante. Inténtalo nuevamente." },
			{ status: 503 },
		);
	}
	if (result.val.kind === "redirect_review_required") return redirectReviewResponse();
	if (result.val.kind === "confirmation_required")
		return NextResponse.json(
			{
				code: BULK_PAYMENT_CONFIRMATION_REQUIRED_CODE,
				message:
					"Actualiza la página, revisa los pagos anteriores y confirma que se trata de otro pago.",
			},
			{ status: 400 },
		);
	if (result.val.kind === "changed") {
		const { actor } = authenticated;
		const canReadExpenses = actor.source === "session" || actor.scopes.has("expenses:read");
		const preview = canReadExpenses ? result.val.preview : undefined;
		return NextResponse.json(
			{
				code: BULK_PAYMENT_CHANGED_CODE,
				message: bulkPaymentChangedMessage(preview),
				preview,
			},
			{ status: 409 },
		);
	}
	if (result.val.kind !== "paid") return invalidTargetResponse(result.val.kind);
	return NextResponse.json(result.val.payment);
}
