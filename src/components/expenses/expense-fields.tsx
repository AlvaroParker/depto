"use client";

import {
	BadgeCheck,
	Check,
	CircleAlert,
	Equal,
	HandCoins,
	Mail,
	ReceiptText,
	SlidersHorizontal,
	UsersRound,
} from "lucide-react";
import { type ReactNode, type Ref, useCallback, useMemo, useState } from "react";
import {
	decidePayments,
	type PaymentDecision,
	pendingDecisions,
} from "@/components/expenses/draft-payments";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import {
	type PendingPaste,
	ReceiptEditor,
	type ReceiptEditorHandle,
} from "@/components/expenses/receipt-editor";
import type { ReceiptOriginal } from "@/components/expenses/receipt-original";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { type AppliedPreset, SplitPresetPicker } from "@/components/expenses/split-preset-picker";
import { Field, TextareaField } from "@/components/ui/field";
import { FORM_COLUMN } from "@/lib/const/layout";
import type { PresetAllocation, PresetCatalog, SplitPreset } from "@/lib/split-presets";
import type { ExpenseShareAllocation, ExpenseSplitMode } from "@/lib/types/expense";
import type {
	DraftItemization,
	ExpenseDraftContent,
	ExpenseDraftPatch,
} from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { compactProduct } from "@/lib/types/product";
import { CLP_INPUT_ERROR, parseClpAmount } from "@/lib/util/clp-input";
import {
	equalShares,
	manualAmounts,
	paidWithoutAmountError,
	type Shares,
} from "@/lib/util/expense-shares";
import { formatMoney } from "@/lib/util/format";
import { participantNames } from "@/lib/util/participant-names";
import { cn } from "@/lib/util/cn";
import {
	blankLine,
	divisionKey,
	isBlankLine,
	isCharge,
	RECEIPT_DISCOUNT_ID,
	receiptReadyForPayment,
	sumReceipt,
	type UnreadableAmounts,
	unreadableFields,
	withLineIds,
} from "@/lib/util/receipt-lines";

/** `products` is not a stored split mode: the lines of the receipt decide each share. */
type SplitChoice = ExpenseSplitMode | "products";

const splitChoices: Array<{
	description: string;
	icon: typeof Equal;
	label: string;
	value: SplitChoice;
}> = [
	{
		description: "Calculamos partes iguales y distribuimos cualquier peso restante.",
		icon: Equal,
		label: "Partes iguales",
		value: "equal",
	},
	{
		description: "Copia la boleta y elige quién comparte cada producto.",
		icon: ReceiptText,
		label: "Por productos",
		value: "products",
	},
	{
		description: "Define un monto exacto para cada persona antes de guardar.",
		icon: SlidersHorizontal,
		label: "Montos específicos",
		value: "custom",
	},
	{
		description: "Cada persona puede ajustar su parte pendiente; quien pagó cubre el resto.",
		icon: HandCoins,
		label: "Cuenta abierta",
		value: "open",
	},
];

/** An option that cannot be changed, either by its own rule or because the form is being saved. */
const CLOSED_OPTION = "has-disabled:cursor-not-allowed has-disabled:opacity-60";

const paidInputId = (participantId: string) => `paid-${participantId}`;
const paidErrorId = (participantId: string) => `paid-${participantId}-error`;
const paidNoticeId = (participantId: string) => `paid-${participantId}-notice`;

/** Local text that cannot be represented by a stored peso amount. */
export interface InvalidAmounts {
	/** The last total that could be read, which is what the parts were split from. */
	previousTotal?: number;
	receipt?: UnreadableAmounts;
	total?: string;
	shares: Record<string, string>;
}

/** Someone already paid this amount to whoever paid the expense. */
export interface PaidMark {
	amountMinor: number | null;
	participantId: string;
	payerId: string;
}

/** What was written for the receipt before another split was chosen, readable or not. */
export interface UnusedReceipt {
	itemization: DraftItemization;
	/** Who «Todos» meant when the lines were last visible. */
	participantIds: string[];
	unreadable: UnreadableAmounts;
}

/**
 * What a form holds besides the fields of the expense. It stays in this tab's memory: text from a
 * receipt is only stored as the lines someone added.
 */
export interface FormExtras {
	/** Pasted lines nobody has added yet. */
	pastedText: string;
	/** Payment marks taken back because what they settled changed. */
	reopenedMarks: PaidMark[];
	/** People whose payment decision was revisited during this edit. Never sent to the server. */
	reviewedPayments: PaymentDecision[];
	/** Waits in «Por productos» while another split is chosen. */
	unusedReceipt?: UnusedReceipt;
}

export interface ExpenseFieldValues {
	amountMinor: number | null;
	description: string;
	expenseDate: string;
	/** Kept from before this form started again. */
	extras?: FormExtras;
	initialPaidParticipantIds: string[];
	invalidAmounts?: InvalidAmounts;
	/** Receipt lines decide the split themselves, so they replace the split controls. */
	itemization?: DraftItemization | null;
	kindId: string;
	merchantName: string;
	merchantRut: string;
	name: string;
	participantIds: string[];
	payerId: string;
	sendEmailNotifications: boolean;
	shareAmounts: Record<string, number>;
	splitMode: ExpenseSplitMode;
}

/** Keep the stored rounding for the people still selected, including new defaults with a $0 share. */
function recordedAmountsFor(current: Shares, recorded: Shares): Shares {
	return Object.fromEntries(
		Object.entries(current).map(([id, amount]) => [id, recorded[id] ?? amount]),
	);
}

type RosterMember = Participant & { active?: boolean };

/** Only Apply replaces the membership snapshot. Retain each role's historical
 * participants, including names on receipt lines hidden behind another split. */
export function usePresetRoster(loaded: RosterMember[], eligiblePayers = loaded) {
	const [extended, setExtended] = useState<{
		from: Participant[];
		participants: RosterMember[];
		payers: RosterMember[];
	}>();
	const participants = extended?.from === loaded ? extended.participants : loaded;
	const payers = extended?.from === loaded ? extended.payers : eligiblePayers;
	function include(people: Participant[]) {
		const current = new Set(people.map(({ id }) => id));
		function withReviewedMembers(roster: Participant[]) {
			const former = roster
				.filter((person) => !current.has(person.id))
				.map((person) => ({ ...person, active: false }));
			return [...people, ...former].sort((a, b) => a.sortOrder - b.sortOrder);
		}
		setExtended({
			from: loaded,
			participants: withReviewedMembers(participants),
			payers: withReviewedMembers(payers),
		});
	}
	return { participants, payers, include };
}

