import type { ExpenseFieldValues } from "@/components/expenses/expense-fields";
import type { ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";
import { sameLineContent } from "@/lib/util/draft-lines";

export type DraftField = keyof ExpenseDraftContent;

/** Fields that only make sense together, so a person keeps or drops them as one. */
export interface DraftFieldGroup {
	fields: DraftField[];
	label: string;
}

export interface DraftComparison {
	/** Changed only here. */
	mine: DraftFieldGroup[];
	/** Changed in both versions to something different. Someone has to choose. */
	overlapping: DraftFieldGroup[];
	/** Changed only in the other version. */
	theirs: DraftFieldGroup[];
}

const manualSplit = ({ itemization, splitMode }: ExpenseDraftContent) =>
	!itemization && splitMode !== "equal";

/** A stored draft the way the form shows it, so opening one never looks like a change. */
export function storedContent({ content }: ExpenseDraft): ExpenseDraftContent {
	const amounts = new Map(
		content.shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
	);
	return {
		...content,
		amountMinor: content.amountMinor || null,
		shareAllocations:
			content.splitMode === "equal"
				? []
				: content.participantIds.map((participantId) => ({
						participantId,
						shareAmountMinor: amounts.get(participantId) ?? 0,
					})),
	};
}

export function fieldValues(content: ExpenseDraftContent): ExpenseFieldValues {
	return {
		amountMinor: content.amountMinor,
		description: content.description ?? "",
		expenseDate: content.expenseDate ?? "",
		initialPaidParticipantIds: content.initialPaidParticipantIds,
		itemization: content.itemization,
		kindId: content.kindId ?? "",
		name: content.name ?? "",
		participantIds: content.participantIds,
		payerId: content.paidByParticipantId ?? "",
		sendEmailNotifications: content.sendEmailNotifications,
		shareAmounts: Object.fromEntries(
			content.shareAllocations.map((share) => [share.participantId, share.shareAmountMinor]),
		),
		splitMode: content.splitMode,
	};
}

/** People and their amounts are sets: choosing them in another order is not a change. */
function comparable(content: ExpenseDraftContent, field: DraftField): string {
	switch (field) {
		case "initialPaidParticipantIds":
		case "participantIds":
			return JSON.stringify([...content[field]].sort());
		case "shareAllocations":
			return JSON.stringify(
				content[field].map((share) => `${share.participantId}:${share.shareAmountMinor}`).sort(),
			);
		default:
			return JSON.stringify(content[field]);
	}
}

/** A line without an ID is one the server has not answered for yet, so its content identifies it. */
function sameLines(
	left: ExpenseDraftContent["itemization"],
	right: ExpenseDraftContent["itemization"],
): boolean {
	if (!left || !right) return left === right;
	return (
		left.discountMinor === right.discountMinor &&
		left.items.length === right.items.length &&
		left.items.every((line, index) => {
			const other = right.items[index];
			return (!line.id || !other.id || line.id === other.id) && sameLineContent(line, other);
		})
	);
}

export function sameField(
	field: DraftField,
	left: ExpenseDraftContent,
	right: ExpenseDraftContent,
): boolean {
	if (field === "itemization") return sameLines(left.itemization, right.itemization);
	return comparable(left, field) === comparable(right, field);
}

/** Only what differs from the stored draft, so saving never overwrites what someone else changed. */
export function changedFields(
	content: ExpenseDraftContent,
	stored: ExpenseDraftContent,
): Partial<ExpenseDraftContent> {
	return Object.fromEntries(
		Object.entries(content).filter(([field]) => !sameField(field as DraftField, content, stored)),
	);
}

export function sameReceipt(left: ExpenseDraft, right: ExpenseDraft): boolean {
	return (
		left.receipt?.filename === right.receipt?.filename &&
		left.receipt?.sizeBytes === right.receipt?.sizeBytes
	);
}

/** Only one PATCH can win on a version. Retrying from that version keeps the same edit ID. */
export interface DraftEdit {
	id: string;
	from: ExpenseDraft;
	/** A field restored to its original value can be an intentional reversal of an uncertain write. */
	fields: DraftField[];
}

export function holdsEdit(draft: ExpenseDraft, edit?: DraftEdit): boolean {
	return Boolean(edit && draft.version === edit.from.version + 1 && draft.lastEditId === edit.id);
}

/**
 * Amounts written by hand must add up to the total for a specific set of people, and in an open
 * account they also depend on who paid. Mixing those from two versions would produce a split that
 * nobody wrote.
 *
 * "Ya pagó" means a person paid their part, as it was, to whoever paid the expense. So once someone
 * is marked in either version, the marks stay with the amounts and the payer they were made for.
 */
function fieldGroups(mine: ExpenseDraftContent, theirs: ExpenseDraftContent): DraftFieldGroup[] {
	const manual = [mine, theirs].filter(manualSplit);
	const open = manual.some((content) => content.splitMode === "open");
	const amount: DraftField[] = ["amountMinor"];
	const payer: DraftField[] = ["paidByParticipantId"];
	const people: DraftField[] = ["participantIds"];
	const split: DraftField[] = ["itemization", "splitMode", "shareAllocations"];
	const paid: DraftField[] = ["initialPaidParticipantIds"];
	const debt = [...amount, ...payer, ...people, ...split];
	const paidApart =
		[mine, theirs].every((content) => content.initialPaidParticipantIds.length === 0) ||
		debt.every((field) => sameField(field, mine, theirs));
	const money: DraftFieldGroup[] = !paidApart
		? [{ fields: [...debt, ...paid], label: "Monto, división y quién ya pagó" }]
		: [
				...(manual.length === 0
					? [
							{ fields: amount, label: "Monto" },
							{ fields: people, label: "Entre quiénes se divide" },
							{ fields: split, label: "Cómo se divide" },
						]
					: [
							{
								fields: [...amount, ...(open ? payer : []), ...people, ...split],
								label: "Monto y división",
							},
						]),
				...(open ? [] : [{ fields: payer, label: "Quién pagó" }]),
				{ fields: paid, label: "Quién ya pagó su parte" },
			];
	return [
		{ fields: ["name"], label: "Nombre del gasto" },
		{ fields: ["kindId"], label: "Categoría" },
		...money,
		{ fields: ["expenseDate"], label: "Fecha" },
		{ fields: ["description"], label: "Descripción" },
		{ fields: ["sendEmailNotifications"], label: "Notificaciones por correo" },
		{
			fields: ["currency", "folio", "merchantName", "merchantRut", "receiptType"],
			label: "Datos de la boleta",
		},
	];
}

/** The open form, conflict choices and Back must agree about which edits need a decision. */
export function compareRevisions(
	opened: ExpenseDraft,
	mine: ExpenseDraftContent,
	latest: ExpenseDraft,
	edit?: DraftEdit,
): DraftComparison {
	const original = storedContent(opened);
	const base = edit ? storedContent(edit.from) : original;
	const theirs = storedContent(latest);
	// If there are unseen revisions we cannot tell whether a collaborator undid our
	// edit. With one new revision, only a change since opening or confirming it matters.
	const disputed = edit?.fields.filter(
		(field) =>
			latest.version > edit.from.version + 1 ||
			!sameField(field, original, base) ||
			!sameField(field, base, theirs),
	);
	return compareDrafts(base, mine, theirs, disputed);
}

/** Compares two versions that both started from `base`. */
export function compareDrafts(
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	disputed: DraftField[] = [],
): DraftComparison {
	const comparison: DraftComparison = { mine: [], overlapping: [], theirs: [] };
	for (const group of fieldGroups(mine, theirs)) {
		const differs = (left: ExpenseDraftContent, right: ExpenseDraftContent) =>
			group.fields.some((field) => !sameField(field, left, right));
		if (!differs(mine, theirs)) continue;
		if (group.fields.some((field) => disputed.includes(field))) comparison.overlapping.push(group);
		else if (!differs(base, theirs)) comparison.mine.push(group);
		else if (!differs(base, mine)) comparison.theirs.push(group);
		else comparison.overlapping.push(group);
	}
	return comparison;
}

/** Their version, with the given groups taken from mine. */
export function mergeDrafts(
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	keepMine: DraftFieldGroup[],
): ExpenseDraftContent {
	return {
		...theirs,
		...Object.fromEntries(
			keepMine.flatMap((group) => group.fields.map((field) => [field, mine[field]])),
		),
	};
}

/** Puts what was written after `sent` on top of a newer stored version. The latest edit wins. */
export function carryLaterEdits(
	sent: ExpenseDraftContent,
	latest: ExpenseDraftContent,
	stored: ExpenseDraftContent,
): ExpenseDraftContent {
	const later = fieldGroups(latest, stored).filter((group) =>
		group.fields.some((field) => !sameField(field, sent, latest)),
	);
	return later.length === 0 ? stored : mergeDrafts(latest, stored, later);
}
