import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { getBindings } from "@/lib/db/bindings";
import { type DraftRefusal, findExpenseDraft, listExpenseDrafts } from "@/lib/db/expense-drafts";
import { readPresetCatalog } from "@/lib/db/split-presets";
import { DRAFT_PUBLISH_SCOPES, DRAFT_READ_SCOPES, DRAFT_WRITE_SCOPES } from "@/lib/oauth/constants";
import { getOAuthOrigin } from "@/lib/oauth/metadata";
import {
	attachDraftReceipt,
	createDraftForActor,
	type DraftPaymentDoubt,
	discardDraftForActor,
	findDraftDuplicates,
	publishDraftForActor,
	removeDraftReceipt,
	reviewExpenseDraft,
	saveDraftForActor,
} from "@/lib/services/expense-drafts";
import { allocateSplitPreset, suggestSplitPreset, unavailableMembers } from "@/lib/split-presets";
import type { OAuthActor } from "@/lib/types/actor";
import {
	type DraftErrors,
	type ExpenseDraft,
	type ExpenseDraftContent,
	expenseDraftReviewUrl,
	type ExpenseDraftVisibility,
} from "@/lib/types/expense-draft";
import type { AcknowledgedDuplicate, PossibleDuplicate } from "@/lib/types/expense-review";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import { participantNames } from "@/lib/util/participant-names";
import {
	acquireFile,
	connectedHousehold,
	receiptTypes,
	requireScope,
	requireScopes,
} from "./context";
import { type PresetQuerySchema, toDraftDto } from "./draft-schemas";
import type { AcquiredMcpFile, McpFileInput } from "./files";
import { mcpBusinessError, mcpSuccess } from "./results";

type DraftContentPatch = Partial<ExpenseDraftContent>;

function draftDto(draft: ExpenseDraft, actor: OAuthActor) {
	const canDiscard =
		draft.status === "open" &&
		draft.canDiscard &&
		DRAFT_WRITE_SCOPES.every((scope) => actor.scopes.has(scope));
	return toDraftDto(
		{ ...draft, canDiscard },
		expenseDraftReviewUrl(getOAuthOrigin(), actor.householdId, draft.id),
	);
}

const toIssues = (errors: DraftErrors) =>
	Object.entries(errors).flatMap(([path, messages]) =>
		messages.map((message) => ({ message, path })),
	);

const storageError = () =>
	mcpBusinessError(
		"No pudimos completar la operación. Reintenta con los mismos datos; no se duplicará nada.",
		"TEMPORARILY_UNAVAILABLE",
	);

function alreadyPublished(expenseId: string) {
	return mcpBusinessError("Este borrador ya se publicó como gasto.", "DRAFT_ALREADY_PUBLISHED", {
		expenseId,
	});
}

