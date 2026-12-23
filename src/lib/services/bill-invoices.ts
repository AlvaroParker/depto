import "server-only";
import { changeHouseholdBill, findBillInvoice } from "@/lib/db/household-bills";
import type { MemberActor } from "@/lib/types/actor";
import type { BillTarget } from "@/lib/types/household-bills";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import { createId } from "@/lib/util/ids";
import {
	validateReceiptMetadata,
	validateReceiptSignature,
	type ReceiptValidationInput,
} from "@/lib/util/receipts";
import { readExactReceiptBytes, type ReceiptStorageDependencies } from "./files";

export async function replaceBillInvoice(
	actor: MemberActor,
	target: BillTarget,
	upload: { input: ReceiptValidationInput; stream: unknown } | null,
	{ database, receipts }: ReceiptStorageDependencies,
) {
	const previous = await findBillInvoice(actor.householdId, target, database);
	if (previous.err) return "failed";
	let file: ReceiptMetadata | undefined;
	if (upload) {
		let bytes: Uint8Array;
		try {
			const metadata = validateReceiptMetadata(upload.input);
			bytes = await readExactReceiptBytes(upload.stream, metadata.sizeBytes);
			validateReceiptSignature(bytes, metadata.contentType);
			file = { ...metadata, objectKey: "bill-invoices/" + createId() };
		} catch {
			return "invalid";
		}
		try {
			await receipts.put(file.objectKey, bytes, {
				httpMetadata: { contentType: file.contentType },
			});
		} catch {
			return "failed";
		}
	}
	const result = await changeHouseholdBill(
		actor,
		file ? { ...target, action: "file", file } : { ...target, action: "removeFile" },
		database,
	);
	if (result.err) {
		// A timed-out write can have committed. Keep the object until we know it is unreferenced.
		const stored = await findBillInvoice(actor.householdId, target, database);
		if (stored.err) return "failed";
		if (file && stored.val?.objectKey !== file.objectKey)
			await receipts.delete(file.objectKey).catch(() => undefined);
		return "failed";
	}
	if (!result.val) {
		if (file) await receipts.delete(file.objectKey).catch(() => undefined);
		return "conflict";
	}
	if (previous.val) await receipts.delete(previous.val.objectKey).catch(() => undefined);
	return "saved";
}
