import {
	ExpenseUpdatePreviewSchema,
	mergeExpensePatch,
	SparseExpensePatchSchema,
} from "@/lib/types/expense-update";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { SETTLEMENT_LINKED_MESSAGE, isSettlementLinked } from "@/lib/const/settlements";
import { getMonthlyBudget } from "@/lib/db/monthly-budgets";
import { BudgetReadReport, type BudgetQuery } from "@/lib/types/monthly-budgets";
import { listExpenseKinds, findExpenseKindById } from "@/lib/db/expense-kinds";
import {
	canChangeOpenSplitFinancials,
	findExpenseForCalculation,
	previewExpenseUpdate,
	softDeleteExpense,
	UnavailableExpenseParticipant,
	updateExpense,
} from "@/lib/db/expenses";
import { getExpenseReport } from "@/lib/db/expense-reports";
import {
	getExpenseComparison,
	getExpenseTrends,
	getMySpendingReport,
} from "@/lib/db/spending-insights";
import {
	ExpenseComparisonInputSchema,
	ExpenseTrendsInputSchema,
	MySpendingInputSchema,
} from "@/lib/types/spending-insights";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import { detachExpenseReceipt, findExpenseReceipt } from "@/lib/db/receipts";
import { findSharePaymentProof, authorizeSharePaymentProofUpload } from "@/lib/db/expense-shares";
import { getBindings } from "@/lib/db/bindings";
import { BULK_PAYMENT_CHANGED_CODE } from "@/lib/const/bulk-payments";
import { REDIRECT_REVIEW_REQUIRED } from "@/lib/const/redirect-review";
import {
	PAYMENT_CHANGED,
	paymentReview,
	SHARE_AMOUNT_LOCKED_MESSAGE,
} from "@/lib/const/payment-proofs";
import {
	UNSUPPORTED_PAYMENT_CURRENCY,
	UNSUPPORTED_RESTORATION_CURRENCY,
} from "@/lib/const/currencies";
import { payAllActorDebt, previewActorBulkPayment } from "@/lib/services/bulk-payments";
import { bulkPaymentChangedMessage } from "@/lib/util/bulk-payments";
import { validatePaymentProofMetadata } from "@/lib/util/payment-proofs";
import { DebtInputSchema, ReportInputSchema } from "./schemas";
import { findActiveParticipants } from "@/lib/db/participants";
import { DRAFT_PUBLISH_SCOPES, DRAFT_READ_SCOPES, DRAFT_WRITE_SCOPES } from "@/lib/oauth/constants";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import {
	createIdempotentExpenseForActor,
	getExpenseForActor,
	listExpensesForActor,
} from "@/lib/services/expenses";
import {
	attachMcpReceipt,
	attachPaymentProofToShare,
	deletePaymentProofObjectIfUnreferenced,
} from "@/lib/services/files";
import {
	resolveReviewedShare,
	setActorPaymentStatus,
	updateActorOpenShareAmount,
} from "@/lib/services/reimbursements";
import { recordBillObservation } from "@/lib/db/bill-observations";
import { listBillReferences } from "@/lib/db/household-bills";
import type { OAuthActor } from "@/lib/types/actor";
import type { BillObservationInput } from "@/lib/types/bill-observations";
import type { HouseholdBillQuery } from "@/lib/types/household-bills";
import { ExpenseCreateInputSchema, ExpenseListQueryWithStateSchema } from "@/lib/types/expense";
import { mcpBusinessError, mcpSuccess, mcpValidationError } from "./results";
import {
	acquireFile,
	connectedHousehold,
	hasScopes,
	householdPageUrl,
	proofTypes,
	receiptTypes,
	requireScope,
} from "./context";
import { McpFileInputSchema } from "./files";

import { allocateReceipt, ItemizationInputSchema } from "@/lib/types/itemization";

import {
	DuplicateExpenseQuery,
	findDuplicateExpenses,
	rejectedByAmountCheck,
} from "@/lib/db/duplicate-expenses";

import { ExpenseItemQuery, searchExpenseItems } from "@/lib/db/expense-item-search";
import { getProductHistory } from "@/lib/db/product-history";
import { ProductHistoryQuery } from "@/lib/types/product-history";

import {
	lookupReimbursement,
	findReimbursementTarget,
	recordReimbursement,
	findExpensePaymentProof,
	findReimbursementProof,
} from "@/lib/db/reimbursements";
import { findTransferByKey } from "@/lib/db/transfer-history";
import { RecordReimbursementSchema } from "@/lib/types/reimbursement";
import { createBulkPaymentProofObjectKey } from "@/lib/util/payment-proofs";
import { SHARE_CHANGED_CODE } from "@/lib/const/payment-proofs";
import { formatMoney } from "@/lib/util/format";
import type { BulkPaymentPreview, BulkPaymentResponse } from "@/lib/types/bulk-payment";
import type { PaymentProofStorageMetadata } from "@/lib/types/payment-proof";

import { AGREED_EXPENSE_MESSAGE } from "@/lib/const/departures";
import {
	ExpenseHistoryQuery,
	getExpenseHistory,
	isExpenseActorForbidden,
} from "@/lib/db/expense-history";

import { restoreExpense } from "@/lib/db/restore-expense";

import {
	ExpectationInput,
	ExpectedExpenseQuery,
	configureExpectation,
	listExpectedExpenses,
} from "@/lib/db/expected-expenses";

const membershipEnded = () => mcpBusinessError("Ya no tienes acceso a esta casa.", "FORBIDDEN");

/** A storage error can arrive before or after commit. A fresh key could duplicate the purchase. */
function writeError(
	cause: unknown,
	action: string,
	advice = "Revisa el estado actual del gasto en Depto antes de volver a intentarlo.",
) {
	if (isExpenseActorForbidden(cause)) return membershipEnded();
	if (isSettlementLinked(cause)) return reimbursementError("settlement_linked");
	if (cause instanceof UnavailableExpenseParticipant || rejectedByAmountCheck(cause))
		return mcpBusinessError(
			"No se aplicó el cambio. Revisa las personas y los montos del gasto.",
			"VALIDATION_ERROR",
		);
	return mcpBusinessError(
		`No pudimos confirmar si ${action}. ${advice}`,
		"TEMPORARILY_UNAVAILABLE",
	);
}