/** Maps each way a draft operation can fail to the same code the web API uses. */
function draftFailure(
	failure:
		| DraftPaymentDoubt
		| DraftRefusal
		| { errors: DraftErrors; kind: "invalid" }
		| { kind: "storage_error" },
	actor: OAuthActor,
	uploadingReceipt = false,
): CallToolResult {
	switch (failure.kind) {
		case "storage_error":
			return storageError();
		case "forbidden":
			return mcpBusinessError(
				"Solo quien creó el borrador puede cambiar quién lo ve. Un borrador compartido lo descartan su autor o un administrador.",
				"FORBIDDEN",
			);
		case "not_found":
			return mcpBusinessError("No encontramos ese borrador.", "DRAFT_NOT_FOUND");
		case "closed":
			return failure.draft.publishedExpenseId
				? alreadyPublished(failure.draft.publishedExpenseId)
				: mcpBusinessError("Este borrador se descartó.", "DRAFT_DISCARDED");
		case "version_conflict":
			return mcpBusinessError(
				uploadingReceipt
					? "El borrador cambió. Esta solicitud no se aplicó. No podemos confirmar si un intento anterior guardó tu archivo. El nombre y el tamaño no bastan para identificarlo. Pide al usuario que revise el comprobante en draft.reviewUrl antes de volver a adjuntarlo o publicar."
					: "El borrador cambió. Esta solicitud no se aplicó, aunque un intento anterior sin respuesta pudo guardarse. Compara draft con lo que enviaste: si ya lo tiene, no lo repitas. Si no, revísalo con el usuario antes de hacer otro cambio.",
				"DRAFT_VERSION_CONFLICT",
				{ draft: draftDto(failure.draft, actor) },
			);
		case "payment_confirmation_required":
			return mcpBusinessError(
				"No se guardó nada: el cambio altera partes marcadas como pagadas. Pregunta al usuario quiénes ya pagaron y repite la llamada agregando en content initialPaidParticipantIds con todas esas personas, también las que no cambian, o [] si nadie ha pagado.",
				"PAYMENT_CONFIRMATION_REQUIRED",
				{ draft: draftDto(failure.draft, actor), issues: toIssues(failure.errors) },
			);
		case "invalid":
			return mcpBusinessError(
				failure.errors.initialPaidParticipantIds?.[0] ?? "Revisa los datos del borrador.",
				"VALIDATION_ERROR",
				{
					issues: toIssues(failure.errors),
				},
			);
	}
}

/** The draft with what publishing it would record. Similar expenses need their own permission. */
async function draftResult(
	description: string,
	draft: ExpenseDraft,
	actor: OAuthActor,
	extra: Record<string, unknown> = {},
): Promise<CallToolResult> {
	const base = { draft: draftDto(draft, actor), household: connectedHousehold(actor), ...extra };
	// Text-only clients need the same next step as clients reading structuredContent.
	const text = [description, extra.warning, base.draft.reviewUrl].filter(Boolean).join("\n");
	if (draft.status !== "open") return mcpSuccess(text, { ...base, review: null });
	const review = await reviewExpenseDraft(draft, actor.householdId);
	if ("kind" in review) return storageError();
	if (!review.ready)
		return mcpSuccess(text, {
			...base,
			review: { issues: toIssues(review.errors), ready: false, shares: [] },
		});
	const duplicates = actor.scopes.has("expenses:read")
		? await findDraftDuplicates(draft, actor.householdId)
		: undefined;
	if (duplicates === null) return storageError();
	return mcpSuccess(text, {
		...base,
		...(duplicates ? { possibleDuplicates: duplicates } : {}),
		review: { issues: [], ready: true, shares: review.shares },
	});
}

const INVALID_RECEIPT = "No pudimos leer el recibo. Adjunta JPG, PNG, WebP o PDF de hasta 10 MB.";

/** A filename, even together with a size, cannot identify the file that won a concurrent write. */
async function receiptWarning(
	stored: ReceiptMetadata | null,
	file?: AcquiredMcpFile,
): Promise<string | undefined> {
	if (!stored)
		return "El borrador cambió después de crearse y no tiene el recibo de esta solicitud. Revisa la versión actual y agrégalo con update_expense_draft.";
	const review = `Revisa el recibo guardado (${stored.filename}) antes de publicar. Si corresponde, cámbialo con update_expense_draft.`;
	const uncertain = `No pudimos confirmar que sea el mismo archivo. ${review}`;
	if (!file) return uncertain;
	if (
		stored.filename === file.filename &&
		stored.contentType === file.contentType &&
		stored.sizeBytes === file.bytes.byteLength
	) {
		try {
			const object = await getBindings().RECEIPTS.get(stored.objectKey);
			if (!object) return uncertain;
			const bytes = new Uint8Array(await object.arrayBuffer());
			if (
				bytes.length === file.bytes.length &&
				bytes.every((value, index) => value === file.bytes[index])
			)
				return undefined;
		} catch {
			return uncertain;
		}
	}
	return `El borrador tiene otro recibo y no lo reemplazamos. ${review}`;
}

