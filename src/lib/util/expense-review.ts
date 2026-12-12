import type { ExpenseDetail, ExpenseInput, ExpenseSplitMode } from "@/lib/types/expense";
import type { ExpenseDraftContent } from "@/lib/types/expense-draft";
import type {
	DuplicateField,
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseFacts,
	PossibleDuplicate,
	ReceiptLineFacts,
	UnavailableSelection,
} from "@/lib/types/expense-review";
import { formatCount, formatExpenseDate, formatFileSize, formatMoney } from "@/lib/util/format";
import {
	comparableName,
	participantNames,
	withoutDepartureNote,
} from "@/lib/util/participant-names";
import { type ReceiptVersion, receiptVersion } from "@/lib/util/receipt-lines";

const SPLIT_LABELS: Record<ExpenseSplitMode, string> = {
	custom: "Montos específicos",
	equal: "Partes iguales",
	open: "Cuenta abierta",
};

export function splitLabel(splitMode: ExpenseSplitMode, itemized: boolean): string {
	return itemized ? "Por líneas del recibo" : SPLIT_LABELS[splitMode];
}

export function receiptLineFacts(version: ReceiptVersion): ExpenseFacts["receiptLines"] {
	return {
		discountMinor: version.itemization.discountMinor ?? 0,
		lines: version.itemization.items.map((item) => ({
			charge: item.type === "charge",
			id: item.id!,
			label: item.label,
			lineDiscountMinor: item.lineDiscountMinor ?? 0,
			priceMinor: item.netAmountMinor + (item.lineDiscountMinor ?? 0),
			recipientIds: item.participantIds ?? null,
		})),
		recipientIds: version.participantIds,
	};
}

export function expenseFacts(
	expense: ExpenseDetail,
	names: ReadonlyMap<string, string> = participantNames([
		expense.payer,
		...expense.shares.map(({ participant }) => participant),
	]),
): ExpenseFacts {
	const receipt = receiptVersion(expense);
	return {
		amountMinor: expense.amountMinor,
		attachment: expense.reviewedReceipt ?? null,
		currency: expense.currency,
		description: expense.description,
		expenseDate: expense.expenseDate,
		kindName: expense.kind.name,
		merchantName: expense.merchantName ?? null,
		name: expense.name,
		payerName: names.get(expense.payer.id) ?? expense.payer.name,
		people: expense.shares.map((share) => ({
			id: share.participant.id,
			name: names.get(share.participant.id) ?? share.participant.name,
			paidMinor: share.reimbursedMinor ?? 0,
			proof: share.paymentProof?.uploadId
				? {
						filename: share.paymentProof.filename,
						id: share.paymentProof.uploadId,
						sizeBytes: share.paymentProof.sizeBytes,
					}
				: null,
			shareMinor: share.shareAmountMinor,
		})),
		receiptLines: receipt && receiptLineFacts(receipt),
		splitLabel: splitLabel(expense.splitMode, Boolean(expense.itemization)),
	};
}

/** A swap between equal-priced products changes the assignment even when every total stays put.
 * Include the line order and default/explicit choice, but allow a simple rename without a stop. */
function lineAssignments(receipt: ExpenseFacts["receiptLines"]) {
	if (!receipt) return null;
	return JSON.stringify([
		receipt.discountMinor,
		[...receipt.recipientIds].sort(),
		receipt.lines.map((line) => [
			line.id,
			line.charge,
			line.priceMinor,
			line.lineDiscountMinor,
			line.recipientIds && [...line.recipientIds].sort(),
		]),
	]);
}

export function requiresCorrectionReview({
	after,
	before,
	people,
}: Pick<ExpenseCorrectionReview, "after" | "before" | "people">): boolean {
	return (
		people.length > 0 ||
		after.amountMinor !== before.amountMinor ||
		after.payerName !== before.payerName ||
		after.splitLabel !== before.splitLabel ||
		lineAssignments(after.receiptLines) !== lineAssignments(before.receiptLines)
	);
}

export interface FactChange {
	after: string;
	before: string;
	/** Identifies what changed, so the same thing can be found in another comparison. */
	key: string;
	label: string;
}

const listFormat = new Intl.ListFormat("es-CL", { type: "conjunction" });

/** The editor numbers products and charges separately. Keep storage order for rounding. */
export function receiptLineTitles(charges: boolean[]): string[] {
	let product = 0;
	let charge = 0;
	return charges.map((isCharge) => (isCharge ? `Cargo ${++charge}` : `Producto ${++product}`));
}

export type ExpenseSelection = Pick<
	ExpenseInput | ExpenseDraftContent,
	"paidByParticipantId" | "participantIds" | "itemization"
>;

/** Use the names on the page that made the selection, even if someone has since left.
 * On edit, keep each warning only while that person still has the refused role. */