function billsUrl(actor: OAuthActor, month?: string, section = "") {
	return householdPageUrl(actor, "/household/bills" + (month ? "?month=" + month : "") + section);
}

export async function listHouseholdBillsTool(input: HouseholdBillQuery, actor: OAuthActor) {
	const denied = requireScope(actor, "bills:read");
	if (denied) return denied;
	const result = await listBillReferences(actor, input);
	if (result.err)
		return mcpBusinessError(
			"No pudimos consultar las cuentas del mes. Inténtalo nuevamente.",
			"TEMPORARILY_UNAVAILABLE",
		);
	if (!result.val)
		return mcpBusinessError("Esta conexión ya no tiene acceso a la casa.", "FORBIDDEN");
	return mcpSuccess(
		"Cuentas configuradas para el mes. Los avisos enviados aparecen aquí solo cuando alguien de la casa los acepta.",
		{ ...result.val, reviewUrl: billsUrl(actor, result.val.month) },
	);
}

export async function recordBillObservationTool(input: BillObservationInput, actor: OAuthActor) {
	const denied = requireScope(actor, "bills:observe");
	if (denied) return denied;
	const result = await recordBillObservation(actor, input);
	if (result.err)
		return mcpBusinessError(
			"No pudimos guardar el aviso. Reintenta con la misma clave y versión.",
			"TEMPORARILY_UNAVAILABLE",
		);
	if (!result.val)
		return mcpBusinessError(
			"Revisa la conexión, la clave y la versión. Para corregir un aviso, aumenta su versión en uno.",
			"OBSERVATION_CONFLICT",
		);
	return mcpSuccess(
		result.val.replayed ? "Este aviso ya se recibió." : "Aviso enviado a Casa para revisión.",
		{ ...result.val, reviewUrl: billsUrl(actor, input.month, "#avisos") },
	);
}

function reimbursementError(kind: string) {
	const messages: Record<string, string> = {
		redirect_review_required: REDIRECT_REVIEW_REQUIRED.message,
		departure_agreed: AGREED_EXPENSE_MESSAGE,
		settlement_linked: SETTLEMENT_LINKED_MESSAGE,
		unsupported_currency: UNSUPPORTED_PAYMENT_CURRENCY.message,
		not_found: "No tienes una parte en ese gasto, o el gasto ya no existe.",
		payer_immutable: "La parte de quien pagó ya está saldada y no admite reembolsos.",
		forbidden: "Solo puedes cambiar tu propio reembolso.",
		zero_amount: "Una parte de $0 no admite pagos ni comprobantes.",
		not_open: "Este gasto no tiene división abierta; consulta su detalle antes de cambiar montos.",
		paid_locked: SHARE_AMOUNT_LOCKED_MESSAGE,
		changed:
			"No registramos ningún cambio. La parte, el pago o su comprobante cambiaron, o falta confirmar la versión actual. Consulta get_expense, confirma el destinatario, el monto y qué ocurrirá con el pago. Envía shareId, expectedRemainingMinor y paymentReview de esa versión.",
		amount_exceeds_total:
			"El monto supera el saldo disponible del gasto. Consulta el detalle y ajusta tu parte.",
	};
	return mcpBusinessError(
		messages[kind] ?? "No pudimos aplicar el cambio de reembolso.",
		kind === "changed" ? SHARE_CHANGED_CODE : kind.toUpperCase(),
	);
}

export async function getMonthlyBudgetTool(input: BudgetQuery, actor: OAuthActor) {
	const denied = requireScope(actor, "budgets:read");
	if (denied) return denied;
	const result = await getMonthlyBudget(actor, input);
	if (result.err)
		return mcpBusinessError(
			"No pudimos consultar el presupuesto. Inténtalo nuevamente.",
			"TEMPORARILY_UNAVAILABLE",
		);
	if (!result.val)
		return mcpBusinessError("Esta conexión ya no tiene acceso a la casa.", "FORBIDDEN");
	const report = BudgetReadReport.parse(result.val);
	return mcpSuccess(
		(report.totals.incomplete
			? `Proyección parcial de ${actor.householdName}. Revisa las cuentas con posibles coincidencias o datos pendientes.`
			: `Presupuesto mensual de ${actor.householdName} en CLP. Las proyecciones son estimaciones de consumo.`) +
			(report.otherCurrencyCount ? " Hay gastos en otra moneda sin incluir en los montos." : ""),
		{ household: connectedHousehold(actor), report },
	);
}

export async function configureExpenseExpectationTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const parsed = ExpectationInput.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const data = parsed.data;
	if (data.endMonth && data.endMonth < data.startMonth)
		return mcpBusinessError("El fin debe ser igual o posterior al inicio.", "VALIDATION_ERROR");
	if (!data.kindId && !data.merchantName && !data.expenseName)
		return mcpBusinessError(
			"Define al menos una categoría, comercio o nombre de gasto.",
			"VALIDATION_ERROR",
		);
	const result = await configureExpectation(actor.householdId, data, actor.userId);
	if (result.err) return mcpBusinessError("No pudimos guardar la regla.");
	if (!result.val)
		return mcpBusinessError("Revisa los IDs de categoría y pagador.", "VALIDATION_ERROR");
	return mcpSuccess("Regla de gasto esperado guardada.", { expectation: data });
}

export async function listExpectedExpensesTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpectedExpenseQuery.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await listExpectedExpenses(actor.householdId, parsed.data);
	return result.err
		? mcpBusinessError("No pudimos consultar los gastos esperados.")
		: mcpSuccess(
				"Cuentas previstas según las reglas configuradas y los gastos activos registrados.",
				result.val,
			);
}