/** State and rules shared by every form that describes an expense. */
export function useExpenseFields(
	initial: ExpenseFieldValues,
	members: Participant[],
	{
		financialFieldsLocked = false,
		payers = members,
		recordedShares,
	}: {
		financialFieldsLocked?: boolean;
		payers?: Participant[];
		/** What each person owes in a saved expense. It holds until something that decides it changes. */
		recordedShares?: Shares;
	} = {},
) {
	const names = useMemo(() => participantNames([...payers, ...members]), [payers, members]);
	const participants = useMemo(
		() => members.map((person) => ({ ...person, name: names.get(person.id)! })),
		[members, names],
	);
	const [name, setName] = useState(initial.name);
	const [merchantName, setMerchantName] = useState(initial.merchantName);
	const [description, setDescription] = useState(initial.description);
	const [expenseDate, setExpenseDate] = useState(initial.expenseDate);
	const [kindId, setKindId] = useState(initial.kindId);
	const [merchantRut, setMerchantRut] = useState(initial.merchantRut);
	const [sendEmailNotifications, setSendEmailNotifications] = useState(
		initial.sendEmailNotifications,
	);
	const [participantIds, setParticipantIds] = useState(initial.participantIds);
	const [payerId, setPayerId] = useState(initial.payerId);
	const [amountValue, setAmountValue] = useState(
		initial.invalidAmounts?.total ?? (initial.amountMinor ? String(initial.amountMinor) : ""),
	);
	// "30.000" passes through "30." and "30.0" while it is typed. The parts keep following this total
	// until the next one can be read.
	const [readableTotal, setReadableTotal] = useState(
		initial.invalidAmounts?.previousTotal ?? initial.amountMinor ?? 0,
	);
	const [splitMode, setSplitMode] = useState(initial.splitMode);
	// A stored manual amount can coincide with an equal split. Only rebalance amounts
	// this form generated itself, never a payment someone may already have recorded.
	const [enteredSplit, setEnteredSplit] = useState(initial.splitMode);
	// Generated amounts are numbers. Keep manual entries verbatim, even when incomplete.
	const [shareValues, setShareAmounts] = useState<Record<string, number | string>>(() => ({
		...initial.shareAmounts,
		...initial.invalidAmounts?.shares,
	}));
	// The lines stay here while another split is chosen, so trying one never loses them.
	const [lines, setLines] = useState(() => {
		const receipt = initial.itemization ?? initial.extras?.unusedReceipt?.itemization;
		return receipt ? withLineIds(receipt) : null;
	});
	const [byProducts, setByProducts] = useState(Boolean(initial.itemization));
	const [receiptPeople, setReceiptPeople] = useState(
		initial.extras?.unusedReceipt?.participantIds ?? initial.participantIds,
	);
	const [choosingPeople, setChoosingPeople] = useState(false);
	const itemization = byProducts ? lines : null;
	// Receipt amounts that are not whole pesos, kept as they were written until someone fixes them.
	const [unreadableAmounts, setUnreadableAmounts] = useState<UnreadableAmounts>(
		initial.itemization
			? (initial.invalidAmounts?.receipt ?? {})
			: (initial.extras?.unusedReceipt?.unreadable ?? {}),
	);
	// Text pasted but not added yet. Like the lines, it waits here while another split is chosen.
	const [pendingPaste, setPendingPaste] = useState<PendingPaste>(() => {
		const text = initial.extras?.pastedText ?? "";
		return { open: text !== "", text };
	});
	const pastedText = pendingPaste.text.trim() ? pendingPaste.text : "";
	const lineTotals = useMemo(
		() => (itemization ? sumReceipt(itemization, participantIds) : null),
		[itemization, participantIds],
	);
	// Only says where the amounts came from. The amounts themselves are the ones in the fields.
	const [appliedCopy, setAppliedCopy] = useState<Omit<AppliedPreset, "state"> | null>(null);
	/** Marks taken back because what they settled changed. The person decides again. */
	const [reopenedMarks, setReopenedMarks] = useState(initial.extras?.reopenedMarks ?? []);
	const [reviewedPayments, setReviewedPayments] = useState(initial.extras?.reviewedPayments ?? []);
	function rememberPayments(ids: string[]) {
		setReviewedPayments((current) => decidePayments(current, ids));
	}
	function draftSubmitted(content: ExpenseDraftContent) {
		if (content.itemization) return;
		// Further edits start from the split just submitted, even if the reply
		// is late or lost. This includes the payer's remainder and removed answers.
		setEnteredSplit(content.splitMode);
		if (content.splitMode === "equal") return;
		const next: Record<string, number | string> = {};
		for (const [id, amount] of Object.entries(manualAmounts(content))) {
			const text = shareValues[id];
			next[id] =
				typeof text === "string" && text.trim() && parseClpAmount(text) === amount ? text : amount;
		}
		setShareAmounts(next);
	}

	function draftSaved(sent = reviewedPayments) {
		// The answer can arrive with a later receipt request. Only settle choices
		// from the submitted edit, never what the person typed in the meantime.
		setReviewedPayments((current) => pendingDecisions(current, sent));
	}
	function reopenMarks(stale: PaidMark[]) {
		const ids = new Set(stale.map((mark) => mark.participantId));
		rememberPayments([...ids]);
		setPaidMarks((current) => current.filter((mark) => !ids.has(mark.participantId)));
		setReopenedMarks((current) => [
			...current.filter((mark) => !ids.has(mark.participantId)),
			...stale,
		]);
	}

	const parsedAmount = parseClpAmount(amountValue);
	const amountMinor = parsedAmount ?? 0;
	// Dividing an older receipt again can move its last peso, so its own shares are shown meanwhile.
	const division =
		recordedShares && itemization
			? divisionKey({
					amountMinor,
					itemization: {
						discountMinor: itemization.discountMinor,
						items: itemization.items.filter((item) => !isBlankLine(item, unreadableAmounts)),
					},
					participantIds,
				})
			: null;
	const [recordedDivision] = useState(division);
	const receiptTotals =
		lineTotals && recordedShares && division === recordedDivision
			? { ...lineTotals, shares: recordedAmountsFor(lineTotals.shares, recordedShares) }
			: lineTotals;
	const selectedParticipants = participants.filter((participant) =>
		participantIds.includes(participant.id),
	);
	const selectedParticipantIds = selectedParticipants.map((participant) => participant.id);
	const shareAmounts: Record<string, number> = {};
	const invalidShares = new Set<string>();
	if (!itemization && splitMode !== "equal") {
		for (const id of selectedParticipantIds) {
			if (splitMode === "open" && id === payerId) continue;
			const value = shareValues[id] ?? 0;
			const parsed = typeof value === "number" ? value : parseClpAmount(value);
			if (parsed === null) invalidShares.add(id);
			else shareAmounts[id] = parsed;
		}
	}
	const amountInvalid = parsedAmount === null;
	// A removed line can come back with its text, so only the lines on the receipt count.
	const invalidReceiptFields = itemization ? unreadableFields(itemization, unreadableAmounts) : [];
	const invalidFields = [
		...(amountInvalid ? ["amountMinor"] : []),
		...[...invalidShares].map((id) => `share-${id}`),
		...invalidReceiptFields,
	];
	const hasAmountErrors = invalidFields.length > 0;
	const invalidAmounts: InvalidAmounts | undefined = hasAmountErrors
		? {
				...(amountInvalid ? { previousTotal: readableTotal, total: amountValue } : {}),
				receipt: Object.fromEntries(
					invalidReceiptFields.map((field) => [field, unreadableAmounts[field]]),
				),
				shares: Object.fromEntries([...invalidShares].map((id) => [id, String(shareValues[id])])),
			}
		: undefined;
	function focusAmountError() {
		if (!hasAmountErrors) return false;
		document.getElementById(invalidFields[0])?.focus();
		return true;
	}
	function focusPaidError() {
		if (paidWithoutAmount.length === 0) return false;
		document.getElementById(paidInputId(paidWithoutAmount[0].id))?.focus();
		return true;
	}
	const openNonPayerTotal = selectedParticipants.reduce(
		(sum, participant) =>
			participant.id === payerId ? sum : sum + (shareAmounts[participant.id] ?? 0),
		0,
	);
	const openPayerAmount = (total: number) => Math.max(0, total - openNonPayerTotal);
	const resolvedShareAmounts: Shares = (() => {
		if (receiptTotals) return receiptTotals.shares;
		if (splitMode === "equal") return equalShares(amountMinor, selectedParticipantIds);
		if (splitMode === "open" && payerId) {
			return { ...shareAmounts, [payerId]: openPayerAmount(amountMinor) };
		}
		return shareAmounts;
	})();
	const linePeople = itemization?.items.flatMap((item) => item.participantIds ?? []) ?? [];
	// A partial measurement or printed unit price blocks saving, but does not change anyone's share.
	const hasMoneyErrors =
		hasAmountErrors &&
		(!itemization ||
			amountInvalid ||
			unreadableFields(itemization, unreadableAmounts, "money").length > 0);
	const sharesUnknown =
		hasMoneyErrors || Boolean(receiptTotals && !receiptReadyForPayment(receiptTotals, amountMinor));
	const paymentAmount = (id: string) => (sharesUnknown ? null : (resolvedShareAmounts[id] ?? 0));
	// A draft can arrive with marks before every product has an amount and recipients.
	// Never turn a provisional estimate into the amount someone confirmed.
	const [paidMarks, setPaidMarks] = useState<PaidMark[]>(() =>
		initial.initialPaidParticipantIds.map((participantId) => ({
			amountMinor: paymentAmount(participantId),
			participantId,
			payerId: initial.payerId,
		})),
	);
	const initialPaidParticipantIds = paidMarks.map((mark) => mark.participantId);
	// A saved mark can precede the person's first line. Keep it visible until the
	// amount or payer changes, including when a previously assigned share disappears.
	const staleMarks = itemization
		? paidMarks.filter(
				({ amountMinor: paid, participantId: id, payerId: to }) =>
					to !== payerId || paid !== paymentAmount(id),
			)
		: [];
	if (staleMarks.length > 0) reopenMarks(staleMarks);
	const paidWithoutAmount =
		sharesUnknown || amountMinor <= 0
			? []
			: participants.filter(
					({ id }) =>
						id !== payerId &&
						initialPaidParticipantIds.includes(id) &&
						(resolvedShareAmounts[id] ?? 0) === 0,
				);
	const allocatedTotal = selectedParticipants.reduce(
		(sum, participant) => sum + (resolvedShareAmounts[participant.id] ?? 0),
		0,
	);
	const manualAllocationInvalid =
		!itemization &&
		splitMode !== "equal" &&
		(hasAmountErrors || amountMinor <= 0 || allocatedTotal !== amountMinor);
	const appliedPreset: AppliedPreset | null = appliedCopy && {
		...appliedCopy,
		state:
			appliedCopy.amountMinor !== amountMinor && manualAllocationInvalid
				? "stale"
				: !manualAllocationInvalid &&
					  appliedCopy.amountMinor === amountMinor &&
					  selectedParticipantIds.length === Object.keys(appliedCopy.shares).length &&
					  selectedParticipantIds.every((id) => shareAmounts[id] === appliedCopy.shares[id])
					? "exact"
					: "adjusted",
	};
	const eligibleInitialPaidParticipants = participants.filter(
		(participant) =>
			// Someone already marked stays in the list, so the mark can always be removed.
			initialPaidParticipantIds.includes(participant.id) ||
			(participant.id !== payerId &&
				(participantIds.includes(participant.id) || linePeople.includes(participant.id))),
	);

	const nameOf = (id: string) => participants.find((person) => person.id === id)?.name;
	/** Why each mark was taken back, until the person is marked again or becomes the payer. */
	const reopenedNotices = reopenedMarks.flatMap((mark) => {
		const { amountMinor: paid, participantId: id, payerId: to } = mark;
		const name = nameOf(id);
		if (!name || id === payerId || initialPaidParticipantIds.includes(id)) return [];
		const current = participantIds.includes(id) || linePeople.includes(id) ? paymentAmount(id) : 0;
		if (paid === 0 || paid === null) {
			if (current === 0) return [];
			const message =
				current === null
					? `Quitamos la marca de pago de ${name}. Completa la división y confirma si ya pagó su parte.`
					: `Marcaste a ${name} cuando su parte aún no tenía monto. Confirma si ya la pagó.`;
			return [{ id, message }];
		}
		const before = `${name} había pagado ${formatMoney(paid)}`;
		if (current === null)
			return [
				{ id, message: `${before}. Completa la división para saber cuánto le corresponde ahora.` },
			];
		if (current === 0)
			return [
				{
					id,
					message: `${before} y ya no tiene una parte. Si vuelve a tener una, confirma si la pagó.`,
				},
			];
		const message =
			to !== payerId && nameOf(to) && nameOf(payerId)
				? `${before} a ${nameOf(to)}, pero ahora el gasto lo pagó ${nameOf(payerId)}. Confirma de nuevo si ya le pagó.`
				: `${before}. Confirma de nuevo si ya pagó su parte.`;
		return [{ id, message }];
	});

	const changeItemization = useCallback(
		(update: (current: DraftItemization) => DraftItemization) =>
			setLines((current) => current && update(current)),
		[],
	);

	const changeUnreadable = useCallback(
		(field: string, text: string | undefined) =>
			setUnreadableAmounts((current) =>
				current[field] === text ? current : { ...current, [field]: text },
			),
		[],
	);

	/** Nobody wrote these parts: they are still the equal ones for the last readable total. */
	function splitIsAutomatic() {
		if (enteredSplit !== "equal" || invalidShares.size > 0) return false;
		const equal = equalShares(readableTotal, selectedParticipantIds);
		return selectedParticipantIds.every(
			(id) => (splitMode === "open" && id === payerId) || shareAmounts[id] === equal[id],
		);
	}

	function changeAmount(nextValue: string) {
		setAmountValue(nextValue);
		const nextAmount = parseClpAmount(nextValue);
		if (nextAmount === null) return;
		setReadableTotal(nextAmount);
		if (splitMode !== "equal" && splitIsAutomatic())
			setShareAmounts(nextAmount > 0 ? equalShares(nextAmount, selectedParticipantIds) : {});
	}

	function changeSplitMode(nextMode: ExpenseSplitMode) {
		if (financialFieldsLocked) return;
		const nextParticipantIds =
			nextMode === "open" && payerId && !participantIds.includes(payerId)
				? [...participantIds, payerId]
				: participantIds;
		if (nextParticipantIds !== participantIds) setParticipantIds(nextParticipantIds);
		// Trying another mode does not replace the last manual answers. A
		// computed remainder only applies to a visible, answered open split.
		if (splitMode === "equal" && nextMode !== "equal" && enteredSplit === "equal") {
			const people = participants
				.map(({ id }) => id)
				.filter((id) => nextParticipantIds.includes(id));
			// No total means no generated answers. A stored zero is an explicit exemption.
			setShareAmounts(readableTotal > 0 ? equalShares(readableTotal, people) : {});
		} else if (
			!itemization &&
			splitMode === "open" &&
			nextMode === "custom" &&
			enteredSplit !== "custom" &&
			payerId &&
			shareValues[payerId] !== undefined &&
			shareValues[payerId] !== "" &&
			amountMinor > 0
		) {
			setShareAmounts((current) => ({ ...current, [payerId]: openPayerAmount(readableTotal) }));
		}
		if (nextMode !== "custom") setAppliedCopy(null);
		setSplitMode(nextMode);
	}

	function changePayer(nextPayerId: string) {
		// The open remainder belongs to the role. When the payer changes, leave
		// each person's own answer (including a missing amount) in the manual fields.
		if (
			!itemization &&
			splitMode === "open" &&
			nextPayerId &&
			!participantIds.includes(nextPayerId)
		) {
			setParticipantIds((current) => [...current, nextPayerId]);
		}
		setPayerId(nextPayerId);
		// With receipt lines, every mark made for another payer is taken back and explained. That
		// includes the new payer's own, in case they were chosen by mistake.
		if (!itemization)
			setPaidMarks((current) => current.filter((mark) => mark.participantId !== nextPayerId));
	}

	function toggleParticipant(participantId: string, selected: boolean) {
		const next = selected
			? [...participantIds, participantId]
			: participantIds.filter((id) => id !== participantId);
		setParticipantIds(next);
		if (!itemization && !selected)
			setPaidMarks((current) => current.filter((mark) => mark.participantId !== participantId));
	}

	function changeShareAmount(participantId: string, value: string) {
		setEnteredSplit(splitMode);
		setShareAmounts((current) => ({ ...current, [participantId]: value }));
		if (parseClpAmount(value) === 0) togglePaid(participantId, false);
	}

	function applyPreset(snapshot: PresetAllocation, { id, name, version }: SplitPreset) {
		const shares = Object.fromEntries(
			snapshot.shareAllocations.map(({ participantId, shareAmountMinor }) => [
				participantId,
				shareAmountMinor,
			]),
		);
		changeSplitChoice(snapshot.splitMode);
		setAppliedCopy({ amountMinor, id, name, shares, version });
		setParticipantIds(snapshot.participantIds);
		setShareAmounts(shares);
		setEnteredSplit(snapshot.splitMode);
		setPaidMarks([]);
	}

	function togglePaid(participantId: string, paid: boolean) {
		const others = (marks: PaidMark[]) =>
			marks.filter((mark) => mark.participantId !== participantId);
		const amount = paymentAmount(participantId);
		if (paid && !amount) return;
		if (paid || initialPaidParticipantIds.includes(participantId))
			rememberPayments([participantId]);
		setPaidMarks((current) => [
			...others(current),
			...(paid ? [{ amountMinor: amount, participantId, payerId }] : []),
		]);
		setReopenedMarks(others);
	}

	function changeSplitChoice(choice: SplitChoice, usePeople?: "receipt" | "current") {
		if (financialFieldsLocked) return;
		if (choice === "products" && !byProducts) {
			// A different split can change the recipients while these lines are out of sight.
			if (
				!usePeople &&
				unusedReceipt?.itemization.items.some((line) => !line.participantIds) &&
				(receiptPeople.length !== participantIds.length ||
					receiptPeople.some((id) => !participantIds.includes(id)))
			) {
				setChoosingPeople(true);
				return;
			}
			if (usePeople === "receipt") setParticipantIds(receiptPeople);
			setChoosingPeople(false);
		} else if (byProducts && choice !== "products") {
			setReceiptPeople(participantIds);
		}
		// Dividing by products, or no longer doing it, is another division even for the same amounts.
		if ((choice === "products") !== byProducts)
			reopenMarks(
				paidMarks.map((mark) => ({
					...mark,
					amountMinor: paymentAmount(mark.participantId),
					payerId,
				})),
			);
		setByProducts(choice === "products");
		// Coming back to the lines leaves the focus on this choice.
		setPendingPaste((current) => ({ ...current, focus: false }));
		if (choice === "products") {
			setLines((current) => current ?? { discountMinor: null, items: [blankLine()] });
			return;
		}
		changeSplitMode(choice);
	}

	/** Lines written before another split was chosen. Saving now leaves them out. */
	const unusedLines = itemization
		? []
		: (lines?.items.filter((item) => !isBlankLine(item, unreadableAmounts)) ?? []);
	const unusedLineCount = unusedLines.length;
	const unusedDiscount = Boolean(
		!itemization &&
		lines &&
		(lines.discountMinor || unreadableAmounts[RECEIPT_DISCOUNT_ID] !== undefined),
	);
	const unusedReceipt: UnusedReceipt | undefined =
		lines && (unusedLineCount > 0 || unusedDiscount)
			? {
					itemization: { ...lines, items: unusedLines },
					participantIds: receiptPeople,
					unreadable: Object.fromEntries(
						unreadableFields(lines, unreadableAmounts).map((field) => [
							field,
							unreadableAmounts[field],
						]),
					),
				}
			: undefined;

	/** Once another split was saved without what was written for the receipt, as someone agreed. */
	function dropUnusedReceipt() {
		setLines(null);
		setUnreadableAmounts({});
	}

	/**
	 * Asks before saving another division leaves out what was written for the receipt. While the lines
	 * are shown, their editor is the one that asks. Saying no goes to the text nobody added.
	 */
	function confirmWithoutReceipt(losing: { paste: boolean }): boolean {
		if (itemization) return true;
		const linesLost = unusedLineCount > 0;
		const discountLost = !linesLost && unusedDiscount;
		const pasteLost = losing.paste && pastedText !== "";
		if (!linesLost && !discountLost && !pasteLost) return true;
		const question = linesLost
			? pasteLost
				? "Al guardar esta división se quitarán las líneas, sus asignaciones y el texto pegado que no agregaste. El comprobante se conserva. ¿Quieres guardar sin ellos?"
				: "Al guardar esta división se quitarán las líneas y sus asignaciones. El comprobante se conserva. ¿Quieres guardar sin las líneas?"
			: discountLost
				? pasteLost
					? "Al guardar esta división se quitarán el descuento de la boleta y el texto pegado que no agregaste. El comprobante se conserva. ¿Quieres guardar sin ellos?"
					: "Al guardar esta división se quitará el descuento de la boleta. El comprobante se conserva. ¿Quieres guardar sin el descuento?"
				: "El texto pegado que no agregaste se perderá al guardar esta división. ¿Quieres guardar sin ese texto?";
		if (window.confirm(question)) return true;
		if (pasteLost) {
			changeSplitChoice("products");
			setPendingPaste((current) => ({ ...current, focus: true, open: true }));
		}
		return false;
	}

	const shareAllocations: ExpenseShareAllocation[] | undefined =
		splitMode === "equal" || itemization
			? undefined
			: selectedParticipants.map((participant) => ({
					participantId: participant.id,
					shareAmountMinor: resolvedShareAmounts[participant.id] ?? 0,
				}));

	return {
		allocatedTotal,
		amountInvalid,
		amountMinor,
		amountValue,
		appliedPreset,
		applyPreset,
		changeAmount,
		changeItemization,
		changePayer,
		changeShareAmount,
		changeSplitChoice,
		changeUnreadable,
		choosingPeople,
		cancelPeopleChoice: () => setChoosingPeople(false),
		confirmWithoutReceipt,
		description,
		dropUnusedReceipt,
		eligibleInitialPaidParticipants,
		expenseDate,
		extras: { pastedText, reopenedMarks, reviewedPayments, unusedReceipt } satisfies FormExtras,
		financialFieldsLocked,
		focusAmountError,
		focusPaidError,
		hasAmountErrors,
		initialPaidParticipantIds,
		invalidAmounts,
		invalidShares,
		itemization,
		kindId,
		manualAllocationInvalid,
		merchantName,
		merchantRut,
		name,
		names,
		paidWithoutAmount,
		draftSaved,
		draftSubmitted,
		participantIds,
		participants,
		payerId,
		pendingPaste,
		receiptTotals,
		reopenedNotices,
		resolvedShareAmounts,
		selectedParticipants,
		sendEmailNotifications,
		setDescription,
		setExpenseDate,
		setKindId,
		setMerchantName,
		setMerchantRut,
		setName,
		setPendingPaste,
		setSendEmailNotifications,
		shareAllocations,
		shareValues,
		sharesUnknown,
		splitMode,
		togglePaid,
		toggleParticipant,
		unreadableAmounts,
		unusedLineCount,
	};
}

