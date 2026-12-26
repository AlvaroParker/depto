import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import {
	getSettlementSimulation,
	type SettlementOffer,
	type SettlementSimulation,
} from "@/lib/db/settlement-simulation";
import { INSUFFICIENT_BALANCE_CODE, SELECTION_UNAVAILABLE_CODE } from "@/lib/const/transfers";
import {
	getMonthlyStatement,
	InconsistentStatementCreditor,
	UnsupportedStatementCurrency,
} from "@/lib/db/monthly-statement";
import { readPreviewNotes, reportPurchaseNumbers } from "@/lib/db/report-notes";
import { listUnappliedTransfers } from "@/lib/db/transfers";
import { reviewActorTransfer } from "@/lib/services/transfers";
import type { OAuthActor } from "@/lib/types/actor";
import { santiagoDate } from "@/lib/util/calendar";
import { formatMoney } from "@/lib/util/format";
import { connectedHousehold, householdPageUrl, requireScope } from "./context";
import {
	type MonthlyStatementInputSchema,
	type ReimbursementPreviewInputSchema,
	ReimbursementPreviewSchema,
	SettlementPlanSchema,
	toMonthlyStatementDto,
} from "./report-schemas";
import { mcpBusinessError, mcpSuccess } from "./results";

/**
 * Read-only reports over the same services as the web app. Each one has its own permission. None
 * returns anything that could confirm a payment or accept an agreement.
 */

const unavailable = (message: string) => mcpBusinessError(message, "TEMPORARILY_UNAVAILABLE");
const CREDITOR_CONFLICT = {
	code: "CREDITOR_CONFLICT",
	message:
		"Hay una deuda en que no coincide quién pagó y quién debe recibir el dinero. Revisa el gasto antes de pagar.",
};

export async function previewReimbursementTool(
	input: z.output<typeof ReimbursementPreviewInputSchema>,
	actor: OAuthActor,
): Promise<CallToolResult> {
	const denied = requireScope(actor, "reimbursements:preview");
	if (denied) return denied;
	const retry = () => unavailable("No pudimos calcular el pago. Inténtalo nuevamente.");
	const result = await reviewActorTransfer(actor, input);
	if (result.err) return retry();
	const outcome = result.val;
	switch (outcome.kind) {
		case "not_found":
		case "self_target":
			return mcpBusinessError("Selecciona otra persona de la casa.", "INVALID_TARGET");
		case "unsupported_currency":
			return mcpBusinessError(
				UNSUPPORTED_PAYMENT_CURRENCY.message,
				UNSUPPORTED_PAYMENT_CURRENCY.code,
			);
		case "selection_unavailable":
			return mcpBusinessError(
				"Uno de los gastos elegidos no está disponible para este pago. Revisa la selección.",
				SELECTION_UNAVAILABLE_CODE,
			);
		case "insufficient_balance":
			return mcpBusinessError(
				outcome.availableMinor
					? `El monto supera lo pendiente${input.expenseIds ? " en los gastos elegidos" : " con esa persona"}: ${formatMoney(outcome.availableMinor)}.`
					: "No hay saldo disponible para este pago.",
				INSUFFICIENT_BALANCE_CODE,
				{ availableMinor: outcome.availableMinor },
			);
	}
	const { review } = outcome;
	const [numbers, notes] = await Promise.all([
		reportPurchaseNumbers(actor),
		readPreviewNotes(actor, input.paidToParticipantId),
	]);
	if (notes.err || numbers.err) return retry();
	if (!notes.val)
		return mcpBusinessError("Esta conexión ya no tiene acceso a la casa.", "FORBIDDEN");
	if (notes.val.conflict)
		return mcpBusinessError(CREDITOR_CONFLICT.message, CREDITOR_CONFLICT.code);
	const pendingPayment = Boolean(notes.val.pending);
	return mcpSuccess(
		[
			`Vista previa en ${actor.householdName}. No se registró ningún pago. Muestra qué gastos cubriría y cuánto quedaría pendiente.`,
			pendingPayment &&
				"Revisa el pago acordado en Simplificar deudas y confirma con el usuario que no lo hizo ya.",
		]
			.filter(Boolean)
			.join(" "),
		{
			household: connectedHousehold(actor),
			preview: ReimbursementPreviewSchema.parse({
				...review,
				...(pendingPayment && { hasPendingAgreementPayment: true }),
				allocations: review.lines.map((line) => ({
					...line,
					purchaseNumber: numbers.val.get(line.expenseId),
				})),
				similarTransfers: review.similar,
				unappliedMinor: review.unapplied?.amountMinor ?? 0,
			} satisfies z.input<typeof ReimbursementPreviewSchema>),
			reviewUrl: householdPageUrl(
				actor,
				`/transfers/new?${new URLSearchParams({ to: review.paidToParticipant.id })}`,
			),
		},
	);
}