export async function getExpenseReferenceData(actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const [participants, categories] = await Promise.all([
		findActiveParticipants(actor.householdId),
		listExpenseKinds(actor.householdId),
	]);
	if (participants.err || categories.err)
		return mcpBusinessError("No pudimos cargar los datos de referencia.");
	const canWriteExpenses = actor.scopes.has("expenses:write");
	return mcpSuccess(`Datos de referencia de ${actor.householdName}.`, {
		callerParticipant: participants.val.find(({ id }) => id === actor.participantId) ?? null,
		capabilities: {
			canReadExpenses: actor.scopes.has("expenses:read"),
			canWriteExpenses,
			canWriteReimbursements: actor.scopes.has("reimbursements:write"),
			canRecalculateOpenSplits: canWriteExpenses && canChangeOpenSplitFinancials(actor),
			canReadDrafts: hasScopes(actor, DRAFT_READ_SCOPES),
			canWriteDrafts: hasScopes(actor, DRAFT_WRITE_SCOPES),
			canPublishDrafts: hasScopes(actor, DRAFT_PUBLISH_SCOPES),
		},
		categories: categories.val,
		household: connectedHousehold(actor),
		householdRole: actor.householdRole,
		currencies: ["CLP"],
		fileLimits: {
			maxBytes: 10_485_760,
			proofTypes: ["image/jpeg", "image/png", "image/webp"],
			receiptTypes: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
		},
		participants: participants.val,
		splitModes: ["equal", "custom", "open"],
	});
}

export async function getMyBalance(actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const result = await getDashboardSummary({
		currentParticipantId: actor.participantId,
		householdId: actor.householdId,
	});
	if (result.err) return mcpBusinessError("No pudimos calcular tu saldo.");
	return mcpSuccess(`Tu saldo en ${actor.householdName} está actualizado.`, {
		balance: result.val,
		household: connectedHousehold(actor),
	});
}

export async function listExpenseTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpenseListQueryWithStateSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await listExpensesForActor(parsed.data, actor);
	if (result.err) return mcpBusinessError("No pudimos listar los gastos.");
	return mcpSuccess(`Encontramos ${result.val.total} gastos.`, { page: result.val });
}

export async function getExpenseHistoryTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpenseHistoryQuery.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await getExpenseHistory(
		actor.householdId,
		parsed.data,
		undefined,
		actor.participantId,
	);
	if (result.err) return mcpBusinessError("No pudimos obtener el historial.");
	if (!result.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	return mcpSuccess("Historial del gasto, del cambio más reciente al más antiguo.", result.val);
}

export async function getExpenseTool(expenseId: string, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const result = await getExpenseForActor(expenseId, actor);
	if (result.err) return mcpBusinessError("No pudimos cargar el gasto.");
	if (!result.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	const shares = result.val.shares.map((share) =>
		share.participant.id === actor.participantId && share.paymentEffect
			? { ...share, paymentReview: paymentReview(share) }
			: share,
	);
	return mcpSuccess(`Detalle de ${result.val.name}.`, { expense: { ...result.val, shares } });
}

export async function searchExpenseItemsTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpenseItemQuery.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	if (parsed.data.dateFrom && parsed.data.dateTo && parsed.data.dateFrom > parsed.data.dateTo)
		return mcpBusinessError(
			"La fecha final debe ser posterior o igual a la inicial.",
			"VALIDATION_ERROR",
		);
	const result = await searchExpenseItems(actor.householdId, parsed.data);
	return result.err
		? mcpBusinessError("No pudimos buscar las líneas.")
		: mcpSuccess("Líneas de recibos registradas.", result.val);
}

export async function getProductHistoryTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ProductHistoryQuery.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await getProductHistory(actor.householdId, parsed.data);
	if (result.err) return mcpBusinessError("No pudimos consultar el historial de productos.");
	const report = result.val;
	const notes = [
		report.results.length
			? "Precios históricos en CLP. El neto incluye la oferta del producto y excluye el descuento global."
			: "Sin resultados en esta página.",
		"Cada gasto cuenta una vez. Las líneas sin cantidad o con neto cero carecen de precio calculado.",
		report.matchNames &&
			"Las coincidencias por nombre son sugerencias. Un RUT puede agrupar varias sucursales.",
		report.truncated && "Historial parcial. Acota las fechas para consultar compras anteriores.",
	];
	return mcpSuccess(notes.filter(Boolean).join(" "), report);
}

export async function findDuplicateExpensesTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = DuplicateExpenseQuery.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const query = parsed.data;
	if (
		!(query.merchantRut && query.receiptType && query.folio) &&
		!(query.expenseDate && query.amountMinor)
	)
		return mcpBusinessError("Envía RUT, tipo y folio, o fecha y total.", "VALIDATION_ERROR");
	const result = await findDuplicateExpenses(actor.householdId, query);
	return result.err
		? mcpBusinessError("No pudimos buscar coincidencias.")
		: mcpSuccess("Posibles duplicados, ordenados por evidencia.", result.val);
}

export async function previewExpenseSplitTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ItemizationInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	try {
		const split = allocateReceipt(parsed.data);
		const participants = await findActiveParticipants(actor.householdId);
		if (participants.err) return mcpBusinessError("No pudimos cargar los participantes.");
		const available = new Set(participants.val.map((p) => p.id));
		if (split.shareAllocations.some((a) => !available.has(a.participantId)))
			return mcpBusinessError("Hay participantes no disponibles.", "VALIDATION_ERROR");
		return mcpSuccess("División del recibo en pesos.", split);
	} catch (cause) {
		return mcpBusinessError(
			cause instanceof Error ? cause.message : "División inválida.",
			"VALIDATION_ERROR",
		);
	}
}

