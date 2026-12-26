import type { z } from "zod";
import type { ExpenseHistoryEvent } from "@/lib/db/expense-history";
import type { HistoryChange, HistoryEntry, HistoryEntryKind } from "@/lib/types/expense-history";
import { ProductSchema } from "@/lib/types/product";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { describeProduct } from "@/lib/util/product-measure";

type Event = z.infer<typeof ExpenseHistoryEvent>;
type Snapshot = Event["before"];

/** Names for the IDs that the audit trail stores. */
export interface HistoryNames {
	actors: ReadonlyMap<string, string>;
	kinds: ReadonlyMap<string, string>;
	participants: ReadonlyMap<string, string>;
	/** Share ID to participant ID, including shares that a correction replaced. */
	shares: ReadonlyMap<string, string>;
	transfers: ReadonlyMap<string, { creditorId: string; debtorId: string }>;
}

const UNKNOWN_PERSON = "Persona sin identificar";
const SPLIT_MODES: Record<string, string> = {
	custom: "Montos específicos",
	equal: "Partes iguales",
	open: "Cuenta abierta",
};

function text(snapshot: Snapshot, key: string): string | null {
	const value = snapshot?.[key];
	return typeof value === "string" && value ? value : null;
}

function amount(snapshot: Snapshot, key: string): number {
	const value = snapshot?.[key];
	return typeof value === "number" ? value : 0;
}

/** Settlements name the exact share event, even if another action has the same actor and time. */
export function isSameOperation(a: Event, b: Event): boolean {
	if (a.at !== b.at || a.actorUserId !== b.actorUserId) return false;
	const id = text(a.after, "settlementId");
	if (id !== text(b.after, "settlementId")) return false;
	return !id || (a.after?.shareEventId ?? a.eventId) === (b.after?.shareEventId ?? b.eventId);
}

export function buildHistoryEntries(
	events: Event[],
	names: HistoryNames,
	currency: string,
): HistoryEntry[] {
	const operations: Event[][] = [];
	for (const event of events) {
		const current = operations.at(-1);
		// Events arrive newest first; inside an operation they read in the order they happened.
		if (current && isSameOperation(current[0], event)) current.unshift(event);
		else operations.push([event]);
	}
	return operations.map((operation) => buildEntry(operation, names, currency));
}

