import type { ExpenseDetail, ExpenseInput, ExpenseSplitMode } from "@/lib/types/expense";
import type { ExpenseDraftContent } from "@/lib/types/expense-draft";
import type {
	DuplicateField,
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseFacts,
	PersonImpact,
	PossibleDuplicate,
	ReceiptLineFacts,
	UnavailableSelection,
} from "@/lib/types/expense-review";
import { sameProduct } from "@/lib/types/product";
import { describeProduct } from "@/lib/util/product-measure";
import { formatCount, formatExpenseDate, formatFileSize, formatMoney } from "@/lib/util/format";
import {
	comparableName,
	participantNames,
	withoutDepartureNote,
} from "@/lib/util/participant-names";
import { receiptEdits, type ReceiptVersion, receiptVersion } from "@/lib/util/receipt-lines";

const SPLIT_LABELS: Record<ExpenseSplitMode, string> = {
	custom: "Montos específicos",
	equal: "Partes iguales",
	open: "Cuenta abierta",
};

export function splitLabel(splitMode: ExpenseSplitMode, itemized: boolean): string {
	return itemized ? "Por líneas del recibo" : SPLIT_LABELS[splitMode];
}

export function receiptLineFacts(
	version: ReceiptVersion,
	previous?: ExpenseFacts["receiptLines"],
): ExpenseFacts["receiptLines"] {
	const saved = new Map(previous?.lines.map((line) => [line.id, line.productDescription]));
	return {
		discountMinor: version.itemization.discountMinor ?? 0,
		lines: version.itemization.items.map((item) => ({
			charge: item.type === "charge",
			productDescription:
				item.product === undefined && item.type !== "charge"
					? saved.get(item.id!)
					: describeProduct(item.product) || undefined,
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
		merchantRut: expense.merchantRut ?? null,
		name: expense.name,
		payerId: expense.payer.id,
		payerName: names.get(expense.payer.id) ?? expense.payer.name,
		people: expense.shares.map((share) => ({
			id: share.participant.id,
			name: names.get(share.participant.id) ?? share.participant.name,
			paidMinor: (share.reimbursedMinor ?? 0) - (share.settledMinor ?? 0),
			settledMinor: share.settledMinor,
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
		after.payerId !== before.payerId ||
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

export interface ReviewComparison {
	/** The last unanswered conversion is the first evidence of who received each product. */
	attemptedReceipt?: ExpenseFacts["receiptLines"];
	/** The editor may still display a namesake who is absent from the stored expense. */
	names?: ReadonlyMap<string, string>;
	/** Local positions can differ from both stored and merged receipts. */
	local?: Pick<ReceiptLineFacts, "charge" | "id" | "label">[];
}

/** Preserve the editor's numbers. Give anyone new a distinct label, even if they have taken
 * a departing person's place in the household's numbering. */
export function reviewNames(
	editor: ReadonlyMap<string, string>,
	...versions: ExpenseFacts[]
): ReadonlyMap<string, string> {
	const names = new Map(editor);
	const used = new Set([...names.values()].map(comparableName));
	for (const version of versions) {
		for (const { id, name } of [
			...version.people,
			{ id: version.payerId, name: version.payerName },
		]) {
			if (!id || names.has(id)) continue;
			let label = name;
			for (let i = 1; used.has(comparableName(label)); i++) {
				label =
					i === 1
						? `${name} (solo en la versión guardada)`
						: `${name} (solo en la versión guardada, ${i})`;
			}
			names.set(id, label);
			used.add(comparableName(label));
		}
	}
	return names;
}

/** Use the same identities for the balance and creditor rows as for the assignments above them. */
export function reviewImpacts(
	{ before, after, people }: { before: ExpenseFacts; after?: ExpenseFacts; people: PersonImpact[] },
	names: ReadonlyMap<string, string>,
): PersonImpact[] {
	return people.map((person) => ({
		...person,
		name: names.get(person.id) ?? person.name,
		creditorChange:
			person.creditorChange && after
				? {
						after: names.get(after.payerId) ?? person.creditorChange.after,
						before:
							person.creditorChange.before === null
								? null
								: (names.get(before.payerId) ?? person.creditorChange.before),
					}
				: person.creditorChange,
	}));
}

/** The receipt lines that differ, each with only the parts of it that are not the same. */
function describeLineChanges(
	before: ExpenseFacts,
	after: ExpenseFacts,
	names: ReadonlyMap<string, string>,
	local: ReviewComparison["local"],
): FactChange[] {
	const [was, is] = [before.receiptLines, after.receiptLines];
	if (!was && !is) return [];
	if (!was || !is) {
		const count = (receipt: ExpenseFacts["receiptLines"]) =>
			receipt ? formatCount(receipt.lines.length, "línea", "líneas") : "Sin líneas";
		return [{ after: count(is), before: count(was), key: "lines", label: "Líneas del recibo" }];
	}
	const money = (amount: number) => formatMoney(amount, after.currency);
	const samePeople = (left: string[], right: string[]) =>
		JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
	const people = (ids: string[]) =>
		listFormat.format(ids.map((id) => names.get(id) ?? "Otra persona").sort());
	const parts = (line: ReceiptLineFacts, defaults: string[]) => [
		line.label,
		money(line.priceMinor),
		line.lineDiscountMinor ? `Oferta de ${money(line.lineDiscountMinor)}` : "Sin oferta",
		line.charge ? "Cargo" : "Producto",
		line.productDescription || "Sin detalles del producto",
		line.recipientIds ? people(line.recipientIds) : `Por defecto · ${people(defaults)}`,
	];
	/** The name is already the title of the row, and an offer or a charge is the exception. */
	const summary = (line: ReceiptLineFacts, defaults: string[]) =>
		parts(line, defaults)
			.slice(1)
			.filter(
				(part) =>
					part !== "Sin oferta" && part !== "Producto" && part !== "Sin detalles del producto",
			)
			.join(" · ");
	const previous = new Map(was.lines.map((line) => [line.id, line]));
	const current = new Map(is.lines.map((line) => [line.id, line]));
	const labels = new Map<string, Set<string>>();
	const [oldTitles, newTitles, localTitles] = [was.lines, is.lines, local ?? []].map((lines) => {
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
	const lines: FactChange[] = [...new Set([...previous.keys(), ...current.keys()])].flatMap(
		(id) => {
			const [old, next] = [previous.get(id), current.get(id)];
			const line = (old ?? next)!;
			const repeated = [old, next].some(
				(item) => item && labels.get(comparableName(item.label))!.size > 1,
			);
			const editor = localTitles.get(id);
			const shifted = editor && editor !== (newTitles.get(id) ?? oldTitles.get(id));
			const title = repeated || shifted ? position(id) : "Línea";
			const location = shifted ? ` (${editor.toLowerCase()} en tu edición)` : "";
			const row = { key: `line:${id}`, label: `${title} «${line.label}»${location}` };
			if (!old) return [{ ...row, after: summary(next!, is.recipientIds), before: "No estaba" }];
			if (!next) return [{ ...row, after: "Se quita", before: summary(old, was.recipientIds) }];
			const [oldParts, nextParts] = [parts(old, was.recipientIds), parts(next, is.recipientIds)];
			const differs = oldParts.map((part, index) => part !== nextParts[index]);
			// Membership can change the display numbers between reads. Compare identities, including
			// whether a line follows the defaults, independently of the formatted sentence.
			differs[differs.length - 1] =
				Boolean(old.recipientIds) !== Boolean(next.recipientIds) ||
				!samePeople(old.recipientIds ?? was.recipientIds, next.recipientIds ?? is.recipientIds);
			if (moved.has(id)) {
				oldParts.push(`Orden para el redondeo: ${was.lines.indexOf(old) + 1}`);
				nextParts.push(`Orden para el redondeo: ${is.lines.indexOf(next) + 1}`);
				differs.push(true);
			}
			const pick = (values: string[]) => values.filter((_, index) => differs[index]).join(" · ");
			return differs.includes(true)
				? [{ ...row, after: pick(nextParts), before: pick(oldParts) }]
				: [];
		},
	);
	if (is.discountMinor !== was.discountMinor)
		lines.push({
			after: money(is.discountMinor),
			before: money(was.discountMinor),
			key: "lines:discount",
			label: "Descuento del recibo",
		});
	if (!samePeople(was.recipientIds, is.recipientIds))
		lines.push({
			after: people(is.recipientIds),
			before: people(was.recipientIds),
			key: "lines:people",
			label: "Personas del recibo",
		});
	return lines;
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
export function describeFieldChanges(
	before: ExpenseFacts,
	after: ExpenseFacts,
	{ names = reviewNames(new Map(), before, after), local }: ReviewComparison = {},
): FactChange[] {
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
		{
			after: names.get(after.payerId) ?? after.payerName,
			before: names.get(before.payerId) ?? before.payerName,
			key: "payer",
			label: "Pagó",
		},
		{ after: after.splitLabel, before: before.splitLabel, key: "split", label: "División" },
		{ after: after.kindName, before: before.kindName, key: "kind", label: "Categoría" },
		{
			after: after.merchantName ?? "Sin comercio",
			before: before.merchantName ?? "Sin comercio",
			key: "merchant",
			label: "Comercio",
		},
		{
			after: after.merchantRut ?? "Sin RUT",
			before: before.merchantRut ?? "Sin RUT",
			key: "merchantRut",
			label: "RUT del comercio",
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
	];
	return [
		...rows.filter((row) => row.before !== row.after),
		...describeLineChanges(before, after, names, local),
	];
}

/** What someone else changed between two versions, including parts and recorded payments. */
export function describeOutsideChanges(
	before: ExpenseFacts,
	after: ExpenseFacts,
	{ names = reviewNames(new Map(), before, after), local, attemptedReceipt }: ReviewComparison = {},
): FactChange[] {
	const money = (amount: number) => formatMoney(amount, after.currency);
	const previous = new Map(before.people.map((person) => [person.id, person]));
	const current = new Map(after.people.map((person) => [person.id, person]));
	const people = [...new Map([...previous, ...current]).values()].flatMap(
		({ id, name: fallback }) => {
			const name = names.get(id) ?? fallback;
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
			if ((was?.settledMinor ?? 0) !== (is?.settledMinor ?? 0))
				rows.push({
					after: money(is?.settledMinor ?? 0),
					before: money(was?.settledMinor ?? 0),
					key: `settled:${id}`,
					label: `Compensado en la parte de ${name}`,
				});
			if (was?.proof?.id !== is?.proof?.id)
				rows.push({
					...fileChange(was?.proof ?? null, is?.proof ?? null),
					key: `proof:${id}`,
					label: `Comprobante de pago de ${name}`,
				});
			return rows;
		},
	);
	// Only the lines need a baseline from the editor. Keep the original split, amount and payments.
	const baseline =
		!before.receiptLines && after.receiptLines && attemptedReceipt
			? { ...before, receiptLines: attemptedReceipt }
			: before;
	return [...describeFieldChanges(baseline, after, { names, local }), ...people];
}

/**
 * The corrections that would replace something someone else changed since the expense was opened.
 * A receipt's total and parts follow from its lines, which are compared one by one, so they are left
 * out.
 */
export function competingChanges(
	outside: FactChange[],
	{ after, before }: Pick<ExpenseCorrectionReview, "after" | "before">,
	comparison?: ReviewComparison,
): FactChange[] {
	const changed = new Set(outside.map((change) => change.key));
	const mine = describeOutsideChanges(before, after, comparison);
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
export function correctionChanges(
	expense: ExpenseDetail,
	input: ExpenseInput,
	unconfirmed?: ExpenseCorrection | null,
): ExpenseCorrection {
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
			if (next === undefined) return [];
			return (next || null) === (value || null) && !(unconfirmed && field in unconfirmed.details)
				? []
				: [[field, next]];
		}),
	) as ExpenseCorrection["details"];
	const attempted = unconfirmed?.division;
	const divisionChanged =
		Boolean(attempted) ||
		Boolean(input.itemization) ||
		input.amountMinor !== expense.amountMinor ||
		input.paidByParticipantId !== expense.payer.id ||
		(input.splitMode ?? "equal") !== expense.splitMode ||
		!sameAllocations(expense, input);
	if (!divisionChanged) return { details };
	const {
		amountMinor,
		currency,
		itemization: submitted,
		paidByParticipantId,
		participantIds,
	} = input;
	const previous = new Map(expense.itemization?.items.map((item) => [item.id, item.product]));
	// Omission keeps the version on file. During recovery, the three-way merge also
	// needs the original value when a user undoes an unanswered product change.
	const itemization = submitted && {
		...submitted,
		items: submitted.items.map(({ product, ...line }) =>
			!attempted && sameProduct(product, previous.get(line.id ?? "")) ? line : { ...line, product },
		),
	};
	// If a lost save created the first receipt, keep it as the merge base even after
	// unanswered attempts to switch back to a plain split.
	const firstReceipt = expense.itemization
		? null
		: (attempted?.opened ??
			(attempted?.itemization
				? {
						itemization: attempted.itemization,
						participantIds: attempted.participantIds,
						paidByParticipantId: attempted.paidByParticipantId,
					}
				: null));
	const opened = firstReceipt ?? (itemization || attempted ? receiptVersion(expense) : null);
	const originalPayer = firstReceipt?.paidByParticipantId ?? expense.payer.id;
	// The editor normally sends only stored shares for unchanged lines. Restoring the lines
	// after an unanswered correction is a deliberate edit.
	const receipt = itemization
		? { itemization, participantIds }
		: attempted?.itemization && !firstReceipt
			? opened
			: null;
	const revisit =
		opened && attempted
			? {
					...receiptEdits(
						opened,
						attempted.itemization
							? { itemization: attempted.itemization, participantIds: attempted.participantIds }
							: opened,
						attempted.opened?.revisit,
					),
					...(firstReceipt && { firstReceipt: true as const }),
					payer:
						Boolean(attempted.opened?.revisit?.payer) ||
						attempted.paidByParticipantId !== originalPayer,
				}
			: undefined;
	return {
		details,
		division: {
			amountMinor,
			currency,
			...(opened ? { opened: { ...opened, paidByParticipantId: originalPayer, revisit } } : {}),
			paidByParticipantId,
			...(receipt ?? {
				participantIds,
				shareAllocations: input.shareAllocations,
				splitMode: input.splitMode,
			}),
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