export function selectionErrors(
	{ paidByParticipantId, participantIds, itemization }: ExpenseSelection,
	unavailable: UnavailableSelection,
	names: ReadonlyMap<string, string>,
): Record<string, string[]> {
	const errors: Record<string, string[]> = {};
	const name = (id: string) => withoutDepartureNote(names.get(id) ?? "Una persona");
	if (paidByParticipantId && unavailable.payerId === paidByParticipantId)
		errors.paidByParticipantId = [
			`${name(paidByParticipantId)} ya no está en la casa. Elige a otra persona como pagadora.`,
		];
	const missing = new Set(unavailable.participantIds);
	for (const id of participantIds) {
		if (missing.has(id))
			(errors.participantIds ??= []).push(
				`${name(id)} ya no está en la casa. Revisa cómo se reparte su parte.`,
			);
	}
	const items = itemization?.items ?? [];
	const titles = items.some((item) => item.type === "charge")
		? receiptLineTitles(items.map((item) => item.type === "charge"))
		: items.map((_, index) => `Línea ${index + 1}`);
	for (const [index, item] of items.entries()) {
		for (const id of item.participantIds ?? []) {
			if (!missing.has(id)) continue;
			const line = item.label ? `${titles[index]} (${item.label})` : titles[index];
			(errors.itemization ??= []).push(
				`${line}: ${name(id)} ya no está en la casa. Revisa la asignación de esta línea.`,
			);
		}
	}
	return errors;
}

/** The receipt lines that differ, each with only the parts of it that are not the same. */
function describeLineChanges(before: ExpenseFacts, after: ExpenseFacts): FactChange[] {
	const [was, is] = [before.receiptLines, after.receiptLines];
	if (!was && !is) return [];
	if (!was || !is) {
		const count = (receipt: ExpenseFacts["receiptLines"]) =>
			receipt ? formatCount(receipt.lines.length, "línea", "líneas") : "Sin líneas";
		return [{ after: count(is), before: count(was), key: "lines", label: "Líneas del recibo" }];
	}
	const money = (amount: number) => formatMoney(amount, after.currency);
	const names = new Map([...before.people, ...after.people].map(({ id, name }) => [id, name]));
	const people = (ids: string[]) =>
		listFormat.format(ids.map((id) => names.get(id) ?? "Otra persona").sort());
	const parts = (line: ReceiptLineFacts, defaults: string[]) => [
		line.label,
		money(line.priceMinor),
		line.lineDiscountMinor ? `Oferta de ${money(line.lineDiscountMinor)}` : "Sin oferta",
		line.charge ? "Cargo" : "Producto",
		line.recipientIds ? people(line.recipientIds) : `Por defecto · ${people(defaults)}`,
	];
	/** The name is already the title of the row, and an offer or a charge is the exception. */
	const summary = (line: ReceiptLineFacts, defaults: string[]) =>
		parts(line, defaults)
			.slice(1)
			.filter((part) => part !== "Sin oferta" && part !== "Producto")
			.join(" · ");
	const previous = new Map(was.lines.map((line) => [line.id, line]));
	const current = new Map(is.lines.map((line) => [line.id, line]));
	const labels = new Map<string, Set<string>>();
	const [oldTitles, newTitles] = [was, is].map(({ lines }) => {
		const positions = receiptLineTitles(lines.map((line) => line.charge));
		return new Map(
			lines.map((line, index) => {
				const name = comparableName(line.label);
				const ids = labels.get(name) ?? new Set();
				ids.add(line.id);
				labels.set(name, ids);
				return [line.id, positions[index]];
			}),
		);
	});
	// A removal can shift another product into a slot also used by a new line.
	function position(id: string): string {
		const from = oldTitles.get(id);
		const to = newTitles.get(id);
		if (!from) return `${to} (nuevo)`;
		if (!to) return `${from} (se quita)`;
		return from === to ? from : `${from} pasa a ${to.toLowerCase()}`;
	}
	const oldOrder = was.lines.filter((line) => current.has(line.id));
	const newOrder = is.lines.filter((line) => previous.has(line.id));
	const moved = new Set(
		oldOrder.filter((line, i) => line.id !== newOrder[i].id).map((line) => line.id),
	);
	const lines = [...new Set([...previous.keys(), ...current.keys()])].flatMap((id) => {
		const [old, next] = [previous.get(id), current.get(id)];
		const line = (old ?? next)!;
		const repeated = labels.get(comparableName(line.label))!.size > 1;
		const title = repeated ? position(id) : "Línea";
		const row = { key: `line:${id}`, label: `${title} «${line.label}»` };
		if (!old) return [{ ...row, after: summary(next!, is.recipientIds), before: "No estaba" }];
		if (!next) return [{ ...row, after: "Se quita", before: summary(old, was.recipientIds) }];
		const [oldParts, nextParts] = [parts(old, was.recipientIds), parts(next, is.recipientIds)];
		if (moved.has(id)) {
			oldParts.push(`Orden en la boleta: ${was.lines.indexOf(old) + 1}`);
			nextParts.push(`Orden en la boleta: ${is.lines.indexOf(next) + 1}`);
		}
		const differs = oldParts.map((part, index) => part !== nextParts[index]);
		const pick = (values: string[]) => values.filter((_, index) => differs[index]).join(" · ");
		return differs.includes(true)
			? [{ ...row, after: pick(nextParts), before: pick(oldParts) }]
			: [];
	});
	return [
		...lines,
		{
			after: money(is.discountMinor),
			before: money(was.discountMinor),
			key: "lines:discount",
			label: "Descuento del recibo",
		},
		{
			after: people(is.recipientIds),
			before: people(was.recipientIds),
			key: "lines:people",
			label: "Personas del recibo",
		},
	];
}