/**
 * Adds the requested file to a draft nobody has changed since it was created, so a retry finishes a
 * failed upload. A changed draft is never given the file. The draft returned is the current one:
 * the same request sent twice can find the file already stored by the other.
 */
async function attachFirstReceipt(
	created: ExpenseDraft,
	receipt: McpFileInput,
	actor: OAuthActor,
): Promise<{ draft: ExpenseDraft; warning?: string } | { failure: CallToolResult }> {
	if (created.status !== "open") return { draft: created };
	let file: AcquiredMcpFile | undefined;
	// Never download an earlier remote URL again to compare it with a changed draft.
	if (created.version === 1 || (created.receipt && "base64" in receipt)) {
		try {
			file = await acquireFile(receipt, receiptTypes);
		} catch {
			// The draft exists either way. The warning says how to attach the file.
		}
	}
	if (created.version === 1 && file) {
		const attached = await attachDraftReceipt(actor, created.id, created.version, file);
		if (attached.kind === "updated") return { draft: attached.draft };
	}
	// A failed answer can follow a stored file. Read the current revision and its object together.
	const current = await findExpenseDraft(actor, created.id);
	if (current.err) return { failure: storageError() };
	if (!current.val) return { failure: draftFailure({ kind: "not_found" }, actor) };
	const { draft } = current.val;
	if (draft.status !== "open") return { draft };
	if (draft.version !== 1)
		return { draft, warning: await receiptWarning(current.val.receipt, file) };
	return {
		draft,
		warning: file
			? "El borrador se guardó. No pudimos confirmar si se adjuntó el recibo. Reintenta con la misma clave o pide al usuario que lo revise en draft.reviewUrl antes de publicar."
			: `${INVALID_RECEIPT} El borrador se guardó sin recibo. Reintenta con la misma clave o usa update_expense_draft.`,
	};
}

/** What a creation key led to. A retry can arrive after the draft was published or discarded. */
function creationText({ status, visibility }: ExpenseDraft, replayed: boolean): string {
	if (status === "published")
		return "Esta clave creó un borrador que ya se publicó. Revisa en el gasto sus datos y su recibo.";
	if (status === "discarded") return "Esta clave creó un borrador que ya se descartó.";
	if (visibility === "household")
		return "El borrador está compartido con la casa. Quienes tengan acceso también podrán ver el recibo que adjuntes.";
	return replayed
		? "Esta clave ya había creado este borrador. Revisa su estado actual."
		: "Borrador privado guardado. No cambia saldos hasta publicarlo.";
}

export async function createExpenseDraftTool(
	input: { content: DraftContentPatch; idempotencyKey: string; receipt?: McpFileInput },
	actor: OAuthActor,
) {
	const denied = requireScopes(actor, DRAFT_WRITE_SCOPES);
	if (denied) return denied;
	const created = await createDraftForActor(actor, input.content, input.idempotencyKey);
	if (created.kind === "conflict")
		return mcpBusinessError(
			"Esta clave ya creó un borrador con otros datos. Edita ese borrador o usa una clave nueva.",
			"IDEMPOTENCY_CONFLICT",
			{ draft: draftDto(created.draft, actor) },
		);
	if (created.kind === "forbidden")
		return mcpBusinessError("Ya no tienes acceso a esta casa.", "FORBIDDEN");
	if (created.kind !== "created" && created.kind !== "replayed")
		return draftFailure(created, actor);

	const result = input.receipt
		? await attachFirstReceipt(created.draft, input.receipt, actor)
		: { draft: created.draft };
	if ("failure" in result) return result.failure;
	const { draft, warning } = result;
	const replayed = created.kind === "replayed";
	return draftResult(creationText(draft, replayed), draft, actor, {
		replayed,
		...(warning ? { warning } : {}),
	});
}