export async function createExpenseTool(input: Record<string, unknown>, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const idempotencyKey =
		typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
	if (!idempotencyKey || idempotencyKey.length > 128) {
		return mcpBusinessError("Debes enviar una clave de idempotencia válida.", "VALIDATION_ERROR");
	}
	const expenseInput = { ...input };
	delete expenseInput.idempotencyKey;
	delete expenseInput.receipt;
	const parsed = ExpenseCreateInputSchema.safeParse(expenseInput);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const requestHash = await sha256Base64Url(JSON.stringify(parsed.data));
	const created = await createIdempotentExpenseForActor(parsed.data, actor, {
		idempotencyKey,
		requestHash,
		toolName: "create_expense",
	});
	if (created.kind === "conflict") {
		return mcpBusinessError("La clave de idempotencia ya se usó con otros datos.", "CONFLICT");
	}
	if (created.kind === "in_progress") {
		return mcpBusinessError("Ya hay una creación en curso con esta clave.", "IN_PROGRESS");
	}
	if (created.kind === "invalid_kind") {
		return mcpBusinessError("La categoría no es válida.", "VALIDATION_ERROR");
	}
	if (created.kind === "invalid_payment") {
		return mcpBusinessError(created.message, "VALIDATION_ERROR", {
			issues: [{ path: "initialPaidParticipantIds", message: created.message }],
		});
	}
	if (created.kind === "deleted")
		return mcpBusinessError(
			"El gasto se creó y después se eliminó. Revisa el historial antes de registrarlo otra vez.",
			"EXPENSE_DELETED",
		);
	if (created.kind === "storage_error")
		return writeError(
			created.cause,
			"se creó el gasto",
			"Reintenta con la misma clave de idempotencia y los mismos datos para evitar duplicarlo.",
		);
	let warning: string | undefined;
	let expense = created.expense;
	if ((input.receipt || input.receiptInline) && !expense.hasReceipt) {
		const receipt = McpFileInputSchema.safeParse(input.receipt ?? input.receiptInline);
		if (!receipt.success) {
			warning = "El gasto se creó, pero el descriptor del recibo no era válido.";
		} else {
			try {
				const file = await acquireFile(receipt.data, receiptTypes);
				const outcome = await attachMcpReceipt(actor, created.expense.id, file, true);
				if (outcome === "unconfirmed") {
					warning =
						"El gasto se creó, pero no pudimos confirmar el recibo. Revisa el archivo en Depto antes de volver a adjuntarlo. Si repites la creación, usa la misma clave.";
				} else if (outcome === "failed") {
					warning = "El gasto se creó, pero no pudimos adjuntar el recibo.";
				} else {
					const refreshed = await getExpenseForActor(expense.id, actor);
					if (refreshed.ok && refreshed.val) expense = refreshed.val;
					else
						warning =
							"Recibo adjuntado. Consulta el gasto nuevamente para ver sus datos actualizados.";
				}
			} catch {
				warning =
					"El gasto se creó sin recibo. Reintenta con la misma clave y un archivo válido de hasta 10 MB.";
			}
		}
	}
	return mcpSuccess(warning ?? "Gasto creado correctamente.", {
		expense,
		...(created.kind === "created" ? { notification: created.notification } : {}),
		replayed: created.kind === "replayed",
		...(warning ? { warning } : {}),
	});
}

export async function markMyPaymentPaidWithProofTool(
	expenseId: string,
	proof: unknown,
	actor: OAuthActor,
	expectedRemainingMinor?: number,
	reviewedShareId?: string,
	review?: string,
) {
	const denied = requireScope(actor, "reimbursements:write");
	if (denied) return denied;
	const parsed = McpFileInputSchema.safeParse(proof);
	if (!parsed.success)
		return mcpBusinessError("El descriptor del comprobante no es válido.", "VALIDATION_ERROR");
	const reviewed = await resolveReviewedShare(
		expenseId,
		actor,
		reviewedShareId,
		review,
		undefined,
		expectedRemainingMinor,
	);
	if (reviewed.err) return mcpBusinessError("No pudimos cargar tu reembolso.");
	if (reviewed.val.kind !== "current") return reimbursementError(reviewed.val.kind);
	const shareId = reviewed.val.share.id;
	const access = await authorizeSharePaymentProofUpload(actor.householdId, shareId, {
		id: actor.userId,
		participantId: actor.participantId,
	});
	if (access.err) return mcpBusinessError("No pudimos validar tu reembolso.");
	if (access.val.kind !== "allowed") return reimbursementError(access.val.kind);
	if (paymentReview(access.val.target.share) !== paymentReview(reviewed.val.share))
		return mcpBusinessError(PAYMENT_CHANGED.message, PAYMENT_CHANGED.code);
	try {
		const file = await acquireFile(parsed.data, proofTypes);
		const attached = await attachPaymentProofToShare(
			access.val.target,
			file,
			actor,
			expectedRemainingMinor,
		);
		if (attached.kind === "forbidden") return membershipEnded();
		if (attached.kind === "failed")
			return mcpBusinessError("No pudimos adjuntar el comprobante.", "INVALID_TRANSITION");
		if (attached.kind === "changed")
			return mcpBusinessError(PAYMENT_CHANGED.message, PAYMENT_CHANGED.code);
		if (attached.kind === "unconfirmed")
			return mcpBusinessError(
				"No pudimos confirmar si se guardaron el pago y su comprobante. Revisa el gasto y el archivo en Depto antes de volver a intentarlo.",
				"TEMPORARILY_UNAVAILABLE",
			);
		if (attached.kind === "unsupported_currency" || attached.kind === "redirect_review_required")
			return reimbursementError(attached.kind);
		return mcpSuccess("Pago marcado y comprobante adjuntado.", { share: attached.share });
	} catch {
		return mcpBusinessError(
			"No pudimos leer el comprobante. Usa una imagen JPG, PNG o WebP de hasta 10 MB e inténtalo nuevamente.",
			"VALIDATION_ERROR",
		);
	}
}

export async function setMyPaymentStatusTool(
	expenseId: string,
	status: "paid" | "pending",
	actor: OAuthActor,
	expectedRemainingMinor?: number,
	reviewedShareId?: string,
	review?: string,
) {
	const denied = requireScope(actor, "reimbursements:write");
	if (denied) return denied;
	const result = await setActorPaymentStatus(
		expenseId,
		status,
		actor,
		expectedRemainingMinor,
		reviewedShareId,
		review,
	);
	if (result.err) return writeError(result.val.cause, "se actualizó el reembolso");
	if (!result.val || !("kind" in result.val) || result.val.kind !== "updated") {
		return reimbursementError(result.val && "kind" in result.val ? result.val.kind : "not_found");
	}
	return mcpSuccess("Estado de pago actualizado.", { share: result.val.share });
}