export type ExpenseFieldState = ReturnType<typeof useExpenseFields>;

function hasDraftAmount(fields: ExpenseFieldState, id: string) {
	if (fields.splitMode === "open" && id === fields.payerId) return fields.amountMinor > 0;
	const value = fields.shareValues[id];
	return typeof value === "number" || Boolean(value?.trim());
}

/** The fields as a draft stores them, finished or not. */
export function draftContentFromFields(fields: ExpenseFieldState): ExpenseDraftPatch {
	return {
		amountMinor: fields.amountMinor || null,
		description: fields.description.trim() || null,
		expenseDate: fields.expenseDate || null,
		initialPaidParticipantIds: fields.initialPaidParticipantIds,
		kindId: fields.kindId || null,
		merchantName: fields.merchantName.trim() || null,
		merchantRut: fields.merchantRut.trim() || null,
		name: fields.name.trim() || null,
		paidByParticipantId: fields.payerId || null,
		participantIds: fields.participantIds,
		sendEmailNotifications: fields.sendEmailNotifications,
		// The lines decide the split, so a manual one written before them is left as it was.
		...(fields.itemization
			? {
					itemization: {
						discountMinor: fields.itemization.discountMinor,
						items: fields.itemization.items
							.filter((item) => !isBlankLine(item, fields.unreadableAmounts))
							.map((item) => ({
								...item,
								label: item.label.trim(),
								product: isCharge(item) ? undefined : compactProduct(item.product),
							})),
					},
				}
			: {
					itemization: null,
					shareAllocations: (fields.shareAllocations ?? []).filter(({ participantId }) =>
						hasDraftAmount(fields, participantId),
					),
					splitMode: fields.splitMode,
				}),
	};
}

