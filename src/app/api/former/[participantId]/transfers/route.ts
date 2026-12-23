import {
	authorizeFormerMember,
	formerTransferErrorResponse,
	recordedTransferResponse,
} from "@/lib/api/departure-responses";
import { validationErrorResponse } from "@/lib/api/server";
import { readTransferForm } from "@/lib/api/transfer-responses";
import { recordActorTransfer } from "@/lib/services/transfers";
import { FormerTransferSchema } from "@/lib/types/departure";

interface FormerRouteContext {
	params: Promise<{ participantId: string }>;
}

/**
 * Records a transfer that already happened. The form carries a JSON `transfer` and an optional
 * `proof`, like the transfer form of current members.
 */
export async function POST(request: Request, { params }: FormerRouteContext): Promise<Response> {
	const authorization = await authorizeFormerMember(request, (await params).participantId);
	if (!authorization.allowed) return authorization.response;
	const upload = await readTransferForm(request);
	if (!upload.ok) return upload.response;
	let transfer: unknown = null;
	try {
		transfer = JSON.parse(String(upload.form.get("transfer")));
	} catch {
		// The schema below reports the missing fields.
	}
	const parsed = FormerTransferSchema.safeParse(transfer);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await recordActorTransfer(authorization.actor, parsed.data, upload.proof);
	return result.err
		? formerTransferErrorResponse(result.val)
		: recordedTransferResponse(result.val);
}