export async function updateMyOpenShareAmountTool(
	expenseId: string,
	amountMinor: number,
	actor: OAuthActor,
) {
	const denied = requireScope(actor, "reimbursements:write");
	if (denied) return denied;
	const result = await updateActorOpenShareAmount(expenseId, amountMinor, actor);
	if (result.err) return writeError(result.val.cause, "se actualizó el monto");
	if (!result.val || !("kind" in result.val) || result.val.kind !== "updated") {
		return reimbursementError(result.val && "kind" in result.val ? result.val.kind : "not_found");
	}
	return mcpSuccess("Monto abierto actualizado.", { shares: result.val.shares });
}

export async function updateExpenseTool(
	expenseId: string,
	input: unknown,
	actor: OAuthActor,
	preview = false,
) {
	const denied = requireScope(actor, preview ? "expenses:read" : "expenses:write");
	if (denied) return denied;
	const patch = SparseExpensePatchSchema.safeParse(input);
	if (!patch.success) return mcpValidationError(patch.error);
	const existing = await findExpenseForCalculation(actor.householdId, expenseId);
	if (existing.err) return mcpBusinessError("No pudimos cargar el gasto.");
	if (!existing.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	const conflict = () =>
		mcpBusinessError(
			"El gasto cambió. Vuelve a consultar la previsualización.",
			"VERSION_CONFLICT",
		);
	if (
		patch.data.expectedVersion !== undefined &&
		patch.data.expectedVersion !== existing.val.version
	)
		return conflict();
	let parsed: ReturnType<typeof mergeExpensePatch>;
	try {
		parsed = mergeExpensePatch(existing.val, patch.data);
	} catch (cause) {
		return mcpBusinessError(
			cause instanceof Error ? cause.message : "Edición inválida.",
			"VALIDATION_ERROR",
		);
	}
	if (!parsed.success) return mcpValidationError(parsed.error);
	const kind = await findExpenseKindById(actor.householdId, parsed.data.kindId);
	if (kind.err) return mcpBusinessError("No pudimos validar la categoría.");
	if (!kind.val)
		return mcpBusinessError("La categoría no existe.", "VALIDATION_ERROR", {
			issues: [{ path: "kindId", message: "Consulta las categorías disponibles." }],
		});
	const openSplitRestriction =
		"Para recalcular una cuenta abierta, inicia sesión en Depto como administrador de la casa. Si tienes permiso para registrar reembolsos, puedes ajustar tu parte pendiente con update_my_open_share_amount.";
	if (preview) {
		const result = await previewExpenseUpdate(actor.householdId, existing.val, parsed.data, actor);
		if (result.err) return mcpBusinessError("No pudimos calcular el cambio.");
		if (result.val.kind === "settlement_linked") return reimbursementError(result.val.kind);
		if (result.val.kind === "unsupported_currency") return reimbursementError(result.val.kind);
		if (result.val.kind === "forbidden") return mcpBusinessError(openSplitRestriction, "FORBIDDEN");
		if (result.val.kind === "departure_agreed") return reimbursementError(result.val.kind);
		if (result.val.kind !== "preview")
			return mcpBusinessError("El cambio no está permitido.", result.val.kind.toUpperCase());
		return mcpSuccess("Impacto del cambio propuesto.", {
			preview: ExpenseUpdatePreviewSchema.parse(result.val),
		});
	}
	const result = await updateExpense(
		actor.householdId,
		expenseId,
		parsed.data,
		actor,
		undefined,
		undefined,
		existing.val.version,
	);
	if (result.err) return writeError(result.val.cause, "se actualizó el gasto");
	if (result.val.kind === "departure_agreed") return reimbursementError(result.val.kind);
	if (result.val.kind === "settlement_linked") return reimbursementError(result.val.kind);
	if (result.val.kind === "unsupported_currency") return reimbursementError(result.val.kind);
	if (result.val.kind === "not_found")
		return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	if (result.val.kind === "version_conflict") return conflict();
	if (result.val.kind === "itemization_required")
		return mcpBusinessError(
			"Modifica las líneas del recibo para cambiar sus partes.",
			"ITEMIZATION_REQUIRED",
		);
	if (result.val.kind === "paid_reset_required")
		return mcpBusinessError(
			"Confirma cómo cambian los pagos antes de enviar resetPaidReimbursements=true.",
			"PAID_RESET_REQUIRED",
		);
	if (result.val.kind === "forbidden") return mcpBusinessError(openSplitRestriction, "FORBIDDEN");
	return mcpSuccess("Gasto actualizado.", { expense: result.val.expense });
}

export async function restoreExpenseTool(
	expenseId: string,
	previewOnly: boolean,
	actor: OAuthActor,
) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const result = await restoreExpense(actor.householdId, expenseId, actor.userId, previewOnly);
	if (result.err)
		return previewOnly
			? mcpBusinessError(
					"No pudimos calcular el impacto de la restauración.",
					"TEMPORARILY_UNAVAILABLE",
				)
			: writeError(result.val.cause, "se restauró el gasto");
	if (!result.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	if (result.val.status === "unsupported_currency")
		return mcpBusinessError(
			UNSUPPORTED_RESTORATION_CURRENCY.message,
			UNSUPPORTED_RESTORATION_CURRENCY.code,
		);
	const messages = {
		already_active: "El gasto ya estaba activo.",
		preview: "Impacto previsto al restaurar.",
		restored: "Gasto restaurado con sus pagos y comprobantes.",
	};
	const inactive = result.val.balanceImpact.inactiveParticipantIds.length
		? " Incluye participantes desactivados; sus deudas vuelven a contar en los saldos."
		: "";
	return mcpSuccess(messages[result.val.status as keyof typeof messages] + inactive, result.val);
}

export async function deleteExpenseTool(
	expenseId: string,
	actor: OAuthActor,
	version?: number,
	payments?: "credit" | "cancel",
) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const result = await softDeleteExpense(
		actor.householdId,
		expenseId,
		actor.userId,
		undefined,
		undefined,
		version,
		payments,
	);
	if (result.err) return writeError(result.val.cause, "se eliminó el gasto");
	if (result.val.kind === "departure_agreed") return reimbursementError(result.val.kind);
	if (result.val.kind === "settlement_linked") return reimbursementError(result.val.kind);
	if (result.val.kind === "payment_choice_required")
		return mcpBusinessError(
			"Consulta la versión actual del gasto y confirma si se conserva el saldo a favor o se anula.",
			"PAYMENT_CHOICE_REQUIRED",
		);
	if (result.val.kind === "version_conflict")
		return mcpBusinessError("El gasto cambió. Vuelve a revisar sus pagos.", "VERSION_CONFLICT");
	if (result.val.kind === "unsupported_currency") return reimbursementError(result.val.kind);
	if (result.val.kind !== "deleted")
		return mcpBusinessError("No encontramos ese gasto activo.", "NOT_FOUND");
	return mcpSuccess("Gasto eliminado de los saldos; se conserva su historial.", {
		expenseId,
		deleted: true,
	});
}