function buildEntry(events: Event[], names: HistoryNames, currency: string): HistoryEntry {
	const money = (minor: number) => formatMoney(minor, currency);
	const person = (id: string | null) => (id && names.participants.get(id)) || UNKNOWN_PERSON;
	const base = {
		actorName: names.actors.get(events[0].actorUserId ?? "") ?? events[0].actorName,
		at: events[0].at,
		id: events[0].eventId,
		items: [],
	};
	const decision = events.find(
		({ action }) => action === "settlement_applied" || action === "settlement_reversed",
	);
	const share = events.find(
		({ action, after }) => action === "share_updated" && text(after, "settlementId"),
	);
	if (decision || share) {
		// The paid status includes noncash coverage. Read the recorded balances, including any
		// money transferred between the original agreement and its reversal.
		const reversed = decision?.action === "settlement_reversed" || share?.after?.reversed === true;
		const redirect = (decision ?? share)?.after?.redirect === true;
		const minor = decision?.after?.amountMinor;
		const movement = reversed ? "aumentó" : "bajó";
		const changes: HistoryChange[] = [];
		const before = share?.before?.remainingMinor;
		const after = share?.after?.remainingMinor;
		if (share && typeof before === "number" && typeof after === "number") {
			const debtor = person(text(share.after, "participantId"));
			const creditor = person(text(share.after, "paidToParticipantId"));
			changes.push({
				label: `Deuda de ${debtor} con ${creditor}`,
				before: money(before),
				after: money(after),
			});
		}
		return {
			...base,
			changes,
			kind: "settlement",
			title: redirect
				? reversed
					? "Acuerdo de pago deshecho"
					: "Pago por acuerdo aplicado"
				: reversed
					? "Compensación deshecha"
					: "Compensación aplicada",
			note: redirect
				? reversed
					? "La deuda volvió a aumentar. Se conserva el registro de la transferencia."
					: "Un solo pago entre las personas indicadas en el acuerdo redujo varias deudas."
				: typeof minor === "number"
					? `La deuda ${movement} en ${money(minor)}. No hubo transferencia.`
					: "No hubo transferencia de dinero.",
		};
	}
	const { kind, title } = describeOperation(events);
	const entry: HistoryEntry = { ...base, changes: [], kind, title };
	const shares = new Map<string, { after: Snapshot; before: Snapshot }>();
	const reversedByShare = new Map<string, number>();
	const payments: HistoryChange[] = [];
	const correctedPayments = new Map<string, number>();
	const proofs: HistoryChange[] = [];

	for (const event of events) {
		const { after, before } = event;
		const latest = after ?? before;
		switch (event.action) {
			case "created_before_tracking":
				entry.note =
					"El historial de cambios empezó después de este registro. Lo que haya ocurrido antes no aparece aquí.";
				break;
			case "created":
			case "expense_updated":
				entry.changes.push(...describeFields(before, after, person, names, money));
				break;
			case "participant_added":
			case "participant_removed":
			case "share_updated": {
				// A correction replaces the share row, so its old and new values come in two events.
				const participantId = text(latest, "participantId") ?? "";
				const earlier = shares.get(participantId);
				shares.set(participantId, { after, before: earlier ? earlier.before : before });
				break;
			}
			case "reimbursement_recorded":
			case "reimbursement_reversed": {
				const paymentId = text(latest, "reimbursementId") ?? "";
				const transfer = names.transfers.get(paymentId);
				const paid = money(amount(latest, "amountMinor"));
				const reversed = event.action === "reimbursement_reversed";
				if (reversed) {
					const shareId = text(latest, "shareId") ?? "";
					reversedByShare.set(
						shareId,
						(reversedByShare.get(shareId) ?? 0) + amount(latest, "amountMinor"),
					);
				}
				// Replacing the share can reverse and restore the same money in one
				// edit. Only the difference is a change to the payment.
				if (kind === "corrected") {
					correctedPayments.set(
						paymentId,
						(correctedPayments.get(paymentId) ?? 0) +
							(reversed ? -1 : 1) * amount(latest, "amountMinor"),
					);
					break;
				}
				payments.push({
					after: !reversed
						? paid
						: text(latest, "decision") === "archive"
							? "Pago archivado"
							: text(latest, "decision") === "cancel"
								? "Monto anulado"
								: text(latest, "decision") === "credit"
									? "Saldo a favor"
									: text(latest, "releaseReason") === "voided"
										? "Transferencia anulada"
										: "Dinero liberado",
					before: reversed ? paid : null,
					label: `Pago de ${person(transfer?.debtorId ?? null)} a ${person(transfer?.creditorId ?? null)}`,
				});
				break;
			}
			case "proof_added":
			case "proof_removed":
			case "proof_replaced":
				proofs.push({
					after: text(after, "filename") ?? "Quitado",
					before: text(before, "filename"),
					label: `Comprobante de pago de ${person(names.shares.get(text(latest, "shareId") ?? "") ?? null)}`,
				});
				break;
			case "item_updated":
				entry.items.push(describeItemChange(before, after, person, money));
				break;
		}
	}

	for (const [participantId, { after, before }] of shares) {
		const total = (share: Snapshot) => money(amount(share, "shareAmountMinor"));
		const nextState = after && describeShareState(after, person, money);
		const previousState = before && describeShareState(before, person, money);
		const sameCreditor = text(before, "paidToParticipantId") === text(after, "paidToParticipantId");
		const sameState = sameCreditor && nextState === previousState;
		if (before && after && sameState && total(before) === total(after)) continue;
		const next = after ? `${total(after)}, ${nextState}` : "Ya no participa";
		let previous = kind === "registered" ? null : "No participaba";
		// When only the amount changed, the new value already says who is owed.
		if (before) previous = sameState ? total(before) : `${total(before)}, ${previousState}`;
		// Before the ledger, a manual payment could be reversed without a transfer event.
		const reverted =
			amount(before, "reimbursedMinor") -
			amount(after, "reimbursedMinor") -
			(reversedByShare.get(text(before, "shareId") ?? "") ?? 0);
		entry.changes.push({
			after: next,
			before: previous,
			label: `Parte de ${person(participantId)}`,
			...(reverted > 0 ? { note: `Se revirtieron ${money(reverted)} ya pagados.` } : {}),
		});
	}
	for (const [id, delta] of correctedPayments) {
		if (!delta) continue;
		const transfer = names.transfers.get(id);
		payments.push({
			label: `Pago de ${person(transfer?.debtorId ?? null)} a ${person(transfer?.creditorId ?? null)}`,
			before: delta < 0 ? money(-delta) : null,
			after: delta < 0 ? "Saldo a favor" : money(delta),
		});
	}
	entry.changes.push(...payments, ...proofs);
	return entry;
}

