import { authorizeHouseholdMember } from "@/lib/api/authorization";
import { billResponse } from "@/lib/api/bill-responses";
import { validationErrorResponse, databaseErrorResponse } from "@/lib/api/server";
import { getBindings } from "@/lib/db/bindings";
import { findBillInvoice } from "@/lib/db/household-bills";
import { replaceBillInvoice } from "@/lib/services/bill-invoices";
import { BillKey, BillTarget } from "@/lib/types/household-bills";
import { receiptContentDisposition } from "@/lib/util/receipts";

async function replace(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const target = BillTarget.safeParse(Object.fromEntries(new URL(request.url).searchParams));
	if (!target.success) return validationErrorResponse(target.error);
	const { DB, RECEIPTS } = getBindings();
	let filename;
	try {
		filename = decodeURIComponent(request.headers.get("x-receipt-filename") ?? "");
	} catch {
		return billResponse("invalid");
	}
	return billResponse(
		await replaceBillInvoice(
			auth.actor,
			target.data,
			request.method === "DELETE"
				? null
				: {
						stream: request.body,
						input: {
							filename,
							contentType: request.headers.get("content-type") ?? "",
							sizeBytes: Number(request.headers.get("x-receipt-size")),
						},
					},
			{ database: DB, receipts: RECEIPTS },
		),
	);
}
export { replace as PUT, replace as DELETE };

export async function GET(request: Request) {
	const auth = await authorizeHouseholdMember(request);
	if (!auth.allowed) return auth.response;
	const target = BillKey.safeParse(Object.fromEntries(new URL(request.url).searchParams));
	if (!target.success) return validationErrorResponse(target.error);
	const result = await findBillInvoice(auth.actor.householdId, target.data);
	if (result.err) return databaseErrorResponse();
	const file = result.val;
	const object = file && (await getBindings().RECEIPTS.get(file.objectKey));
	if (!object || !file)
		return Response.json({ message: "No encontramos el archivo de la cuenta." }, { status: 404 });
	return new Response(object.body, {
		headers: {
			"cache-control": "private, no-store",
			"content-disposition": receiptContentDisposition(file.filename),
			"content-length": String(object.size),
			"content-type": file.contentType,
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox",
		},
	});
}