export async function attachReceiptTool(expenseId: string, input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const file = McpFileInputSchema.safeParse(input);
	if (!file.success) return mcpValidationError(file.error);
	const existing = await getExpenseForActor(expenseId, actor);
	if (existing.err) return mcpBusinessError("No pudimos cargar el gasto.");
	if (!existing.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	try {
		const outcome = await attachMcpReceipt(
			actor,
			expenseId,
			await acquireFile(file.data, receiptTypes),
		);
		if (outcome === "unconfirmed")
			return mcpBusinessError(
				"No pudimos confirmar si se guardó el recibo. Revisa el archivo del gasto en Depto antes de reemplazarlo.",
				"TEMPORARILY_UNAVAILABLE",
			);
		if (outcome === "failed") return mcpBusinessError("No pudimos guardar el recibo.");
	} catch {
		return mcpBusinessError(
			"No pudimos leer el recibo. Adjunta JPG, PNG, WebP o PDF de hasta 10 MB.",
			"INVALID_FILE",
		);
	}
	const updated = await getExpenseForActor(expenseId, actor);
	if (updated.err || !updated.val)
		return mcpBusinessError("Recibo guardado; consulta nuevamente el gasto.");
	return mcpSuccess("Recibo adjuntado.", { expense: updated.val });
}

export async function removeReceiptTool(expenseId: string, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:write");
	if (denied) return denied;
	const detached = await detachExpenseReceipt(actor, expenseId);
	if (detached.err) return writeError(detached.val.cause, "se quitó el recibo");
	if (!detached.val.found) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	if (detached.val.objectKey)
		await getBindings()
			.RECEIPTS.delete(detached.val.objectKey)
			.catch(() => undefined);
	return mcpSuccess("Recibo retirado del gasto.", { expenseId, removed: true });
}

export async function readExpenseFileTool(
	input: {
		expenseId: string;
		kind: "receipt" | "payment_proof" | "reimbursement_proof";
		shareId?: string;
		proofId?: number;
		reimbursementId?: string;
	},
	actor: OAuthActor,
) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const expense = await getExpenseForActor(input.expenseId, actor);
	if (expense.err) return mcpBusinessError("No pudimos cargar el gasto.");
	if (!expense.val) return mcpBusinessError("No encontramos ese gasto.", "NOT_FOUND");
	if (
		input.kind === "payment_proof" &&
		input.proofId === undefined &&
		!expense.val.shares.some((share) => share.id === input.shareId)
	)
		return mcpBusinessError(
			"Selecciona una parte de este gasto mediante shareId, o un comprobante anterior mediante proofId.",
			"VALIDATION_ERROR",
		);
	if (input.kind === "reimbursement_proof" && !input.reimbursementId)
		return mcpBusinessError("Selecciona el ID del reembolso.", "VALIDATION_ERROR");
	const file =
		input.kind === "reimbursement_proof"
			? await findReimbursementProof(actor, input.expenseId, input.reimbursementId!)
			: input.kind === "receipt"
				? await findExpenseReceipt(actor.householdId, input.expenseId)
				: input.proofId !== undefined
					? await findExpensePaymentProof(actor, input.expenseId, input.proofId)
					: await findSharePaymentProof(actor, input.shareId!);
	if (file.err) return mcpBusinessError("No pudimos cargar el archivo.");
	if (!file.val)
		return mcpBusinessError(
			input.kind === "reimbursement_proof"
				? "El comprobante no está disponible. Solo quien envió o recibió la transferencia puede verlo."
				: "Este gasto o parte no tiene archivo.",
			"NOT_FOUND",
		);
	try {
		const object = await getBindings().RECEIPTS.get(file.val.objectKey);
		if (!object) return mcpBusinessError("El archivo no está disponible.", "NOT_FOUND");
		if (object.size > 10_485_760) {
			await object.body.cancel();
			return mcpBusinessError("El archivo supera el límite de 10 MB.", "INVALID_FILE");
		}
		const data = Buffer.from(await object.arrayBuffer()).toString("base64");
		const metadata = {
			filename: file.val.filename,
			contentType: file.val.contentType,
			sizeBytes: file.val.sizeBytes,
		};
		const result = mcpSuccess("Archivo privado obtenido.", { file: metadata });
		if (file.val.contentType.startsWith("image/"))
			result.content.push({ type: "image", data, mimeType: file.val.contentType });
		else
			result.content.push({
				type: "resource",
				resource: {
					uri: `depto://expenses/${encodeURIComponent(input.expenseId)}/receipt`,
					mimeType: file.val.contentType,
					blob: data,
				},
			});
		return result;
	} catch {
		return mcpBusinessError("No pudimos leer el archivo. Inténtalo nuevamente.");
	}
}

/**
 * A retry reports the original payment, so say when it no longer pays everything it did, or when
 * Depto cannot account for all of it.
 */
