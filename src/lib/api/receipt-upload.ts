import "server-only";

import { NextResponse } from "next/server";
import { getBindings } from "@/lib/db/bindings";
import { readExactReceiptBytes } from "@/lib/services/files";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import {
	receiptContentDisposition,
	validateReceiptMetadata,
	validateReceiptSignature,
} from "@/lib/util/receipts";

type ReceiptUpload =
	| { file: { bytes: Uint8Array; contentType: string; filename: string }; response?: undefined }
	| { response: NextResponse };

/** Reads a receipt sent as the raw request body and checks that it is the file it claims to be. */
export async function readReceiptUpload(request: Request): Promise<ReceiptUpload> {
	let metadata;
	try {
		metadata = validateReceiptMetadata({
			contentType: request.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
			filename: decodeURIComponent(request.headers.get("x-receipt-filename") ?? ""),
			sizeBytes: Number(request.headers.get("x-receipt-size")),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "El comprobante no es válido.";
		return {
			response: NextResponse.json({ message }, { status: message.includes("10 MB") ? 413 : 400 }),
		};
	}
	if (!request.body)
		return {
			response: NextResponse.json({ message: "El comprobante está vacío." }, { status: 400 }),
		};
	try {
		const bytes = await readExactReceiptBytes(request.body, metadata.sizeBytes);
		validateReceiptSignature(bytes, metadata.contentType);
		return { file: { bytes, contentType: metadata.contentType, filename: metadata.filename } };
	} catch {
		return {
			response: NextResponse.json(
				{ message: "El contenido recibido no coincide con el tipo o tamaño del archivo." },
				{ status: 400 },
			),
		};
	}
}

/** Streams a private file. Callers must have checked access to whatever owns it. */
export async function receiptFileResponse(receipt: ReceiptMetadata | null): Promise<Response> {
	const object = receipt && (await getBindings().RECEIPTS.get(receipt.objectKey));
	if (!object)
		return NextResponse.json({ message: "No encontramos ese comprobante." }, { status: 404 });
	return new Response(object.body, {
		headers: {
			"cache-control": "private, no-store",
			"content-disposition": receiptContentDisposition(receipt.filename),
			"content-length": String(object.size),
			"content-type": receipt.contentType,
			"x-content-type-options": "nosniff",
		},
	});
}