type Pair = { debtorId: string; creditorId: string; amountMinor: number };

function sumPairs(lines: Pair[]) {
	const pairs = new Map<string, Pair>();
	for (const { debtorId, creditorId, amountMinor } of lines) {
		const key = JSON.stringify([debtorId, creditorId]);
		const value = pairs.get(key) ?? { debtorId, creditorId, amountMinor: 0 };
		value.amountMinor += amountMinor;
		if (!Number.isSafeInteger(value.amountMinor)) throw new RangeError("Unsafe total");
		pairs.set(key, value);
	}
	return [...pairs.values()];
}

/** Use exactly the web plan. No new netting, payment confirmation or consent tokens. */
function settlementPlan(
	simulation: SettlementSimulation,
	unapplied: { creditorId: string; debtorId: string; unappliedMinor: number }[],
	actor: OAuthActor,
) {
	const { names, debts, plan, memberSince, agreements } = simulation;
	const callerParticipantId = actor.participantId;
	const byShare = new Map(debts.map((d) => [d.shareId, d]));
	const callerUnapplied = sumPairs(
		unapplied.map(({ creditorId, debtorId, unappliedMinor }) => ({
			creditorId,
			debtorId,
			amountMinor: unappliedMinor,
		})),
	);
	const obligations = sumPairs(
		debts.map(({ creditorId, debtorId, remainingMinor }) => ({
			creditorId,
			debtorId,
			amountMinor: remainingMinor,
		})),
	);
	const ineligible = (d: Pair) => !memberSince.has(d.debtorId) || !memberSince.has(d.creditorId);
	const involved = new Set([callerParticipantId]);
	for (const { creditorId, debtorId } of [...obligations, ...callerUnapplied]) {
		involved.add(creditorId);
		involved.add(debtorId);
	}
	const name = (id: string) => names.get(id) ?? "Otra persona";
	function suggestion(path: SettlementOffer, kind: "offset" | "payment") {
		const lines = path.shareIds.map((id) => byShare.get(id)!);
		const people = [lines[0].debtorId, ...lines.map((d) => d.creditorId)];
		const payerId = kind === "payment" ? people[0] : null;
		const recipientId = kind === "payment" ? people.at(-1)! : null;
		const unused = callerUnapplied.find(
			(d) => d.debtorId === payerId && d.creditorId === recipientId,
		);
		const pending = agreements.find((a) => a.id === path.agreementId);
		const explanation = lines
			.map(({ debtorId, creditorId }) =>
				debtorId === callerParticipantId
					? `Debes a ${name(creditorId)}.`
					: creditorId === callerParticipantId
						? `${name(debtorId)} te debe.`
						: `${name(debtorId)} le debe a ${name(creditorId)}.`,
			)
			.join(" ");
		return {
			kind,
			payerId,
			recipientId,
			paymentMinor: payerId ? path.amountMinor : null,
			involvesCaller: people.includes(callerParticipantId),
			unusedTransferNotice: unused
				? payerId === callerParticipantId
					? `Ya le transferiste a ${name(unused.creditorId)} ${formatMoney(unused.amountMinor)} sin aplicar. Revisa ese pago antes de enviar más dinero.`
					: `${name(unused.debtorId)} ya te transfirió ${formatMoney(unused.amountMinor)} sin aplicar. Revisen ese pago antes de transferir otra vez.`
				: null,
			routes: [
				{
					amountMinor: path.amountMinor,
					people,
					explanation,
					requiresAgreementFrom: path.requiredAgreementParticipantIds,
					agreementStatus: pending
						? pending.approvedAt
							? ("awaiting_payment" as const)
							: ("awaiting_agreement" as const)
						: null,
					overlapsOpenAgreement: path.blocked === "open",
					obligations: lines.map((d) => ({
						...d,
						owedMinor: d.remainingMinor,
						amountMinor: path.amountMinor,
					})),
				},
			],
		};
	}
	const suggestions = (plan?.offsets ?? []).map((path) => suggestion(path, "offset"));
	const direct: Pair[] = [];
	for (const transfer of plan?.transfers ?? []) {
		for (const path of transfer.paths) {
			if (path.shareIds.length === 1)
				direct.push({
					debtorId: transfer.debtorId,
					creditorId: transfer.creditorId,
					amountMinor: path.amountMinor,
				});
			else suggestions.push(suggestion(path, "payment"));
		}
	}
	return SettlementPlanSchema.parse({
		callerParticipantId,
		callerUnapplied,
		obligations,
		suggestions,
		directAfterSuggestions: plan ? sumPairs(direct) : obligations.filter((d) => !ineligible(d)),
		excluded: obligations.filter(ineligible),
		people: [...involved].map((id) => ({ id, name: name(id) })),
	} satisfies z.input<typeof SettlementPlanSchema>);
}