function alreadyRecordedMessage(
	payment: { heldMinor: number; unappliedMinor: number; voidedAt: string | null } & Partial<
		Pick<
			BulkPaymentResponse,
			"amountPaidMinor" | "evidence" | "recordedMinor" | "unsupportedCurrency"
		>
	>,
) {
	const { amountPaidMinor = 0, evidence, recordedMinor = 0, unsupportedCurrency } = payment;
	const since = payment.voidedAt
		? " Después se anuló."
		: payment.unappliedMinor > 0
			? " Este pago ya no cubre los mismos gastos."
			: "";
	const unknown =
		evidence === "reconstructed_unverified"
			? unsupportedCurrency
				? " Solo conservamos el registro de una parte. No sabemos qué pasó con el resto."
				: ` Se confirmó por ${formatMoney(amountPaidMinor)}, pero solo conservamos el registro de ${formatMoney(recordedMinor)}. No sabemos qué pasó con el resto.`
			: "";
	const currency = unsupportedCurrency
		? " Puede incluir gastos en otra moneda. No podemos confirmar el total en pesos."
		: "";
	const details = `${currency}${unknown}${since}`;
	return `Este pago ya estaba registrado.${details}${details ? " No registramos uno nuevo." : ""}`;
}

export async function recordReimbursementTool(input: unknown, proof: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "reimbursements:write");
	if (denied) return denied;
	const parsed = RecordReimbursementSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const data = parsed.data;
	if (actor.participantId === data.paidToParticipantId)
		return mcpBusinessError("Selecciona a otra persona.", "INVALID_TARGET");
	const file = proof === undefined ? null : McpFileInputSchema.safeParse(proof);
	if (file && !file.success) return mcpValidationError(file.error);
	const descriptor = file?.data;
	const hash = await sha256Base64Url(
		JSON.stringify({
			target: data.paidToParticipantId,
			amount: data.amountMinor,
			expenses: data.expenseIds ?? null,
			proof: descriptor && "file_id" in descriptor ? descriptor.file_id : (descriptor ?? null),
		}),
	);
	const existing = await lookupReimbursement(actor.householdId, actor.userId, data, hash);
	const conflict = async () => {
		// A key is unique to the user across houses. Only identify this debtor's transfer here.
		const recorded = await findTransferByKey(actor, data.idempotencyKey);
		const reason =
			recorded.ok && recorded.val
				? `Esta clave ya registró la transferencia ${recorded.val} con otros datos. Revisa el pago y su fecha en Depto.`
				: "La clave ya se usó con otros datos. Revisa el pago original en Depto.";
		return mcpBusinessError(`${reason} No cambies de clave para reintentarlo.`, "CONFLICT");
	};
	if (existing)
		return existing.kind === "conflict"
			? conflict()
			: mcpSuccess(alreadyRecordedMessage(existing.payment), {
					payment: existing.payment,
					replayed: true,
				});
	const confirmSeparate = () =>
		mcpBusinessError(
			"Revisa unappliedMinor en get_my_debt_breakdown para lo que debes a esta persona. Si el usuario confirma otra transferencia, repite con ese monto en confirmedUnappliedMinor y la misma clave.",
			"CONFIRMATION_REQUIRED",
		);
	const target = await findReimbursementTarget(actor, data.paidToParticipantId);
	if (target.err) return mcpBusinessError("No pudimos validar a la persona.");
	if (!target.val) return mcpBusinessError("Selecciona a otra persona.", "INVALID_TARGET");
	if (target.val.unsupported) return reimbursementError("unsupported_currency");
	if (target.val.unappliedMinor !== (data.confirmedUnappliedMinor ?? 0)) return confirmSeparate();
	let metadata: PaymentProofStorageMetadata | null = null;
	if (descriptor) {
		try {
			const acquired = await acquireFile(descriptor, proofTypes);
			const validated = validatePaymentProofMetadata({
				...acquired,
				sizeBytes: acquired.bytes.byteLength,
			});
			metadata = {
				...validated,
				objectKey: createBulkPaymentProofObjectKey(validated.contentType),
			};
			await getBindings().RECEIPTS.put(metadata.objectKey, acquired.bytes, {
				httpMetadata: { contentType: metadata.contentType },
			});
		} catch {
			if (metadata) await deletePaymentProofObjectIfUnreferenced(metadata.objectKey);
			return mcpBusinessError("No pudimos guardar el comprobante.", "INVALID_FILE");
		}
	}
	const result = await recordReimbursement(data, actor, hash, metadata).catch(async (cause) => {
		if (!isExpenseActorForbidden(cause)) return null;
		if (metadata) await deletePaymentProofObjectIfUnreferenced(metadata.objectKey);
		return { kind: "forbidden" } as const;
	});
	if (result?.kind === "forbidden") return membershipEnded();
	if (!result)
		return mcpBusinessError(
			"No pudimos confirmar si se registró el reembolso. Revisa el pago en Depto. Si vuelves a intentarlo, usa la misma clave y los mismos datos.",
			"TEMPORARILY_UNAVAILABLE",
		);
	// Only clean up after an answered refusal or a replay, checking for the winning payment first.
	if (metadata && (result.kind !== "recorded" || result.replayed))
		await deletePaymentProofObjectIfUnreferenced(metadata.objectKey);
	if (result.kind === "unsupported_currency" || result.kind === "redirect_review_required")
		return reimbursementError(result.kind);
	if (result.kind === "conflict") return conflict();
	if (result.kind === "confirmation_required") return confirmSeparate();
	if (result.kind === "insufficient_balance")
		return mcpBusinessError(
			"El monto supera la deuda pendiente o la selección contiene gastos que no puedes pagar.",
			"INSUFFICIENT_BALANCE",
		);
	return mcpSuccess(
		result.replayed ? alreadyRecordedMessage(result.payment) : "Reembolso registrado.",
		{
			payment: result.payment,
			replayed: result.replayed,
		},
	);
}

/** Recording this payment would leave that money unused, so it may be the same transfer. */
function unappliedMoneyWarning({ paidToParticipant, unapplied }: BulkPaymentPreview) {
	return unapplied
		? ` Ya hay ${formatMoney(unapplied.amountMinor)} transferidos a ${paidToParticipant.name}. Confirma con el usuario que se trata de otra transferencia.`
		: "";
}