export async function getExpenseDraftTool(draftId: string, actor: OAuthActor) {
	const denied = requireScopes(actor, DRAFT_READ_SCOPES);
	if (denied) return denied;
	const found = await findExpenseDraft(actor, draftId);
	if (found.err) return storageError();
	if (!found.val) return draftFailure({ kind: "not_found" }, actor);
	return draftResult("Borrador y vista previa de lo que registraría.", found.val.draft, actor);
}

export async function listExpenseDraftsTool(
	{ page, pageSize }: { page: number; pageSize: number },
	actor: OAuthActor,
) {
	const denied = requireScopes(actor, DRAFT_READ_SCOPES);
	if (denied) return denied;
	const found = await listExpenseDrafts(actor);
	if (found.err) return storageError();
	const origin = getOAuthOrigin();
	return mcpSuccess(`Borradores abiertos en ${actor.householdName}: ${found.val.length}.`, {
		drafts: found.val.slice((page - 1) * pageSize, page * pageSize).map((draft) => ({
			...draft,
			reviewUrl: expenseDraftReviewUrl(origin, actor.householdId, draft.id),
		})),
		household: connectedHousehold(actor),
		page,
		pageSize,
		total: found.val.length,
	});
}

export async function updateExpenseDraftTool(
	input: {
		content?: DraftContentPatch;
		draftId: string;
		receipt?: McpFileInput;
		removeReceipt?: boolean;
		version: number;
		visibility?: ExpenseDraftVisibility;
	},
	actor: OAuthActor,
) {
	const denied = requireScopes(actor, DRAFT_WRITE_SCOPES);
	if (denied) return denied;
	const { content = {}, draftId, receipt, removeReceipt, version, visibility } = input;
	const changesContent = Object.keys(content).length > 0 || visibility !== undefined;
	// The file and the fields are separate writes, and each one needs the version it was based on.
	if ([changesContent, receipt, removeReceipt].filter(Boolean).length !== 1)
		return mcpBusinessError(
			"Envía un solo tipo de cambio por llamada: content y visibility, un recibo, o removeReceipt=true.",
			"VALIDATION_ERROR",
		);
	if (receipt) {
		// Nobody downloads a file for a draft that this version cannot change.
		const found = await findExpenseDraft(actor, draftId);
		if (found.err) return storageError();
		if (!found.val) return draftFailure({ kind: "not_found" }, actor);
		const { draft } = found.val;
		if (draft.status !== "open") return draftFailure({ draft, kind: "closed" }, actor);
		if (draft.version !== version)
			return draftFailure({ draft, kind: "version_conflict" }, actor, true);
	}
	let file: Awaited<ReturnType<typeof acquireFile>> | undefined;
	try {
		file = receipt && (await acquireFile(receipt, receiptTypes));
	} catch {
		return mcpBusinessError(INVALID_RECEIPT, "INVALID_FILE");
	}
	const saved = file
		? await attachDraftReceipt(actor, draftId, version, file)
		: removeReceipt
			? await removeDraftReceipt(actor, draftId, version)
			: await saveDraftForActor(actor, draftId, content, version, undefined, visibility);
	if (saved.kind !== "updated") return draftFailure(saved, actor, Boolean(receipt));
	return draftResult(
		saved.draft.visibility === "household"
			? "Borrador actualizado. Lo ven todas las personas de la casa."
			: "Borrador actualizado. Solo lo ves tú.",
		saved.draft,
		actor,
	);
}

export async function discardExpenseDraftTool(
	{ draftId, version }: { draftId: string; version: number },
	actor: OAuthActor,
) {
	const denied = requireScopes(actor, DRAFT_WRITE_SCOPES);
	if (denied) return denied;
	const discarded = await discardDraftForActor(actor, draftId, version);
	return discarded.kind === "discarded"
		? mcpSuccess("Borrador descartado con su contenido y su recibo.", { discarded: true, draftId })
		: draftFailure(discarded, actor);
}

