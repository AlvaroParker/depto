import type { ExpenseFieldValues } from "@/components/expenses/expense-fields";
import type { ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";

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

export function sameField(
	field: DraftField,
	left: ExpenseDraftContent,
	right: ExpenseDraftContent,
): boolean {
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

/**
 * Amounts written by hand must add up to the total for a specific set of people, and in an open
 * account they also depend on who paid. Mixing those from two versions would produce a split that
 * nobody wrote.
 */
function fieldGroups(mine: ExpenseDraftContent, theirs: ExpenseDraftContent): DraftFieldGroup[] {
	const manual = [mine, theirs].filter(manualSplit);
	const open = manual.some((content) => content.splitMode === "open");
	const amount: DraftField[] = ["amountMinor"];
	const payer: DraftField[] = ["paidByParticipantId"];
	const people: DraftField[] = ["participantIds"];
	const split: DraftField[] = ["itemization", "splitMode", "shareAllocations"];
	const money: DraftFieldGroup[] = [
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
	];
	return [
		{ fields: ["name"], label: "Nombre del gasto" },
		{ fields: ["kindId"], label: "Categoría" },
		...money,
		{ fields: ["initialPaidParticipantIds"], label: "Quién ya pagó su parte" },
		{ fields: ["expenseDate"], label: "Fecha" },
		{ fields: ["description"], label: "Descripción" },
		{ fields: ["sendEmailNotifications"], label: "Notificaciones por correo" },
		{
			fields: ["currency", "folio", "merchantName", "merchantRut", "receiptType"],
			label: "Datos de la boleta",
		},
	];
}

/** Compares two versions that both started from `base`. */
export function compareDrafts(
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
): DraftComparison {
	const comparison: DraftComparison = { mine: [], overlapping: [], theirs: [] };
	for (const group of fieldGroups(mine, theirs)) {
		const differs = (left: ExpenseDraftContent, right: ExpenseDraftContent) =>
			group.fields.some((field) => !sameField(field, left, right));
		if (!differs(mine, theirs)) continue;
		if (!differs(base, theirs)) comparison.mine.push(group);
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
	const merged: ExpenseDraftContent = {
		...theirs,
		...Object.fromEntries(
			keepMine.flatMap((group) => group.fields.map((field) => [field, mine[field]])),
		),
	};
	// The form only offers "ya pagó" for people who still owe a part.
	const owing = new Set([
		...merged.participantIds,
		...(merged.itemization?.items ?? []).flatMap((item) => item.participantIds ?? []),
	]);
	return {
		...merged,
		initialPaidParticipantIds: merged.initialPaidParticipantIds.filter(
			(id) => owing.has(id) && id !== merged.paidByParticipantId,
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
