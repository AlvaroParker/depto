import type {
	ExpenseFieldValues,
	FormExtras,
	UnusedReceipt,
} from "@/components/expenses/expense-fields";
import type { ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";
import type { Participant } from "@/lib/types/participant";
import { type DraftLine, sameLineContent } from "@/lib/util/draft-lines";
import {
	changedObligations,
	DEBT_FIELDS,
	manualAmounts,
	unsettledMarks,
} from "@/lib/util/expense-shares";
import { mergeReceiptLines, withLineIds } from "@/lib/util/receipt-lines";

export type DraftField = keyof ExpenseDraftContent;

/** Fields that only make sense together, so a person keeps or drops them as one. */
export interface DraftFieldGroup {
	fields: DraftField[];
	label: string;
	/** Parts of the receipt decided here. Its other lines are decided apart. */
	receipt?: { lineIds: string[]; order: ReadonlyMap<string, number> } | "discount";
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

/** Keep the stored manual amounts intact, including partial or conflicting older entries. */
export function storedContent({ content }: ExpenseDraft): ExpenseDraftContent {
	return {
		...content,
		amountMinor: content.amountMinor || null,
		// An unfinished allocation needs an explicit amount, even when it will be zero.
		shareAllocations: content.splitMode === "equal" ? [] : content.shareAllocations,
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
		merchantName: content.merchantName ?? "",
		name: content.name ?? "",
		participantIds: content.participantIds,
		payerId: content.paidByParticipantId ?? "",
		sendEmailNotifications: content.sendEmailNotifications,
		shareAmounts: manualAmounts(content),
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

/**
 * What a save sends. The server does not move payment marks to other amounts by itself, so a change
 * to the division also says who is marked in the form, even when they are the same people.
 */
export function draftPatch(
	content: ExpenseDraftContent,
	stored: ExpenseDraftContent,
): Partial<ExpenseDraftContent> {
	const patch = changedFields(content, stored);
	// The server may have confirmed a later manual split while this receipt
	// was already being edited. Receipt saves never change the hidden split.
	if (content.itemization) {
		delete patch.splitMode;
		delete patch.shareAllocations;
	} else if (stored.splitMode === "equal" && content.splitMode !== "equal") {
		// An equal split hides any manual amounts left in storage. Switching back
		// must replace those too, even when every input was deliberately cleared.
		patch.shareAllocations = content.shareAllocations;
	}
	const { initialPaidParticipantIds } = content;
	return initialPaidParticipantIds.length > 0 && DEBT_FIELDS.some((field) => field in patch)
		? { ...patch, initialPaidParticipantIds }
		: patch;
}

export function sameReceipt(left: ExpenseDraft, right: ExpenseDraft): boolean {
	return (
		left.receipt?.uploadId === right.receipt?.uploadId &&
		left.receipt?.filename === right.receipt?.filename &&
		left.receipt?.contentType === right.receipt?.contentType &&
		left.receipt?.sizeBytes === right.receipt?.sizeBytes
	);
}

/** Only one PATCH can win on a version. Retrying from that version keeps the same edit ID. */
export interface DraftEdit {
	id: string;
	from: ExpenseDraft;
	/** The payment choices this submission would confirm. */
	reviewedPayments?: string[];
	/** A field restored to its original value can be an intentional reversal of an uncertain write. */
	fields: DraftField[];
}

export function holdsEdit(draft: ExpenseDraft, edit?: DraftEdit): boolean {
	return Boolean(edit && draft.version === edit.from.version + 1 && draft.lastEditId === edit.id);
}

const SPLIT = ["itemization", "splitMode", "shareAllocations"] as const satisfies DraftField[];
const PEOPLE_LABEL = "Entre quiénes se divide";

const isForEveryone = (line: DraftLine | undefined) => Boolean(line && !line.participantIds);

/**
 * «Todos» and an equal split mean the people their author was looking at. When the versions divide
 * between different people, a split changed in either one stays with its own people. Otherwise a cost
 * could reach someone who was not on screen. An equal split that was always equal has no lines to
 * mix, so there the people are still decided apart.
 */
function splitNeedsPeople(
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
): boolean {
	const versions = [mine, theirs];
	return (
		!sameField("participantIds", mine, theirs) &&
		[base, ...versions].some(({ itemization }) => itemization) &&
		versions.some(({ itemization }) => !itemization || itemization.items.some(isForEveryone)) &&
		versions.some((version) => SPLIT.some((field) => !sameField(field, base, version)))
	);
}

/**
 * Amounts written by hand must add up to the total for a specific set of people, and in an open
 * account they also depend on who paid. Mixing those from two versions would produce a split that
 * nobody wrote.
 *
 * "Ya pagó" means a person paid their part, as it was, to whoever paid the expense. So once someone
 * is marked in either version, the marks stay with the amounts and the payer they were made for.
 */
function fieldGroups(
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
): DraftFieldGroup[] {
	const manual = [mine, theirs].filter(manualSplit);
	const open = manual.some((content) => content.splitMode === "open");
	const amount: DraftField[] = ["amountMinor"];
	const payer: DraftField[] = ["paidByParticipantId"];
	const people: DraftField[] = ["participantIds"];
	const split: DraftField[] = [...SPLIT];
	const paid: DraftField[] = ["initialPaidParticipantIds"];
	const paidApart =
		[mine, theirs].every((content) => content.initialPaidParticipantIds.length === 0) ||
		DEBT_FIELDS.every((field) => sameField(field, mine, theirs));
	const money: DraftFieldGroup[] = !paidApart
		? [{ fields: [...DEBT_FIELDS, ...paid], label: "Monto, división y quién ya pagó" }]
		: [
				...(manual.length === 0
					? [
							{ fields: amount, label: "Monto" },
							...(splitNeedsPeople(base, mine, theirs)
								? [{ fields: [...people, ...split], label: "Entre quiénes y cómo se divide" }]
								: [
										{ fields: people, label: PEOPLE_LABEL },
										{ fields: split, label: "Cómo se divide" },
									]),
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
		{ fields: ["merchantName"], label: "Comercio" },
		{
			fields: ["currency", "folio", "merchantRut", "receiptType"],
			label: "Datos de la boleta",
		},
	];
}

function householdOrder(...groups: Participant[][]) {
	return [
		...new Set(
			groups
				.flat()
				.sort((a, b) => a.sortOrder - b.sortOrder)
				.map(({ id }) => id),
		),
	];
}

/** Identical checkboxes can refer to different payments. Compare the amount,
 * creditor and paid status for each decision, ignoring unrelated edits. */
function paymentChanges(
	left: ExpenseDraftContent,
	right: ExpenseDraftContent,
	ids: string[],
	order: string[],
) {
	const changed = new Set(
		changedObligations(left, right, ids, order).map(({ participantId }) => participantId),
	);
	for (const id of ids) {
		if (
			left.initialPaidParticipantIds.includes(id) !== right.initialPaidParticipantIds.includes(id)
		)
			changed.add(id);
	}
	return changed;
}

/** The open form, conflict choices and Back must agree about which edits need a decision. */
export function compareRevisions(
	opened: ExpenseDraft,
	mine: ExpenseDraftContent,
	latest: ExpenseDraft,
	edit?: DraftEdit,
	reviewedPayments: string[] = [],
	people: Participant[] = [],
): DraftComparison & { paymentChoices: string[] } {
	const original = storedContent(opened);
	const base = edit && edit.from.version !== opened.version ? storedContent(edit.from) : original;
	const theirs = storedContent(latest);
	// If there are unseen revisions we cannot tell whether a collaborator undid our
	// edit. With one new revision, only a change since opening or confirming it matters.
	const disputed =
		edit?.fields.filter(
			(field) =>
				latest.version > edit.from.version + 1 ||
				!sameField(field, original, base) ||
				!sameField(field, base, theirs),
		) ?? [];
	const order = householdOrder(
		people,
		opened.participants,
		edit?.from.participants ?? [],
		latest.participants,
	);
	const payments = paymentChanges(
		mine,
		theirs,
		[...new Set([...mine.initialPaidParticipantIds, ...theirs.initialPaidParticipantIds])],
		order,
	);
	if (payments.size) {
		const sameDivision = DEBT_FIELDS.every((field) => sameField(field, mine, theirs));
		const differs = (id: string) => payments.has(id);
		const contested = (base === original ? [base] : [base, original]).some((before) => {
			// Restoring the original choice is an edit too, even if another person
			// also changed a product or the answer to our save was still on the way.
			const marked = before.initialPaidParticipantIds;
			if (
				reviewedPayments.some(
					(id) =>
						differs(id) && marked.includes(id) === mine.initialPaidParticipantIds.includes(id),
				)
			)
				return true;
			// On different divisions the whole financial choice stays together.
			// On identical ones, check what each prior payment was meant to settle.
			if (!sameDivision || !marked.some(differs)) return false;
			return (
				marked.some((id) => reviewedPayments.includes(id) && differs(id)) ||
				unsettledMarks(before, mine, order).some(({ participantId }) => differs(participantId))
			);
		});
		if (contested) disputed.push("initialPaidParticipantIds");
	}
	const comparison = compareDrafts(base, mine, theirs, disputed);
	const chosePayments = comparison.overlapping.some((group) =>
		group.fields.includes("initialPaidParticipantIds"),
	);
	return { ...comparison, paymentChoices: chosePayments ? [...payments] : [] };
}

/** One number per line in all these versions, so a line has the same name wherever it appears. */
export function lineNumbers(...versions: ExpenseDraftContent[]): Map<string, number> {
	const numbers = new Map<string, number>();
	for (const { itemization } of versions)
		for (const { id } of itemization ? withLineIds(itemization).items : [])
			if (id && !numbers.has(id)) numbers.set(id, numbers.size + 1);
	return numbers;
}

/** Moving a product or inserting it between existing ones can move a discount peso. */
export function changedLineOrder(
	ids: Iterable<string | undefined>,
	numbers: ReadonlyMap<string, number>,
) {
	let previous = 0;
	for (const id of ids) {
		const position = id === undefined ? undefined : numbers.get(id);
		if (position === undefined || position < previous) return true;
		previous = position;
	}
	return false;
}

type RecordChange = (group: DraftFieldGroup, mineChanged: boolean, theirsChanged: boolean) => void;

/** Keep whole splits together when changing modes or confirming who already paid. */
function compareReceipt(
	group: DraftFieldGroup,
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	record: RecordChange,
): boolean {
	if (
		!base.itemization ||
		!mine.itemization ||
		!theirs.itemization ||
		mine.initialPaidParticipantIds.length ||
		theirs.initialPaidParticipantIds.length ||
		!sameField("splitMode", mine, theirs) ||
		!sameField("shareAllocations", mine, theirs)
	)
		return false;
	const receipts = [base.itemization, mine.itemization, theirs.itemization];
	const lines = receipts.map(({ items }) => new Map(items.map((item) => [item.id, item])));
	// Legacy receipts without a unique identity per line must be chosen as a whole.
	if (lines.some((map, i) => map.has(undefined) || map.size !== receipts[i].items.length))
		return false;
	const [before, own, latest] = lines;
	const numbers = lineNumbers(base, theirs, mine);
	// Receipt order breaks rounding ties. If a client reordered the receipt, keep that decision
	// with the whole split rather than interleaving lines from two incompatible orders.
	if (changedLineOrder(own.keys(), numbers) || changedLineOrder(latest.keys(), numbers))
		return false;
	const changedIn = (version: typeof before, id: string) =>
		!sameLineContent(before.get(id), version.get(id));
	const withPeople = new Set<string>();
	if (group.fields.includes("participantIds")) {
		// Even the same line in both versions is for other people. A line nobody touched only follows
		// whoever changed the people while looking at it.
		for (const id of numbers.keys())
			if (
				(changedIn(own, id) || changedIn(latest, id)) &&
				(isForEveryone(own.get(id)) || isForEveryone(latest.get(id)))
			)
				withPeople.add(id);
		const lineIds = [...withPeople];
		record(
			{
				fields: ["participantIds"],
				...(lineIds.length
					? { label: group.label, receipt: { lineIds, order: numbers } }
					: { label: PEOPLE_LABEL }),
			},
			!sameField("participantIds", base, mine) || lineIds.some((id) => changedIn(own, id)),
			!sameField("participantIds", base, theirs) || lineIds.some((id) => changedIn(latest, id)),
		);
	}
	for (const [id, number] of numbers) {
		if (withPeople.has(id) || sameLineContent(own.get(id), latest.get(id))) continue;
		record(
			{ fields: [], label: `Línea ${number}`, receipt: { lineIds: [id], order: numbers } },
			changedIn(own, id),
			changedIn(latest, id),
		);
	}
	if (mine.itemization.discountMinor !== theirs.itemization.discountMinor) {
		record(
			{ fields: [], label: "Descuento global", receipt: "discount" },
			base.itemization.discountMinor !== mine.itemization.discountMinor,
			base.itemization.discountMinor !== theirs.itemization.discountMinor,
		);
	}
	return true;
}

/** Compares two versions that both started from `base`. */
export function compareDrafts(
	base: ExpenseDraftContent,
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	disputed: DraftField[] = [],
): DraftComparison {
	const comparison: DraftComparison = { mine: [], overlapping: [], theirs: [] };
	function record(group: DraftFieldGroup, mineChanged: boolean, theirsChanged: boolean) {
		const contested =
			group.fields.some((field) => disputed.includes(field)) ||
			(Boolean(group.receipt) && disputed.includes("itemization"));
		if (contested) comparison.overlapping.push(group);
		else if (!theirsChanged) comparison.mine.push(group);
		else if (!mineChanged) comparison.theirs.push(group);
		else comparison.overlapping.push(group);
	}
	for (const group of fieldGroups(base, mine, theirs)) {
		const differs = (left: ExpenseDraftContent, right: ExpenseDraftContent) =>
			group.fields.some((field) => !sameField(field, left, right));
		if (!differs(mine, theirs)) continue;
		if (group.fields.includes("itemization") && compareReceipt(group, base, mine, theirs, record))
			continue;
		record(group, differs(base, mine), differs(base, theirs));
	}
	return comparison;
}

/**
 * What the form keeps when it starts again with other content. A payment mark taken back only means
 * something for the division it was on. Lines waiting behind another split have no place next to
 * the lines of the new content, so callers ask before replacing them.
 */
export function carryExtras(
	extras: FormExtras | undefined,
	mine: ExpenseDraftContent,
	next: ExpenseDraftContent,
	people: Participant[],
): FormExtras | undefined {
	if (!extras) return;
	const sameDivision = ([...DEBT_FIELDS, "initialPaidParticipantIds"] as const).every((field) =>
		sameField(field, mine, next),
	);
	const changed = paymentChanges(mine, next, extras.reviewedPayments, householdOrder(people));
	return {
		...extras,
		reopenedMarks: sameDivision ? extras.reopenedMarks : [],
		reviewedPayments: extras.reviewedPayments.filter((id) => !changed.has(id)),
		unusedReceipt: next.itemization ? undefined : extras.unusedReceipt,
	};
}

/**
 * The lines waiting behind another split would give way to the receipt in `next`, and no version
 * has them. Switching away from a stored receipt leaves its own lines waiting, which is no loss.
 */
export function losesUnusedReceipt(
	extras: FormExtras | undefined,
	next: ExpenseDraftContent,
	stored: ExpenseDraftContent,
): boolean {
	const unused = extras?.unusedReceipt;
	if (!unused || !next.itemization) return false;
	return (
		Object.keys(unused.unreadable).length > 0 ||
		![next, stored].some(
			(version) =>
				sameLines(version.itemization, unused.itemization) &&
				(!unused.itemization.items.some(isForEveryone) ||
					sameField("participantIds", version, {
						...version,
						participantIds: unused.participantIds,
					})),
		)
	);
}

/** The same lines someone agreed to leave out of a save. What they wrote since is not. */
export function isLeftOut(extras: FormExtras | undefined, leftOut: UnusedReceipt | undefined) {
	return Boolean(leftOut && JSON.stringify(extras?.unusedReceipt) === JSON.stringify(leftOut));
}

/** Text or lines that no stored version has, because they are never sent. */
export function hasUnsentReceipt(extras: FormExtras | undefined): boolean {
	return Boolean(extras?.pastedText || extras?.unusedReceipt);
}

/** Their version, with the given groups taken from mine. */
export function mergeDrafts(
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	keepMine: DraftFieldGroup[],
): ExpenseDraftContent {
	const merged = {
		...theirs,
		...Object.fromEntries(
			keepMine.flatMap((group) => group.fields.map((field) => [field, mine[field]])),
		),
	};
	const parts = keepMine.flatMap(({ receipt }) => (receipt ? [receipt] : []));
	if (parts.length && mine.itemization && theirs.itemization) {
		const lines = parts.filter((part) => part !== "discount");
		merged.itemization = {
			discountMinor: parts.includes("discount")
				? mine.itemization.discountMinor
				: theirs.itemization.discountMinor,
			items: lines.length
				? mergeReceiptLines(
						mine.itemization.items,
						theirs.itemization.items,
						new Set(lines.flatMap((part) => part.lineIds)),
						lines[0].order.keys(),
					)
				: theirs.itemization.items,
		};
	}
	return merged;
}

/** Puts what was written after `sent` on top of a newer stored version. The latest edit wins. */
export function carryLaterEdits(
	sent: ExpenseDraftContent,
	latest: ExpenseDraftContent,
	stored: ExpenseDraftContent,
): ExpenseDraftContent {
	const { mine, overlapping } = compareDrafts(sent, latest, stored);
	const later = [...mine, ...overlapping];
	return later.length === 0 ? stored : mergeDrafts(latest, stored, later);
}