function possibleDuplicates(
	duplicates: PossibleDuplicate[],
	draftId: string,
	actor: OAuthActor,
): CallToolResult {
	const message = "Este gasto se parece a otros ya registrados, así que no se publicó.";
	const reviewUrl = expenseDraftReviewUrl(getOAuthOrigin(), actor.householdId, draftId);
	// The matches are other expenses, which draft permissions do not cover.
	const denied = requireScopes(actor, ["expenses:read"]);
	if (denied)
		return {
			...mcpBusinessError(
				`${message} Autoriza expenses:read para revisarlos, o revísalos en Depto con reviewUrl.`,
				"POSSIBLE_DUPLICATE",
				{ reviewUrl },
			),
			_meta: denied._meta,
		};
	return mcpBusinessError(
		`${message} Muestra las coincidencias al usuario. Solo si confirma que es otra compra, publica de nuevo con expenseId, reason y version de cada coincidencia en acknowledgedDuplicates.`,
		"POSSIBLE_DUPLICATE",
		{ duplicates, reviewUrl },
	);
}

export async function publishExpenseDraftTool(
	input: { acknowledgedDuplicates: AcknowledgedDuplicate[]; draftId: string; version: number },
	actor: OAuthActor,
) {
	const denied = requireScopes(actor, DRAFT_PUBLISH_SCOPES);
	if (denied) return denied;
	const { acknowledgedDuplicates, draftId, version } = input;
	const result = await publishDraftForActor(
		actor,
		draftId,
		version,
		undefined,
		acknowledgedDuplicates,
	);
	if (result.kind === "possible_duplicate")
		return possibleDuplicates(result.duplicates, draftId, actor);
	if (result.kind === "already_published") return alreadyPublished(result.expenseId);
	if (result.kind !== "published") return draftFailure(result, actor);
	const { expense, expenseId, notification, replayed } = result;
	return mcpSuccess(
		replayed ? "Este borrador ya estaba publicado." : "Borrador publicado como gasto.",
		{
			// Others may have corrected the expense since, so reading it needs its own permission.
			...(actor.scopes.has("expenses:read") ? { expense } : {}),
			expenseId,
			household: connectedHousehold(actor),
			...(notification ? { notification } : {}),
			replayed,
		},
	);
}

export async function listSplitPresetsTool(
	query: z.output<typeof PresetQuerySchema>,
	actor: OAuthActor,
) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const found = await readPresetCatalog(actor);
	if (found.err) return storageError();
	const { people, presets } = found.val;
	const names = participantNames(people);
	const { amountMinor, ...context } = query;
	const suggested = suggestSplitPreset(found.val, {
		// Absent facts match nothing, so a partial query only drops suggestions.
		expenseDate: "",
		kindId: "",
		name: "",
		paidByParticipantId: "",
		...context,
	});
	const allocate = (preset: (typeof presets)[number]) => {
		if (!amountMinor) return {};
		try {
			return { allocation: allocateSplitPreset(preset, amountMinor, people) };
		} catch (cause) {
			return { allocationError: cause instanceof Error ? cause.message : "Revisa la división." };
		}
	};
	return mcpSuccess(
		presets.length
			? "Divisiones guardadas de la casa. Muestra las partes antes de copiarlas."
			: "La casa no tiene divisiones guardadas.",
		{
			household: connectedHousehold(actor),
			presets: presets.map((preset) => ({
				...preset,
				...allocate(preset),
				available: unavailableMembers(preset, people).length === 0,
				members: preset.members.map(({ participantId, value }) => {
					const person = people.find((candidate) => candidate.id === participantId);
					return {
						active: person?.active ?? false,
						name: names.get(participantId) ?? "Persona no encontrada",
						participantId,
						value,
					};
				}),
			})),
			suggestion: suggested && { presetId: suggested.preset.id, reason: suggested.reason },
		},
	);
}