function describeOperation(events: Event[]): { kind: HistoryEntryKind; title: string } {
	const actions = new Set(events.map((event) => event.action));
	const has = (...candidates: string[]) => candidates.some((action) => actions.has(action));
	if (has("created", "created_before_tracking"))
		return { kind: "registered", title: "Gasto registrado" };
	if (has("deleted")) return { kind: "deleted", title: "Gasto eliminado" };
	if (has("restored")) return { kind: "restored", title: "Gasto restaurado" };
	if (has("expense_updated", "item_updated", "participant_added", "participant_removed"))
		return { kind: "corrected", title: "Gasto corregido" };
	if (has("reimbursement_recorded")) return { kind: "payment", title: "Pago aplicado" };
	if (has("reimbursement_reversed")) {
		if (events.some((event) => text(event.after, "decision") === "archive"))
			return { kind: "reversal", title: "Pago archivado" };
		const voided = events.some((event) => text(event.after, "releaseReason") === "voided");
		return { kind: "reversal", title: voided ? "Transferencia anulada" : "Dinero liberado" };
	}
	if (has("share_updated")) {
		const moved = (from: string, to: string) =>
			events.some(
				({ after, before }) => text(before, "status") === from && text(after, "status") === to,
			);
		if (moved("pending", "paid")) return { kind: "payment", title: "Parte marcada como pagada" };
		if (moved("paid", "pending")) return { kind: "reversal", title: "Pago revertido" };
		return { kind: "share", title: "Partes ajustadas" };
	}
	if (has("proof_added")) return { kind: "proof", title: "Comprobante de pago agregado" };
	if (has("proof_replaced")) return { kind: "proof", title: "Comprobante de pago reemplazado" };
	if (has("proof_removed")) return { kind: "proof", title: "Comprobante de pago quitado" };
	return { kind: "other", title: "Cambio registrado" };
}

function describeFields(
	before: Snapshot,
	after: Snapshot,
	person: (id: string | null) => string,
	names: HistoryNames,
	money: (minor: number) => string,
): HistoryChange[] {
	// Compare IDs before formatting. A change of payer can leave every share amount unchanged.
	const fields: [string, (snapshot: Snapshot) => string | null, ((value: string) => string)?][] = [
		["Nombre", (value) => text(value, "name")],
		["Descripción", (value) => text(value, "description")],
		["Monto", (value) => money(amount(value, "amountMinor"))],
		["Quién pagó", (value) => text(value, "paidByParticipantId"), person],
		[
			"Fecha",
			(value) => {
				const date = text(value, "expenseDate");
				return date && formatExpenseDate(date);
			},
		],
		[
			"Categoría",
			(value) => text(value, "kindId"),
			(id) => names.kinds.get(id) ?? "Categoría eliminada",
		],
		["División", (value) => SPLIT_MODES[text(value, "splitMode") ?? ""] ?? null],
		["Comercio", (value) => text(value, "merchantName")],
		["RUT del comercio", (value) => text(value, "merchantRut")],
		["Tipo de documento", (value) => text(value, "receiptType")],
		["Folio", (value) => text(value, "folio")],
	];
	return fields.flatMap(([label, read, format = (value) => value]): HistoryChange[] => {
		const next = read(after);
		if (!before) return next ? [{ after: format(next), before: null, label }] : [];
		const previous = read(before);
		if (next === previous) return [];
		const show = (value: string | null) => (value ? format(value) : "Sin dato");
		return [{ after: show(next), before: show(previous), label }];
	});
}

