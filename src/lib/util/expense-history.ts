import type { z } from "zod";
import type { ExpenseHistoryEvent } from "@/lib/db/expense-history";
import type { HistoryChange, HistoryEntry, HistoryEntryKind } from "@/lib/types/expense-history";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

type Event = z.infer<typeof ExpenseHistoryEvent>;
type Snapshot = Event["before"];

/** Names for the IDs that the audit trail stores. */
export interface HistoryNames {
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

/** Triggers stamp every row of one transaction with the same actor and time. */
export function isSameOperation(a: Event, b: Event): boolean {
	return a.at === b.at && a.actorUserId === b.actorUserId;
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
	const { kind, title } = describeOperation(events);
	const entry: HistoryEntry = {
		actorName: events[0].actorName,
		at: events[0].at,
		changes: [],
		id: events[0].eventId,
		items: [],
		kind,
		title,
	};
	const shares = new Map<string, { after: Snapshot; before: Snapshot }>();
	const reversedByShare = new Map<string, number>();
	const payments: HistoryChange[] = [];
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
				const transfer = names.transfers.get(text(latest, "reimbursementId") ?? "");
				const paid = money(amount(latest, "amountMinor"));
				const reversed = event.action === "reimbursement_reversed";
				if (reversed) {
					const shareId = text(latest, "shareId") ?? "";
					reversedByShare.set(
						shareId,
						(reversedByShare.get(shareId) ?? 0) + amount(latest, "amountMinor"),
					);
				}
				payments.push({
					after: reversed ? "Revertido" : paid,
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
		if (before && after && nextState === previousState && total(before) === total(after)) continue;
		const next = after ? `${total(after)}, ${nextState}` : "Ya no participa";
		let previous = kind === "registered" ? null : "No participaba";
		// When only the amount changed, the new value already says who is owed.
		if (before)
			previous = nextState === previousState ? total(before) : `${total(before)}, ${previousState}`;
		// A payment marked by hand leaves no transfer to reverse, so it is only visible here.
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
	if (has("reimbursement_recorded")) return { kind: "payment", title: "Pago registrado" };
	if (has("reimbursement_reversed")) return { kind: "reversal", title: "Pago revertido" };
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
	const fields: [string, (snapshot: Snapshot) => string | null][] = [
		["Nombre", (value) => text(value, "name")],
		["Descripción", (value) => text(value, "description")],
		["Monto", (value) => money(amount(value, "amountMinor"))],
		["Quién pagó", (value) => person(text(value, "paidByParticipantId"))],
		[
			"Fecha",
			(value) => {
				const date = text(value, "expenseDate");
				return date && formatExpenseDate(date);
			},
		],
		["Categoría", (value) => names.kinds.get(text(value, "kindId") ?? "") ?? "Categoría eliminada"],
		["División", (value) => SPLIT_MODES[text(value, "splitMode") ?? ""] ?? null],
		["Comercio", (value) => text(value, "merchantName")],
		["RUT del comercio", (value) => text(value, "merchantRut")],
		["Tipo de documento", (value) => text(value, "receiptType")],
		["Folio", (value) => text(value, "folio")],
	];
	return fields.flatMap(([label, read]): HistoryChange[] => {
		const next = read(after);
		if (!before) return next ? [{ after: next, before: null, label }] : [];
		const previous = read(before);
		return next === previous
			? []
			: [{ after: next ?? "Sin dato", before: previous ?? "Sin dato", label }];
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
	if (status === "paid") return `reembolsada a ${creditor}`;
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
	const changes: [string, string][] = [];
	function compare(field: string, previous: string, next: string) {
		if (previous !== next) changes.push([`${field} ${previous}`, `${field} ${next}`]);
	}
	if (before && after) {
		compare("Nombre", text(before, "label") ?? "Sin nombre", label);
		const kind = (line: Snapshot) => (text(line, "type") === "charge" ? "Cargo" : "Producto");
		compare("Tipo", kind(before), kind(after));
		const fields = [
			["Precio impreso", "originalAmountMinor"],
			["Oferta del producto", "lineDiscountMinor"],
			["Importe de la línea", "netAmountMinor"],
			["Descuento de la boleta", "discountMinor"],
		] as const;
		for (const [title, field] of fields) {
			const price = (line: Snapshot) =>
				typeof line?.[field] === "number" ? money(line[field]) : "sin desglose";
			compare(title, price(before), price(after));
		}
		const recipients = (line: Snapshot) =>
			Array.isArray(line?.participantIds)
				? line.participantIds.map(person).join(", ")
				: "División predeterminada";
		compare("Personas", recipients(before), recipients(after));
	}
	const previous = before ? describeItemTotal(before, person, money) : "No estaba";
	const next = after ? describeItemTotal(after, person, money) : "Quitada";
	if (!changes.length) return { label, before: previous, after: next };
	compare("Total", previous, next);
	return {
		label,
		before: changes.map(([value]) => value).join("\n"),
		after: changes.map(([, value]) => value).join("\n"),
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
	const total = money(amount(item, "finalAmountMinor"));
	return split ? `${total} (${split})` : total;
}