const invalidPaymentTarget = () =>
	mcpBusinessError("Selecciona otra persona válida como destinatario.", "INVALID_TARGET");

export async function previewPayAllMyDebtTool(paidToParticipantId: string, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const result = await previewActorBulkPayment(paidToParticipantId, actor);
	if (result.err) return mcpBusinessError("No pudimos calcular el pago.");
	if (result.val.kind === "unsupported_currency") return reimbursementError(result.val.kind);
	if (result.val.kind !== "preview") return invalidPaymentTarget();
	const { preview } = result.val;
	return mcpSuccess(
		preview.confirmationToken
			? `Antes de confirmar el pago en ${actor.householdName}, revisa el destinatario, el total y los gastos.${unappliedMoneyWarning(preview)}`
			: `No tienes deuda pendiente con esa persona en ${actor.householdName}.`,
		{ household: connectedHousehold(actor), preview },
	);
}

export async function payAllMyDebtTool(
	input: {
		confirmationToken: string;
		paidToParticipantId: string;
		confirmedSeparateTransfer?: boolean;
	},
	proof: unknown,
	actor: OAuthActor,
) {
	const denied = requireScope(actor, "reimbursements:write");
	if (denied) return denied;
	const file = proof === undefined ? null : McpFileInputSchema.safeParse(proof);
	if (file && !file.success) return mcpValidationError(file.error);
	const descriptor = file?.data;
	const result = await payAllActorDebt(
		input.paidToParticipantId,
		input.confirmationToken,
		descriptor
			? async () => {
					const { bytes, ...acquired } = await acquireFile(descriptor, proofTypes);
					return {
						...validatePaymentProofMetadata({ ...acquired, sizeBytes: bytes.byteLength }),
						bytes,
					};
				}
			: null,
		actor,
		input.confirmedSeparateTransfer,
	);
	if (result.err && result.val.kind === "forbidden") return membershipEnded();
	if (result.err)
		return result.val.kind === "invalid_proof"
			? mcpBusinessError("No pudimos leer el comprobante de pago.", "INVALID_FILE")
			: mcpBusinessError(
					"No pudimos confirmar si se marcaron los pagos. Revisa el pago en Depto. Si reintentas, usa el mismo confirmationToken para no duplicarlo.",
					"TEMPORARILY_UNAVAILABLE",
				);
	if (result.val.kind === "confirmation_required")
		return mcpBusinessError(
			"Revisa los pagos anteriores en preview_pay_all_my_debt. Si el usuario confirma que es otra transferencia, repite con confirmedSeparateTransfer en true.",
			"CONFIRMATION_REQUIRED",
		);
	if (result.val.kind === "unsupported_currency" || result.val.kind === "redirect_review_required")
		return reimbursementError(result.val.kind);
	if (result.val.kind === "changed") {
		// Only include participant and balance information with read permission.
		const preview = actor.scopes.has("expenses:read") ? result.val.preview : undefined;
		return mcpBusinessError(
			`${bulkPaymentChangedMessage(preview)}${preview?.confirmationToken ? unappliedMoneyWarning(preview) : ""}`,
			BULK_PAYMENT_CHANGED_CODE,
			preview ? { household: connectedHousehold(actor), preview } : undefined,
		);
	}
	if (result.val.kind !== "paid") return invalidPaymentTarget();
	const { replayed, ...payment } = result.val.payment;
	return mcpSuccess(
		replayed
			? alreadyRecordedMessage(payment)
			: "Los gastos revisados fueron marcados como pagados.",
		{ payment, replayed },
	);
}

export async function getMyDebtBreakdownTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = DebtInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await findDebtBreakdown({
		...parsed.data,
		callerParticipantId: actor.participantId,
		householdId: actor.householdId,
	});
	if (result.err) return mcpBusinessError("No pudimos cargar los detalles de deuda.");
	return mcpSuccess(`Reembolsos pendientes en ${actor.householdName}.`, {
		debt: { ...result.val, page: parsed.data.page, pageSize: parsed.data.pageSize },
		household: connectedHousehold(actor),
	});
}

export async function getExpenseReportTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ReportInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const report = await getExpenseReport(actor.householdId, parsed.data);
	if (report.err) return mcpBusinessError("No pudimos calcular el informe.");
	return mcpSuccess(`Gastos de ${actor.householdName} por categoría y pagador.`, {
		household: connectedHousehold(actor),
		report: report.val,
	});
}

export async function getExpenseComparisonTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpenseComparisonInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await getExpenseComparison(actor.householdId, parsed.data);
	if (result.err) return mcpBusinessError("No pudimos comparar los gastos.");
	return mcpSuccess(`Comparación de gastos de ${actor.householdName} entre ambos períodos.`, {
		household: connectedHousehold(actor),
		comparison: result.val,
	});
}

export async function getExpenseTrendsTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = ExpenseTrendsInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await getExpenseTrends(actor.householdId, parsed.data);
	if (result.err) return mcpBusinessError("No pudimos calcular la evolución de gastos.");
	return mcpSuccess(
		`Evolución mensual de gastos de ${actor.householdName}. Los meses sin registros suman cero.`,
		{
			household: connectedHousehold(actor),
			trends: result.val,
		},
	);
}

export async function getMySpendingReportTool(input: unknown, actor: OAuthActor) {
	const denied = requireScope(actor, "expenses:read");
	if (denied) return denied;
	const parsed = MySpendingInputSchema.safeParse(input);
	if (!parsed.success) return mcpValidationError(parsed.error);
	const result = await getMySpendingReport(actor.householdId, parsed.data, actor.participantId);
	if (result.err) return mcpBusinessError("No pudimos calcular tu informe de gastos.");
	return mcpSuccess(
		`Tus partes y pagos en ${actor.householdName} para los gastos del período. Los reembolsos reflejan su estado actual, aunque se hayan pagado después.`,
		{ household: connectedHousehold(actor), report: result.val },
	);
}