const card =
	"border-line bg-paper shadow-card rounded-[1.75rem] border p-5 max-[330px]:px-1.5 max-[330px]:[overflow-wrap:anywhere] sm:p-8";

interface ExpenseFieldsProps {
	allocationNotice?: ReactNode;
	autoFocusName?: boolean;
	/** Messages and buttons that close the form. */
	children?: ReactNode;
	disabled?: boolean;
	/** Unfinished work can be saved, so nothing is marked as mandatory until it is published. */
	draft?: boolean;
	documentFields?: ReactNode;
	errors: Record<string, string[] | undefined>;
	expenseKinds: ExpenseKind[];
	fields: ExpenseFieldState;
	/** Choices that only exist while an expense is being created. */
	isNew: boolean;
	/** The expense is already stored by lines, and those can be changed but not dropped. */
	linesRequired?: boolean;
	onAttachReceipt?: (file: File) => void;
	onPresetApplied: (people: Participant[], verifiedIds: string[]) => void;
	payers: Participant[];
	presets?: PresetCatalog | null;
	presetsDisabled?: boolean;
	/** What each person owed before this edit. */
	previousShares?: Record<string, number>;
	receipt: ReactNode;
	receiptEditorRef?: Ref<ReceiptEditorHandle>;
	receiptOriginal: ReceiptOriginal | null;
}

