import type { ExpenseDetail, ExpenseInput, ExpenseSplitMode } from "@/lib/types/expense";
import type {
	DuplicateField,
	ExpenseCorrection,
	ExpenseFacts,
	PossibleDuplicate,
} from "@/lib/types/expense-review";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

const SPLIT_LABELS: Record<ExpenseSplitMode, string> = {
	custom: "Montos específicos",
	equal: "Partes iguales",
	open: "Cuenta abierta",
};

export function splitLabel(splitMode: ExpenseSplitMode, itemized: boolean): string {
	return itemized ? "Por líneas del recibo" : SPLIT_LABELS[splitMode];
}

export function expenseFacts(expense: ExpenseDetail): ExpenseFacts {
	return {
		amountMinor: expense.amountMinor,
		currency: expense.currency,
		description: expense.description,
		expenseDate: expense.expenseDate,
		kindName: expense.kind.name,
		merchantName: expense.merchantName ?? null,
		name: expense.name,
		payerName: expense.payer.name,
		people: expense.shares.map((share) => ({
			id: share.participant.id,
			name: share.participant.name,
			paidMinor: share.reimbursedMinor ?? 0,
			shareMinor: share.shareAmountMinor,
		})),
		splitLabel: splitLabel(expense.splitMode, Boolean(expense.itemization)),
	};
}

export interface FactChange {
	after: string;
	before: string;
	label: string;
}

/** The fields that differ, in the order people read an expense. People are compared separately. */
export function describeFieldChanges(before: ExpenseFacts, after: ExpenseFacts): FactChange[] {
	const money = (amount: number) => formatMoney(amount, after.currency);
	const rows: FactChange[] = [
		{ after: after.name, before: before.name, label: "Nombre" },
		{ after: money(after.amountMinor), before: money(before.amountMinor), label: "Total" },
		{
			after: formatExpenseDate(after.expenseDate),
			before: formatExpenseDate(before.expenseDate),
			label: "Fecha",
		},
		{ after: after.payerName, before: before.payerName, label: "Pagó" },
		{ after: after.splitLabel, before: before.splitLabel, label: "División" },
		{ after: after.kindName, before: before.kindName, label: "Categoría" },
		{
			after: after.merchantName ?? "Sin comercio",
			before: before.merchantName ?? "Sin comercio",
			label: "Comercio",
		},
		{
			after: after.description ?? "Sin descripción",
			before: before.description ?? "Sin descripción",
			label: "Descripción",
		},
	];
	return rows.filter((row) => row.before !== row.after).map(shortenTexts);
}

/** A description can run to 2.000 characters, which would bury the figures around it. */
function shortenTexts({ after, before, label }: FactChange): FactChange {
	const shorten = (text: string) => (text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text);
	const texts = { after: shorten(after), before: shorten(before), label };
	return texts.after === texts.before
		? { after: "Texto nuevo", before: "Texto anterior", label }
		: texts;
}

/** What someone else changed between two versions, including parts and recorded payments. */
export function describeOutsideChanges(before: ExpenseFacts, after: ExpenseFacts): FactChange[] {
	const money = (amount: number) => formatMoney(amount, after.currency);
	const previous = new Map(before.people.map((person) => [person.id, person]));
	const current = new Map(after.people.map((person) => [person.id, person]));
	const people = [...new Map([...previous, ...current]).values()].flatMap(({ id, name }) => {
		const was = previous.get(id);
		const is = current.get(id);
		const rows: FactChange[] = [];
		if (was?.shareMinor !== is?.shareMinor)
			rows.push({
				after: is ? money(is.shareMinor) : "No participa",
				before: was ? money(was.shareMinor) : "No participaba",
				label: `Parte de ${name}`,
			});
		if ((was?.paidMinor ?? 0) !== (is?.paidMinor ?? 0))
			rows.push({
				after: money(is?.paidMinor ?? 0),
				before: money(was?.paidMinor ?? 0),
				label: `Pagado por ${name}`,
			});
		return rows;
	});
	return [...describeFieldChanges(before, after), ...people];
}

function sameAllocations(expense: ExpenseDetail, input: ExpenseInput): boolean {
	const stored = new Map(
		expense.shares.map((share) => [share.participant.id, share.shareAmountMinor]),
	);
	if (
		stored.size !== input.participantIds.length ||
		input.participantIds.some((id) => !stored.has(id))
	)
		return false;
	// An equal split only depends on who takes part, and the total is compared on its own.
	return (
		(input.splitMode ?? "equal") === "equal" ||
		(input.shareAllocations ?? []).every(
			(allocation) => stored.get(allocation.participantId) === allocation.shareAmountMinor,
		)
	);
}

/**
 * Keeps only what the person changed, so saving never puts back an old value someone else has
 * already corrected. Receipt lines in the input always count as a change of the division.
 */
export function correctionChanges(expense: ExpenseDetail, input: ExpenseInput): ExpenseCorrection {
	const stored = {
		description: expense.description,
		expenseDate: expense.expenseDate,
		folio: expense.folio ?? null,
		kindId: expense.kind.id,
		merchantName: expense.merchantName ?? null,
		merchantRut: expense.merchantRut ?? null,
		name: expense.name,
		receiptType: expense.receiptType ?? null,
	};
	const details = Object.fromEntries(
		Object.entries(stored).flatMap(([field, value]) => {
			const next = input[field as keyof typeof stored];
			return next === undefined || (next || null) === (value || null) ? [] : [[field, next]];
		}),
	) as ExpenseCorrection["details"];
	const divisionChanged =
		Boolean(input.itemization) ||
		input.amountMinor !== expense.amountMinor ||
		input.paidByParticipantId !== expense.payer.id ||
		(input.splitMode ?? "equal") !== expense.splitMode ||
		!sameAllocations(expense, input);
	if (!divisionChanged) return { details };
	const { amountMinor, currency, itemization, paidByParticipantId, participantIds } = input;
	return {
		details,
		division: {
			amountMinor,
			currency,
			itemization,
			paidByParticipantId,
			participantIds,
			shareAllocations: input.shareAllocations,
			splitMode: input.splitMode,
		},
	};
}

const DUPLICATE_FIELD_LABELS: Record<DuplicateField, string> = {
	amount: "el monto",
	date: "la fecha",
	documentType: "el tipo de documento",
	folio: "el folio",
	merchant: "el comercio",
	name: "el nombre",
	rut: "el RUT",
};

const listFormat = new Intl.ListFormat("es-CL", { type: "conjunction" });

/** Says in words why an expense was flagged and, when known, what sets it apart. */
export function explainDuplicate(duplicate: Pick<PossibleDuplicate, "different" | "matched">): {
	different: string | null;
	matched: string;
} {
	const list = (fields: DuplicateField[]) =>
		listFormat.format(fields.map((field) => DUPLICATE_FIELD_LABELS[field]));
	const verb = (fields: DuplicateField[], one: string, many: string) =>
		fields.length === 1 ? one : many;
	const { different, matched } = duplicate;
	return {
		different:
			different.length > 0 ? `${verb(different, "Cambia", "Cambian")} ${list(different)}.` : null,
		matched: `${verb(matched, "Coincide", "Coinciden")} ${list(matched)}.`,
	};
}
