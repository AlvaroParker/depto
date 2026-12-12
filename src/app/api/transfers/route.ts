import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { validationErrorResponse } from "@/lib/api/server";
import {
	invalidTransferRequestResponse,
	readTransferForm,
	transferRecordResponse,
	transferServiceErrorResponse,
} from "@/lib/api/transfer-responses";
import { recordActorTransfer } from "@/lib/services/transfers";
import { RecordTransferSchema } from "@/lib/types/transfer";

/** Records a reviewed transfer. The form carries a JSON `transfer` and an optional `proof`. */
export async function POST(request: Request): Promise<Response> {
	const authorization = await authorizeHouseholdMember(request);
	if (!authorization.allowed) return authorization.response;
	const body = await readTransferForm(request);
	if (!body.ok) return body.response;
	let transfer: unknown;
	try {
		transfer = JSON.parse(String(body.form.get("transfer")));
	} catch {
		return invalidTransferRequestResponse();
	}
	const parsed = RecordTransferSchema.safeParse(transfer);
	if (!parsed.success) return validationErrorResponse(parsed.error);
	const result = await recordActorTransfer(authorization.actor, parsed.data, body.proof);
	return result.err ? transferServiceErrorResponse(result.val) : transferRecordResponse(result.val);
}