/** The whole form in one card, or in two with the lines of the receipt between them. */
export function ExpenseFields({
	allocationNotice,
	autoFocusName = false,
	children,
	disabled = false,
	draft = false,
	documentFields,
	errors,
	expenseKinds,
	fields,
	isNew,
	linesRequired = false,
	onAttachReceipt,
	onPresetApplied,
	payers,
	presets,
	presetsDisabled = false,
	previousShares,
	receipt,
	receiptEditorRef,
	receiptOriginal,
}: ExpenseFieldsProps) {
	const {
		allocatedTotal,
		amountMinor,
		eligibleInitialPaidParticipants,
		financialFieldsLocked,
		initialPaidParticipantIds,
		itemization,
		kindId,
		manualAllocationInvalid,
		paidWithoutAmount,
		participantIds,
		participants,
		payerId,
		receiptTotals,
		resolvedShareAmounts,
		selectedParticipants,
		splitMode,
		unusedLineCount,
	} = fields;
	const allocationDifference = amountMinor - allocatedTotal;
	const shareError =
		errors.shareAllocations?.[0] ?? (manualAllocationInvalid && errors.manualTotal?.[0]);
	const { sharesUnknown } = fields;
	const canUsePresets = !financialFieldsLocked && !itemization && !linesRequired;
	const awaitingAmount = (id: string) =>
		draft &&
		!itemization &&
		splitMode !== "equal" &&
		participantIds.includes(id) &&
		!hasDraftAmount(fields, id);
	const missingShare = selectedParticipants.some(({ id }) => awaitingAmount(id));
	const openPayerUnavailable = Boolean(
		payerId && !participants.some((participant) => participant.id === payerId),
	);
	const listNames = (ids: string[]) =>
		participants
			.filter((person) => ids.includes(person.id))
			.map((person) => person.name)
			.join(", ") || "Sin personas";

	// The same elements in both layouts: choosing the lines never restarts a field or moves what is
	// above them.
	return (
		<div className={cn("grid min-w-0", itemization ? "gap-6" : cn(FORM_COLUMN, card, "gap-5"))}>
			<fieldset className="contents" disabled={disabled}>
				<div
					className={cn(
						"grid max-w-full min-w-0 gap-5 sm:grid-cols-2",
						itemization && cn(FORM_COLUMN, card),
					)}
				>
					<div className="min-w-0 sm:col-span-2">
						<Field
							autoFocus={autoFocusName}
							className="disabled:opacity-60"
							error={errors.name?.[0]}
							id="name"
							label="Nombre del gasto"
							maxLength={120}
							name="name"
							onChange={(event) => fields.setName(event.target.value)}
							placeholder="Ej. Supermercado"
							required={!draft}
							value={fields.name}
						/>
					</div>
					<div className="min-w-0 sm:col-span-2">
						<label
							className="text-ink grid max-w-full min-w-0 gap-2 text-sm font-medium"
							htmlFor="kindId"
						>
							<span>Categoría</span>
							<span className="grid min-w-0 grid-cols-[3rem_minmax(0,1fr)] gap-3">
								<span className="border-accent/20 bg-accent/10 text-accent-strong grid size-12 place-items-center rounded-xl border">
									<ExpenseKindIcon
										aria-hidden
										iconKey={expenseKinds.find((kind) => kind.id === kindId)?.iconKey ?? "other"}
										size={21}
									/>
								</span>
								<select
									aria-invalid={Boolean(errors.kindId)}
									className="border-line-strong bg-paper text-ink focus:border-accent focus:ring-accent/15 min-h-12 w-full max-w-full min-w-0 rounded-xl border px-4 text-base outline-none focus:ring-3 disabled:opacity-60"
									id="kindId"
									name="kindId"
									onChange={(event) => fields.setKindId(event.target.value)}
									required={!draft}
									value={kindId}
								>
									{kindId ? null : (
										<option disabled value="">
											Selecciona una categoría
										</option>
									)}
									{expenseKinds.map((kind) => (
										<option key={kind.id} value={kind.id}>
											{kind.name}
										</option>
									))}
								</select>
							</span>
							{errors.kindId?.[0] ? (
								<span className="text-danger text-xs font-normal">{errors.kindId[0]}</span>
							) : null}
						</label>
					</div>
					<div className="min-w-0 sm:col-span-2">
						{receipt}
						{errors.receipt?.[0] ? (
							<p className="text-danger mt-2 text-xs" role="alert">
								{errors.receipt[0]}
							</p>
						) : null}
					</div>
					<Field
						className="disabled:opacity-60 max-[255px]:px-1 max-[255px]:text-xs max-[255px]:tracking-tight"
						disabled={financialFieldsLocked}
						error={fields.amountInvalid ? CLP_INPUT_ERROR : errors.amountMinor?.[0]}
						hint={
							itemization
								? "El que aparece impreso, en pesos enteros"
								: "Monto entero en pesos chilenos"
						}
						id="amountMinor"
						inputMode="numeric"
						label={itemization ? "Total de la boleta (CLP)" : "Monto (CLP)"}
						name="amountMinor"
						onChange={(event) => fields.changeAmount(event.target.value)}
						placeholder="30000"
						required={!draft}
						value={fields.amountValue}
					/>
					<div className="grid max-w-full min-w-0 content-start gap-2 text-sm font-medium">
						<label htmlFor="paidByParticipantId">¿Quién pagó?</label>
						<select
							aria-invalid={Boolean(errors.paidByParticipantId)}
							className="border-line-strong bg-paper text-ink focus:border-accent focus:ring-accent/15 min-h-12 w-full max-w-full min-w-0 rounded-xl border px-4 text-base outline-none focus:ring-3 disabled:opacity-60"
							disabled={financialFieldsLocked}
							id="paidByParticipantId"
							name="paidByParticipantId"
							onChange={(event) => fields.changePayer(event.target.value)}
							required={!draft}
							value={payerId}
						>
							<option disabled value="">
								Selecciona una persona
							</option>
							{payers.map((participant) => (
								<option key={participant.id} value={participant.id}>
									{fields.names.get(participant.id) ?? participant.name}
								</option>
							))}
						</select>
						{errors.paidByParticipantId?.[0] ? (
							<span className="text-danger text-xs">{errors.paidByParticipantId[0]}</span>
						) : null}
					</div>

					<div className={cn("min-w-0", documentFields && "sm:col-span-2")}>
						<Field
							error={errors.merchantName?.[0]}
							id="merchantName"
							label="Comercio (opcional)"
							maxLength={150}
							name="merchantName"
							onChange={(event) => fields.setMerchantName(event.target.value)}
							value={fields.merchantName}
						/>
					</div>
					{/* A draft asks for the RUT with the other details of its document. */}
					{documentFields ?? (
						<div className="min-w-0">
							<Field
								autoComplete="off"
								error={errors.merchantRut?.[0]}
								id="merchantRut"
								label="RUT del comercio (opcional)"
								maxLength={16}
								name="merchantRut"
								onChange={(event) => fields.setMerchantRut(event.target.value)}
								placeholder="76.543.210-3"
								value={fields.merchantRut}
							/>
						</div>
					)}
					{canUsePresets && (presets === null || presets?.presets.length) ? (
						<SplitPresetPicker
							applied={fields.appliedPreset}
							catalog={presets}
							amountMinor={amountMinor}
							disabled={presetsDisabled}
							openAccount={splitMode === "open"}
							context={{
								name: fields.name,
								kindId,
								merchantName: fields.merchantName,
								expenseDate: fields.expenseDate,
								paidByParticipantId: payerId,
							}}
							clearPayments={initialPaidParticipantIds.length > 0}
							onApply={(snapshot, preset, people) => {
								fields.applyPreset(snapshot, preset);
								onPresetApplied(people, snapshot.participantIds);
							}}
						/>
					) : null}

					<fieldset
						className="border-line bg-paper-strong/45 grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
						id="participantIds"
					>
						<legend className="px-1 text-sm font-semibold">¿Entre quiénes se divide?</legend>
						<p className="text-ink-muted flex items-center gap-2 text-xs leading-5">
							<UsersRound aria-hidden className="shrink-0" size={16} />
							<span>
								{itemization
									? "Comparten cada línea de la boleta marcada para «Todos»."
									: "Cada persona seleccionada recibe una parte. Quien pagó puede quedar fuera, salvo en una cuenta abierta."}
							</span>
						</p>
						<div className="grid min-w-0 gap-2 sm:grid-cols-2">
							{participants.map((participant) => {
								const selected = participantIds.includes(participant.id);
								const requiredOpenPayer =
									!itemization && splitMode === "open" && participant.id === payerId;
								const selectionLocked = financialFieldsLocked || (requiredOpenPayer && selected);
								return (
									<label
										className={`focus-within:outline-accent relative flex min-h-12 min-w-0 items-center gap-3 rounded-xl border px-4 py-3 transition-colors focus-within:outline-2 focus-within:outline-offset-2 ${
											selected
												? "border-accent/45 bg-accent/8 text-ink"
												: "border-line bg-paper text-ink-muted"
										} cursor-pointer ${CLOSED_OPTION}`}
										key={participant.id}
									>
										<input
											checked={selected}
											className="absolute inset-0 z-10 cursor-pointer opacity-0 disabled:cursor-not-allowed"
											disabled={selectionLocked}
											onChange={(event) =>
												fields.toggleParticipant(participant.id, event.target.checked)
											}
											type="checkbox"
										/>
										<span
											className={`grid size-6 shrink-0 place-items-center rounded-full border ${selected ? "border-accent bg-accent text-accent-foreground" : "border-line-strong bg-paper"}`}
										>
											{selected ? <Check aria-hidden size={14} strokeWidth={3} /> : null}
										</span>
										<span className="min-w-0 font-medium [overflow-wrap:anywhere]">
											{participant.name}
										</span>
									</label>
								);
							})}
						</div>
						{errors.participantIds?.[0] || participantIds.length === 0 ? (
							<span className={`text-xs ${draft ? "text-ink-muted" : "text-danger"}`}>
								{errors.participantIds?.[0] ?? "Selecciona al menos una persona."}
							</span>
						) : null}
					</fieldset>

					{linesRequired ? null : (
						<fieldset
							className="border-line grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
							id="splitMode"
						>
							<legend className="px-1 text-sm font-semibold">¿Cómo se divide?</legend>
							<div className="grid min-w-0 gap-2 sm:grid-cols-2">
								{splitChoices.map((option) => {
									const selected = option.value === (itemization ? "products" : splitMode);
									const optionDisabled =
										financialFieldsLocked || (option.value === "open" && openPayerUnavailable);
									const Icon = option.icon;
									return (
										<label
											className={`focus-within:outline-accent relative grid min-w-0 grid-cols-[auto_1fr] items-start gap-x-3 gap-y-1 rounded-xl border p-3 transition-colors focus-within:outline-2 focus-within:outline-offset-2 sm:grid-cols-1 sm:gap-2 sm:p-4 ${
												selected ? "border-accent/50 bg-accent/8" : "border-line bg-paper"
											} not-has-disabled:hover:border-line-strong cursor-pointer ${CLOSED_OPTION}`}
											key={option.value}
										>
											<input
												checked={selected}
												className="absolute inset-0 opacity-0"
												disabled={optionDisabled}
												name="splitMode"
												onChange={() => fields.changeSplitChoice(option.value)}
												type="radio"
											/>
											<Icon
												aria-hidden
												className={selected ? "text-accent-strong" : "text-ink-faint"}
												size={20}
											/>
											<strong className="text-sm">{option.label}</strong>
											<span className="text-ink-muted col-start-2 text-xs leading-5 sm:col-start-1">
												{option.description}
											</span>
										</label>
									);
								})}
							</div>
							{fields.extras.unusedReceipt ? (
								<p className="text-ink-muted text-xs leading-5">
									{unusedLineCount === 0
										? "El descuento que escribiste sigue en «Por productos». Si guardas con esta división, se descarta."
										: unusedLineCount === 1
											? "La línea que escribiste sigue en «Por productos». Si guardas con esta división, se descarta."
											: `Las ${unusedLineCount} líneas que escribiste siguen en «Por productos». Si guardas con esta división, se descartan.`}
								</p>
							) : null}
							{!itemization && fields.extras.pastedText ? (
								<p className="text-ink-muted text-xs leading-5">
									El texto pegado que no agregaste sigue en «Por productos». No se guarda.
								</p>
							) : null}
							{openPayerUnavailable ? (
								<p className="text-ink-muted text-xs leading-5">
									Para usar una cuenta abierta, elige primero a una persona activa como pagadora.
								</p>
							) : null}
							{financialFieldsLocked ? (
								<p className="text-ink-muted text-xs leading-5">
									Solo una persona administradora puede cambiar la estructura de una cuenta abierta.
								</p>
							) : null}
						</fieldset>
					)}
				</div>

				{itemization && receiptTotals ? (
					<ReceiptEditor
						amountMinor={amountMinor}
						error={errors.itemization?.[0]}
						itemization={itemization}
						onAmountChange={(amount) => fields.changeAmount(String(amount))}
						onAttach={onAttachReceipt}
						onChange={fields.changeItemization}
						onPasteChange={fields.setPendingPaste}
						onUnreadable={fields.changeUnreadable}
						paste={fields.pendingPaste}
						original={receiptOriginal}
						participantIds={participantIds}
						participants={participants}
						previousShares={previousShares}
						ref={receiptEditorRef}
						totals={receiptTotals}
						unreadable={fields.unreadableAmounts}
					/>
				) : null}
			</fieldset>

			<div
				className={cn(
					"grid max-w-full min-w-0 gap-5 sm:grid-cols-2",
					itemization && cn(FORM_COLUMN, card),
				)}
			>
				<fieldset className="contents" disabled={disabled}>
					{splitMode !== "equal" && !itemization ? (
						<fieldset
							aria-describedby={fields.appliedPreset ? "shareAllocations-source" : undefined}
							className="border-accent/20 bg-accent/5 focus-visible:outline-accent grid max-w-full min-w-0 scroll-mt-4 gap-4 rounded-2xl border p-4 focus-visible:outline-2 focus-visible:outline-offset-2 max-[330px]:px-1 sm:col-span-2"
							id="shareAllocations"
							tabIndex={-1}
						>
							<legend className="px-1 text-sm font-semibold">
								{splitMode === "custom" ? "Montos por persona" : "Montos iniciales"}
							</legend>
							{allocationNotice}
							{fields.appliedPreset ? (
								<p
									className="text-ink-muted -mt-1 text-xs leading-5 text-pretty [overflow-wrap:anywhere]"
									id="shareAllocations-source"
								>
									{fields.appliedPreset.state === "stale"
										? `Copiados de «${fields.appliedPreset.name}» cuando el gasto era de ${formatMoney(fields.appliedPreset.amountMinor)}.`
										: fields.appliedPreset.state === "adjusted"
											? `Copiados de «${fields.appliedPreset.name}» y ajustados a mano.`
											: `Copiados de «${fields.appliedPreset.name}».`}
								</p>
							) : null}
							<div className="grid min-w-0 gap-3">
								{selectedParticipants.map((participant) => {
									const isOpenPayer = splitMode === "open" && participant.id === payerId;
									const invalid = fields.invalidShares.has(participant.id);
									const messageId = `share-${participant.id}-message`;
									return (
										<label
											className="border-line bg-paper grid min-w-0 gap-2 rounded-xl border p-3 max-[330px]:px-1 sm:grid-cols-[minmax(0,1fr)_min(100%,16rem)] sm:items-center"
											htmlFor={`share-${participant.id}`}
											key={participant.id}
										>
											<span className="min-w-0">
												<strong className="block text-sm [overflow-wrap:anywhere]">
													{participant.name}
												</strong>
												<span className="text-ink-muted text-xs">
													{isOpenPayer ? "Cubre el saldo restante" : "Monto en CLP"}
												</span>
											</span>
											<input
												aria-describedby={invalid ? messageId : undefined}
												aria-invalid={invalid}
												aria-label={`Monto de ${participant.name}`}
												className="border-line-strong bg-paper-strong text-ink focus:border-accent focus:ring-accent/15 aria-invalid:border-danger min-h-11 w-full max-w-full min-w-0 scroll-mt-12 scroll-mb-24 rounded-xl border px-3 text-right text-base font-semibold tabular-nums outline-none focus:ring-3 disabled:opacity-60 max-[300px]:scroll-mb-40 max-[255px]:px-1 max-[255px]:text-xs max-[255px]:tracking-tight"
												disabled={financialFieldsLocked || isOpenPayer}
												id={`share-${participant.id}`}
												inputMode="numeric"
												onChange={(event) =>
													fields.changeShareAmount(participant.id, event.target.value)
												}
												// A browser can consider the field visible underneath the sticky total.
												onFocus={(event) =>
													event.currentTarget.scrollIntoView?.({
														block: "nearest",
														behavior: "instant",
													})
												}
												value={
													isOpenPayer
														? fields.hasAmountErrors || !amountMinor
															? ""
															: resolvedShareAmounts[participant.id]
														: (fields.shareValues[participant.id] ?? (draft ? "" : 0))
												}
											/>
											{invalid ? (
												<span className="text-danger text-xs sm:col-span-2" id={messageId}>
													{CLP_INPUT_ERROR}
												</span>
											) : null}
										</label>
									);
								})}
							</div>
							{/* It stays above the navigation while the parts are edited, so the difference is never
							    hidden behind it. */}
							<div className="border-line-strong bg-paper sticky bottom-[var(--mobile-navigation-offset,0px)] z-10 -mx-4 -mb-4 grid min-w-0 gap-1 rounded-b-2xl border-t px-4 py-3 text-sm [overflow-wrap:anywhere] tabular-nums max-[330px]:-mx-1 max-[330px]:px-1 [@media(max-height:30rem)]:static">
								<div
									className="flex flex-wrap items-center justify-between gap-x-2 max-[255px]:text-xs max-[255px]:tracking-tight"
									aria-live="polite"
								>
									{fields.hasAmountErrors || !Number.isSafeInteger(allocatedTotal) ? (
										<span className="text-danger">Revisa los montos antes de continuar.</span>
									) : missingShare ? (
										<span className="text-pending-strong">
											Completa los montos en blanco. Si alguien no paga, escribe 0.
										</span>
									) : allocationNotice ? (
										<span className="text-pending-strong">
											Revisa y confirma los montos propuestos.
										</span>
									) : !amountMinor ? (
										<span className="text-ink-muted">
											Indica el monto del gasto para revisar la división.
										</span>
									) : (
										<>
											<span className="text-ink-muted">
												Asignado {formatMoney(allocatedTotal)} de {formatMoney(amountMinor)}
											</span>
											<strong
												className={manualAllocationInvalid ? "text-danger" : "text-positive-strong"}
											>
												{allocationDifference < 0
													? `Excede por ${formatMoney(-allocationDifference)}`
													: allocationDifference === 0
														? "Total completo"
														: `Faltan ${formatMoney(allocationDifference)}`}
											</strong>
										</>
									)}
								</div>
								{shareError ? (
									<span className="text-danger text-xs" role="alert">
										{shareError}
									</span>
								) : null}
							</div>
						</fieldset>
					) : null}

					{isNew &&
					payerId &&
					(eligibleInitialPaidParticipants.length > 0 || fields.reopenedNotices.length > 0) ? (
						<fieldset
							aria-describedby="initial-payment-help"
							className="border-positive/20 bg-positive/5 grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
							id="initialPaidParticipantIds"
						>
							<legend className="px-1 text-sm font-semibold">¿Quién ya pagó su parte?</legend>
							<p
								className="text-ink-muted flex items-start gap-2 text-xs leading-5"
								id="initial-payment-help"
							>
								<BadgeCheck aria-hidden className="text-positive mt-0.5 shrink-0" size={16} />
								{itemization && sharesUnknown
									? "Completa los precios, descuentos y participantes y revisa el total antes de marcar pagos. Puedes quitar una marca guardada."
									: `Al ${draft ? "publicar" : "guardar"} el gasto, cada marca registra un pago nuevo. Deja sin marcar los pagos ya registrados. El saldo a favor se descuenta automáticamente.${splitMode === "open" && !itemization ? " En una cuenta abierta se guarda el monto indicado arriba." : ""}`}
							</p>
							<div className="grid min-w-0 gap-2 sm:grid-cols-2">
								{eligibleInitialPaidParticipants.map((participant) => {
									const paid = initialPaidParticipantIds.includes(participant.id);
									const shareAmount = resolvedShareAmounts[participant.id] ?? 0;
									const withoutAmount = paidWithoutAmount.includes(participant);
									const reopened = fields.reopenedNotices.some(({ id }) => id === participant.id);
									return (
										<label
											className={`flex min-h-12 min-w-0 items-center gap-3 rounded-xl border px-4 py-3 ${
												paid ? "border-positive/40 bg-positive/10" : "border-line bg-paper"
											} cursor-pointer ${CLOSED_OPTION}`}
											key={participant.id}
										>
											<input
												aria-describedby={
													withoutAmount
														? paidErrorId(participant.id)
														: reopened
															? paidNoticeId(participant.id)
															: undefined
												}
												aria-invalid={withoutAmount}
												checked={paid}
												// Leaves room for the messages below when focus scrolls here.
												className="accent-positive size-4 scroll-mb-28"
												disabled={!paid && (sharesUnknown || shareAmount === 0)}
												id={paidInputId(participant.id)}
												onChange={(event) =>
													fields.togglePaid(participant.id, event.target.checked)
												}
												type="checkbox"
											/>
											<span className="min-w-0">
												<strong className="block text-sm">{participant.name}</strong>
												<span className="text-ink-muted text-xs tabular-nums">
													{sharesUnknown || awaitingAmount(participant.id)
														? "Por revisar"
														: formatMoney(shareAmount)}
												</span>
											</span>
										</label>
									);
								})}
							</div>
							{/* With receipt lines it is there before any notice, so screen readers announce them. */}
							{itemization || fields.reopenedNotices.length > 0 ? (
								<div
									className={fields.reopenedNotices.length ? "grid gap-2" : "sr-only"}
									role="status"
								>
									{fields.reopenedNotices.map(({ id, message }) => (
										<p
											className="text-pending-strong flex items-start gap-2 text-xs leading-5 [overflow-wrap:anywhere]"
											id={paidNoticeId(id)}
											key={id}
										>
											<CircleAlert aria-hidden className="mt-0.5 shrink-0" size={16} />
											<span className="min-w-0">{message}</span>
										</p>
									))}
								</div>
							) : null}
							{paidWithoutAmount.map(({ id, name }) => (
								<p
									className="text-danger text-xs leading-5 [overflow-wrap:anywhere]"
									id={paidErrorId(id)}
									key={id}
								>
									{awaitingAmount(id)
										? `Falta el monto de ${name}. Escríbelo o quita la marca de que ya pagó.`
										: paidWithoutAmountError(name)}
								</p>
							))}
							{errors.initialPaidParticipantIds?.[0] && paidWithoutAmount.length === 0 ? (
								<span className="text-danger text-xs">{errors.initialPaidParticipantIds[0]}</span>
							) : null}
						</fieldset>
					) : null}

					<div className="min-w-0">
						<Field
							className="disabled:opacity-60"
							error={errors.expenseDate?.[0]}
							id="expenseDate"
							label="Fecha"
							name="expenseDate"
							onChange={(event) => fields.setExpenseDate(event.target.value)}
							required={!draft}
							type="date"
							value={fields.expenseDate}
						/>
					</div>
					<div className="min-w-0 sm:col-span-2">
						<TextareaField
							className="disabled:opacity-60"
							error={errors.description?.[0]}
							id="description"
							label="Descripción (opcional)"
							maxLength={2000}
							name="description"
							onChange={(event) => fields.setDescription(event.target.value)}
							placeholder="Agrega un detalle que ayude a reconocerlo"
							value={fields.description}
						/>
					</div>
					{isNew ? (
						<label
							className={`border-line bg-paper-strong/55 focus-within:ring-accent/20 flex min-w-0 cursor-pointer items-center justify-between gap-4 rounded-2xl border p-4 transition focus-within:ring-3 max-[300px]:flex-col max-[300px]:px-2 sm:col-span-2 ${CLOSED_OPTION}`}
						>
							<span className="flex min-w-0 items-start gap-3">
								<span className="bg-accent/10 text-accent-strong mt-0.5 grid size-9 shrink-0 place-items-center rounded-full">
									<Mail aria-hidden size={17} />
								</span>
								<span className="min-w-0">
									<strong className="block text-sm">Enviar notificaciones por correo</strong>
									<span className="text-ink-muted mt-1 block text-xs leading-5">
										{draft
											? "Al publicar, avisa a quienes participan y tienen el correo verificado."
											: "Al guardar, avisa a quienes participan y tienen el correo verificado."}
									</span>
								</span>
							</span>
							<span className="relative inline-flex shrink-0">
								<input
									checked={fields.sendEmailNotifications}
									className="peer absolute inset-0 z-10 cursor-pointer opacity-0"
									name="sendEmailNotifications"
									onChange={(event) => fields.setSendEmailNotifications(event.target.checked)}
									role="switch"
									type="checkbox"
								/>
								<span className="bg-line-strong peer-checked:bg-accent peer-focus-visible:outline-accent pointer-events-none relative h-7 w-12 rounded-full transition-colors duration-200 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 after:absolute after:top-1 after:left-1 after:size-5 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:duration-200 peer-checked:after:translate-x-5" />
							</span>
						</label>
					) : null}

					<div className="border-line bg-paper-strong/55 rounded-2xl border p-4 text-sm sm:col-span-2">
						<p className="font-semibold">
							{itemization
								? "La división sale de las líneas de la boleta"
								: splitMode === "equal"
									? "La división se calcula automáticamente"
									: splitMode === "custom"
										? "La división queda fijada al guardar"
										: "La cuenta permanece abierta"}
						</p>
						<p className="text-ink-muted mt-1 leading-6">
							{splitMode === "open" && !itemization
								? "Cada participante puede ajustar su monto pendiente. Las partes pagadas quedan bloqueadas y quien pagó absorbe el saldo restante."
								: "Todos los montos se guardan en pesos enteros y siempre suman exactamente el total."}
						</p>
					</div>
				</fieldset>
				{children ? <div className="grid min-w-0 gap-5 pt-2 sm:col-span-2">{children}</div> : null}
			</div>
			{fields.choosingPeople && fields.extras.unusedReceipt ? (
				<Dialog
					description="Cambió el grupo mientras editabas otra división. Elige quién comparte las líneas para todos. Las demás conservan sus asignaciones."
					onClose={fields.cancelPeopleChoice}
					open
					title="¿Quiénes son «Todos» en esta boleta?"
				>
					<div className="grid min-w-0 gap-3">
						<Button
							className="rounded-2xl py-3"
							onClick={() => fields.changeSplitChoice("products", "receipt")}
							variant="secondary"
						>
							Grupo original · {listNames(fields.extras.unusedReceipt.participantIds)}
						</Button>
						<Button
							className="rounded-2xl py-3"
							onClick={() => fields.changeSplitChoice("products", "current")}
							variant="secondary"
						>
							Selección actual · {listNames(participantIds)}
						</Button>
						<Button onClick={fields.cancelPeopleChoice} variant="ghost">
							Cancelar
						</Button>
					</div>
				</Dialog>
			) : null}
		</div>
	);
}
