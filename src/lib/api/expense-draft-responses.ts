import "server-only";

import { NextResponse } from "next/server";
import type { z } from "zod";
import {
	databaseErrorResponse,
	forbiddenResponse,
	possibleDuplicateResponse,
} from "@/lib/api/server";
import type { DraftRefusal } from "@/lib/db/expense-drafts";
import type { DraftPaymentDoubt } from "@/lib/services/expense-drafts";
import {
	type DraftErrors,
	DraftVersionSchema,
	type ExpenseDraftApiError,
} from "@/lib/types/expense-draft";
import type { PossibleDuplicate } from "@/lib/types/expense-review";

const noStore = { "cache-control": "private, no-store" };

/** Drafts are private work in progress, so no cache may keep a copy. */
export function draftResponse<T>(body: T, status = 200): NextResponse<T> {
	return NextResponse.json(body, { headers: noStore, status });
}

function draftErrorResponse(status: number, error: ExpenseDraftApiError): NextResponse {
	return NextResponse.json(error, { headers: noStore, status });
}

export function draftNotFoundResponse() {
	return draftErrorResponse(404, {
		code: "DRAFT_NOT_FOUND",
		message: "No encontramos ese borrador.",
	});
}

export function alreadyPublishedResponse(expenseId: string) {
	return draftErrorResponse(409, {
		code: "DRAFT_ALREADY_PUBLISHED",
		expenseId,
		message: "Este borrador ya se publicó como gasto.",
	});
}

/** Maps every way a draft operation can fail to the same response on each route. */
export function draftFailureResponse(
	failure:
		| DraftRefusal
		| { errors: DraftErrors; kind: "invalid" }
		| DraftPaymentDoubt
		| { expenseId: string; kind: "already_published" }
		| { duplicates: PossibleDuplicate[]; kind: "possible_duplicate" }
		| { kind: "storage_error" },
) {
	switch (failure.kind) {
		case "possible_duplicate":
			return possibleDuplicateResponse(failure.duplicates);
		case "storage_error":
			return databaseErrorResponse();
		case "forbidden":
			return forbiddenResponse();
		case "not_found":
			return draftNotFoundResponse();
		case "already_published":
			return alreadyPublishedResponse(failure.expenseId);
		case "closed":
			return failure.draft.publishedExpenseId
				? alreadyPublishedResponse(failure.draft.publishedExpenseId)
				: draftErrorResponse(409, {
						code: "DRAFT_DISCARDED",
						message: "Este borrador se descartó.",
					});
		case "version_conflict":
			return draftErrorResponse(409, {
				code: "DRAFT_VERSION_CONFLICT",
				draft: failure.draft,
				message: "El borrador cambió desde que lo abriste.",
			});
		case "payment_confirmation_required":
			return draftErrorResponse(409, {
				code: "PAYMENT_CONFIRMATION_REQUIRED",
				draft: failure.draft,
				errors: failure.errors,
				message: "Confirma quiénes ya pagaron su parte. El borrador no cambió.",
			});
		case "invalid":
			return draftErrorResponse(400, {
				code: "VALIDATION_ERROR",
				errors: failure.errors,
				message: "Revisa los datos del borrador.",
			});
	}
}

export async function readDraftRequest<T extends z.ZodType>(
	request: Request,
	schema: T,
): Promise<{ data: z.output<T>; response?: undefined } | { response: NextResponse }> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return {
			response: NextResponse.json(
				{ message: "El cuerpo de la solicitud no es válido." },
				{ status: 400 },
			),
		};
	}
	const parsed = schema.safeParse(body);
	if (parsed.success) return { data: parsed.data };
	const errors: DraftErrors = {};
	for (const { message, path } of parsed.error.issues) {
		// Name the draft field at fault instead of the `content` wrapper that holds it.
		const field = path[0] === "content" && path.length > 1 ? path[1] : path[0];
		(errors[String(field ?? "form")] ??= []).push(message);
	}
	return { response: draftFailureResponse({ errors, kind: "invalid" }) };
}

/** Requests without a JSON body carry the reviewed version in `?version=`. */
export function readDraftVersion(
	request: Request,
): { response: NextResponse } | { response?: undefined; version: number } {
	const value = new URL(request.url).searchParams.get("version");
	const parsed = DraftVersionSchema.safeParse(value === null ? undefined : Number(value));
	if (parsed.success) return { version: parsed.data };
	return {
		response: NextResponse.json(
			{ code: "VALIDATION_ERROR", message: "Indica la versión del borrador." },
			{ status: 400 },
		),
	};
}