export async function getSettlementPlanTool(actor: OAuthActor): Promise<CallToolResult> {
	const denied = requireScope(actor, "settlements:read");
	if (denied) return denied;
	const [simulation, unapplied] = await Promise.all([
		getSettlementSimulation(actor),
		listUnappliedTransfers(actor.householdId, actor.participantId),
	]);
	if (simulation.err || unapplied.err)
		return unavailable("No pudimos calcular las sugerencias. Inténtalo nuevamente.");
	if (!simulation.val)
		return mcpBusinessError("Esta conexión ya no tiene acceso a la casa.", "FORBIDDEN");
	const { problems } = simulation.val;
	if (problems.includes("creditor"))
		return mcpBusinessError(CREDITOR_CONFLICT.message, CREDITOR_CONFLICT.code);
	if (problems.includes("currency"))
		return mcpBusinessError(
			UNSUPPORTED_PAYMENT_CURRENCY.message,
			UNSUPPORTED_PAYMENT_CURRENCY.code,
		);
	const plan = settlementPlan(simulation.val, unapplied.val, actor);
	return mcpSuccess(
		`Deudas vigentes de ${actor.householdName}. ` +
			(problems.includes("membership")
				? "Hay deudas con personas que ya no participan. Como en la web, no se proponen acuerdos hasta resolverlas."
				: plan.suggestions.length
					? "Las sugerencias no cambian las deudas. Todos deben aceptar en Depto. Cada pago a otra persona necesita además una transferencia real confirmada por quien la envía."
					: "Hoy no hay nada que simplificar."),
		{
			household: connectedHousehold(actor),
			plan,
			reviewUrl: householdPageUrl(actor, "/settlements"),
		},
	);
}

export async function getMonthlyStatementTool(
	input: z.output<typeof MonthlyStatementInputSchema>,
	actor: OAuthActor,
): Promise<CallToolResult> {
	const denied = requireScope(actor, "statements:read");
	if (denied) return denied;
	const month = input.month ?? santiagoDate().slice(0, 7);
	const [result, numbers] = await Promise.all([
		getMonthlyStatement(actor, month),
		reportPurchaseNumbers(actor),
	]);
	if (numbers.err) return unavailable("No pudimos consultar las compras. Inténtalo nuevamente.");
	if (result.err && result.val.cause instanceof InconsistentStatementCreditor)
		return mcpBusinessError(CREDITOR_CONFLICT.message, CREDITOR_CONFLICT.code);
	if (result.err)
		return result.val.cause instanceof UnsupportedStatementCurrency
			? mcpBusinessError(
					"Hay gastos en otra moneda. Para no sumarlos como pesos chilenos, no calculamos este estado de cuenta. Pide a quien administra la casa que revise los registros originales.",
					UNSUPPORTED_PAYMENT_CURRENCY.code,
				)
			: unavailable("No pudimos calcular el estado de cuenta. Inténtalo nuevamente.");
	if (!result.val)
		return mcpBusinessError("Esta conexión ya no tiene acceso a la casa.", "FORBIDDEN");
	return mcpSuccess(
		`Estado de cuenta de ${month} en ${actor.householdName}, recalculado con los datos de hoy. Los acuerdos descuentan deudas, pero no son dinero pagado.`,
		{
			household: connectedHousehold(actor),
			reviewUrl: householdPageUrl(actor, `/statements?month=${month}`),
			statement: toMonthlyStatementDto(result.val, numbers.val),
		},
	);
}