function fileChange(before: ExpenseFacts["attachment"], after: ExpenseFacts["attachment"]) {
	const file = (value: ExpenseFacts["attachment"]) =>
		value ? `${value.filename} · ${formatFileSize(value.sizeBytes)}` : "Sin comprobante";
	const replaced = before && after && before.id !== after.id && file(before) === file(after);
	return {
		before: file(before),
		after: replaced ? `Otro archivo · ${file(after)}` : file(after),
	};
}

/** The fields that differ, in the order people read an expense. People are compared separately. */
export function describeFieldChanges(before: ExpenseFacts, after: ExpenseFacts): FactChange[] {
	const money = (amount: number) => formatMoney(amount, after.currency);
	const rows: FactChange[] = [
		{ after: after.name, before: before.name, key: "name", label: "Nombre" },
		{
			after: money(after.amountMinor),
			before: money(before.amountMinor),
			key: "amount",
			label: "Total",
		},
		{
			after: formatExpenseDate(after.expenseDate),
			before: formatExpenseDate(before.expenseDate),
			key: "date",
			label: "Fecha",
		},
		{ after: after.payerName, before: before.payerName, key: "payer", label: "Pagó" },
		{ after: after.splitLabel, before: before.splitLabel, key: "split", label: "División" },
		{ after: after.kindName, before: before.kindName, key: "kind", label: "Categoría" },
		{
			after: after.merchantName ?? "Sin comercio",
			before: before.merchantName ?? "Sin comercio",
			key: "merchant",
			label: "Comercio",
		},
		{
			after: after.description ?? "Sin descripción",
			before: before.description ?? "Sin descripción",
			key: "description",
			label: "Descripción",
		},
		{
			...fileChange(before.attachment, after.attachment),
			key: "attachment",
			label: "Comprobante",
		},
		...describeLineChanges(before, after),
	];
	return rows.filter((row) => row.before !== row.after);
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
				key: `share:${id}`,
				label: `Parte de ${name}`,
			});
		if ((was?.paidMinor ?? 0) !== (is?.paidMinor ?? 0))
			rows.push({
				after: money(is?.paidMinor ?? 0),
				before: money(was?.paidMinor ?? 0),
				key: `paid:${id}`,
				label: `Pagado por ${name}`,
			});
		if (was?.proof?.id !== is?.proof?.id)
			rows.push({
				...fileChange(was?.proof ?? null, is?.proof ?? null),
				key: `proof:${id}`,
				label: `Comprobante de pago de ${name}`,
			});
		return rows;
	});
	return [...describeFieldChanges(before, after), ...people];
}

/**
 * The corrections that would replace something someone else changed since the expense was opened.
 * A receipt's total and parts follow from its lines, which are compared one by one, so they are left
 * out.
 */
export function competingChanges(
	outside: FactChange[],
	{ after, before }: Pick<ExpenseCorrectionReview, "after" | "before">,
): FactChange[] {
	const changed = new Set(outside.map((change) => change.key));
	const mine = describeOutsideChanges(before, after);
	const fromLines = before.receiptLines && after.receiptLines;
	const isLine = (key: string) => /^lines?(:|$)/.test(key);
	// Adding or removing the whole receipt competes with any change to its lines.
	const wholeReceipt =
		[...changed].some(isLine) && (changed.has("lines") || mine.some(({ key }) => key === "lines"));
	return mine.filter(
		({ key }) =>
			(changed.has(key) || (wholeReceipt && isLine(key))) &&
			!(fromLines && /^(amount$|share:)/.test(key)),
	);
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
	const opened = itemization ? receiptVersion(expense) : null;
	return {
		details,
		division: {
			amountMinor,
			currency,
			itemization,
			...(opened ? { opened: { ...opened, paidByParticipantId: expense.payer.id } } : {}),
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