function describeShareState(
	share: Snapshot,
	person: (id: string | null) => string,
	money: (minor: number) => string,
): string {
	const status = text(share, "status");
	if (status === "settled") return "pagó el gasto";
	if (amount(share, "shareAmountMinor") === 0) return "sin monto asignado";
	const creditor = person(text(share, "paidToParticipantId"));
	// Historical share snapshots cannot distinguish transfers from agreements.
	if (status === "paid") return `saldada con ${creditor}`;
	if (amount(share, "reimbursedMinor") > 0)
		return `quedan ${money(amount(share, "remainingMinor"))} por pagar a ${creditor}`;
	return `por pagar a ${creditor}`;
}

/** Show the recorded price and offer separately. Editing them need not change the final share. */
function describeItemChange(
	before: Snapshot,
	after: Snapshot,
	person: (id: string | null) => string,
	money: (minor: number) => string,
): HistoryChange {
	const label = text(after ?? before, "label") ?? "Línea del recibo";
	const price = (key: string) => (item: Snapshot) =>
		typeof item?.[key] === "number" ? money(item[key]) : null;
	const fields: [string, (item: Snapshot) => string | null][] = [
		["Tipo", (item) => (text(item, "type") === "charge" ? "Cargo" : "Producto")],
		[
			"Detalles del producto:",
			(item) => describeProduct(ProductSchema.safeParse(item?.product).data) || null,
		],
		["Precio impreso", price("originalAmountMinor")],
		["Oferta del producto", price("lineDiscountMinor")],
		["Importe de la línea", price("netAmountMinor")],
		["Descuento de la boleta", price("discountMinor")],
		[
			"Personas",
			(item) =>
				Array.isArray(item?.participantIds)
					? item.participantIds.map(person).join(", ")
					: "División predeterminada",
		],
		["Total", (item) => describeItemTotal(item, person, money)],
	];
	// For a single snapshot, show every recorded detail. For an edit, only show differences.
	if (before && after) fields.unshift(["Nombre", (item) => text(item, "label")]);
	const previous: string[] = [];
	const next: string[] = [];
	for (const [title, read] of fields) {
		const oldValue = before && read(before);
		const newValue = after && read(after);
		if (oldValue === newValue) continue;
		previous.push(`${title} ${oldValue ?? "sin desglose"}`);
		next.push(`${title} ${newValue ?? "sin desglose"}`);
	}
	return {
		label,
		before: before ? previous.join("\n") || describeItemTotal(before, person, money) : "No estaba",
		after: after ? next.join("\n") || describeItemTotal(after, person, money) : "Quitada",
	};
}

function describeItemTotal(
	item: Snapshot,
	person: (id: string | null) => string,
	money: (minor: number) => string,
): string {
	const allocations = Array.isArray(item?.shareAllocations)
		? (item.shareAllocations as { participantId: string; shareAmountMinor: number }[])
		: [];
	const split = allocations
		.map((share) => `${person(share.participantId)} ${money(share.shareAmountMinor)}`)
		.join(", ");
	const total =
		typeof item?.finalAmountMinor === "number" ? money(item.finalAmountMinor) : "sin desglose";
	return split ? `${total} (${split})` : total;
}
