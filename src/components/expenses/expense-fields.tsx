"use client";

import {
	BadgeCheck,
	Check,
	Equal,
	HandCoins,
	Mail,
	ReceiptText,
	SlidersHorizontal,
	UsersRound,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ExpenseKindIcon } from "@/components/expenses/expense-kind-icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, TextareaField } from "@/components/ui/field";
import type { ExpenseShareAllocation, ExpenseSplitMode } from "@/lib/types/expense";
import type { DraftItemization, ExpenseDraftPatch } from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { CLP_INPUT_ERROR, parseClpAmount } from "@/lib/util/clp-input";
import {
	equalShares,
	paidWithoutAmountError,
	type Shares,
} from "@/lib/util/expense-shares";
import { formatMoney } from "@/lib/util/format";
import { sumReceipt } from "@/lib/util/receipt-lines";

const splitModeOptions: Array<{
	description: string;
	icon: typeof Equal;
	label: string;
	value: ExpenseSplitMode;
}> = [
	{
		description: "Calculamos partes iguales y distribuimos cualquier peso restante.",
		icon: Equal,
		label: "Partes iguales",
		value: "equal",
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

/** Local text that cannot be represented by a stored peso amount. */
export interface InvalidAmounts {
	/** The last total that could be read, which is what the parts were split from. */
	previousTotal?: number;
	total?: string;
	shares: Record<string, string>;
}

export interface ExpenseFieldValues {
	amountMinor: number | null;
	description: string;
	expenseDate: string;
	initialPaidParticipantIds: string[];
	invalidAmounts?: InvalidAmounts;
	/** Receipt lines decide the split themselves, so they replace the split controls. */
	itemization?: DraftItemization | null;
	kindId: string;
	name: string;
	participantIds: string[];
	payerId: string;
	sendEmailNotifications: boolean;
	shareAmounts: Record<string, number>;
	splitMode: ExpenseSplitMode;
}

/** State and rules shared by every form that describes an expense. */
export function useExpenseFields(
	initial: ExpenseFieldValues,
	participants: Participant[],
	{ financialFieldsLocked = false }: { financialFieldsLocked?: boolean } = {},
) {
	const [name, setName] = useState(initial.name);
	const [description, setDescription] = useState(initial.description);
	const [expenseDate, setExpenseDate] = useState(initial.expenseDate);
	const [kindId, setKindId] = useState(initial.kindId);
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
	const [sharesEdited, setSharesEdited] = useState(
		() =>
			initial.splitMode !== "equal" &&
			(Object.values(initial.shareAmounts).some((amount) => amount > 0) ||
				Object.keys(initial.invalidAmounts?.shares ?? {}).length > 0),
	);
	// Generated amounts are numbers. Keep manual entries verbatim, even when incomplete.
	const [shareValues, setShareAmounts] = useState<Record<string, number | string>>(() => ({
		...initial.shareAmounts,
		...initial.invalidAmounts?.shares,
	}));
	const [itemization, setItemization] = useState(initial.itemization ?? null);
	const [initialPaidParticipantIds, setInitialPaidParticipantIds] = useState(
		initial.initialPaidParticipantIds,
	);

	const parsedAmount = parseClpAmount(amountValue);
	const amountMinor = parsedAmount ?? 0;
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
	const hasAmountErrors = amountInvalid || invalidShares.size > 0;
	const invalidAmounts: InvalidAmounts | undefined = hasAmountErrors
		? {
				...(amountInvalid ? { previousTotal: readableTotal, total: amountValue } : {}),
				shares: Object.fromEntries([...invalidShares].map((id) => [id, String(shareValues[id])])),
			}
		: undefined;
	function focusAmountError() {
		if (!hasAmountErrors) return false;
		const id = amountInvalid ? "amountMinor" : `share-${invalidShares.values().next().value}`;
		document.getElementById(id)?.focus();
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
		if (itemization) return sumReceipt(itemization, participantIds).shares;
		if (splitMode === "equal") return equalShares(amountMinor, selectedParticipantIds);
		if (splitMode === "open" && payerId) {
			return { ...shareAmounts, [payerId]: openPayerAmount(amountMinor) };
		}
		return shareAmounts;
	})();
	const paidWithoutAmount =
		hasAmountErrors || amountMinor <= 0
			? []
			: participants.filter(
					({ id }) =>
						id !== payerId &&
						initialPaidParticipantIds.includes(id) &&
						resolvedShareAmounts[id] === 0,
				);
	const allocatedTotal = selectedParticipants.reduce(
		(sum, participant) => sum + (resolvedShareAmounts[participant.id] ?? 0),
		0,
	);
	const manualAllocationInvalid =
		!itemization &&
		splitMode !== "equal" &&
		(hasAmountErrors || amountMinor <= 0 || allocatedTotal !== amountMinor);
	const linePeople = itemization?.items.flatMap((item) => item.participantIds ?? []) ?? [];
	const eligibleInitialPaidParticipants = participants.filter(
		(participant) =>
			// Someone already marked stays in the list, so the mark can always be removed.
			initialPaidParticipantIds.includes(participant.id) ||
			(participant.id !== payerId &&
				(participantIds.includes(participant.id) || linePeople.includes(participant.id))),
	);

	/** Nobody wrote these parts: they are still the equal ones for the last readable total. */
	function splitIsAutomatic() {
		if (sharesEdited || invalidShares.size > 0) return false;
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
			setShareAmounts(equalShares(nextAmount, selectedParticipantIds));
	}

	function changeSplitMode(nextMode: ExpenseSplitMode) {
		if (financialFieldsLocked) return;
		const nextParticipantIds =
			nextMode === "open" && payerId && !participantIds.includes(payerId)
				? [...participantIds, payerId]
				: participantIds;
		if (nextParticipantIds !== participantIds) setParticipantIds(nextParticipantIds);
		if (splitMode === "equal" && nextMode !== "equal") {
			setShareAmounts(
				equalShares(
					readableTotal,
					participants.map(({ id }) => id).filter((id) => nextParticipantIds.includes(id)),
				),
			);
			setSharesEdited(false);
		} else if (splitMode === "open" && nextMode === "custom" && payerId) {
			setShareAmounts((current) => ({ ...current, [payerId]: openPayerAmount(readableTotal) }));
		}
		setSplitMode(nextMode);
	}

	function changePayer(nextPayerId: string) {
		if (!itemization && splitMode === "open") {
			if (nextPayerId && !participantIds.includes(nextPayerId)) {
				setParticipantIds((current) => [...current, nextPayerId]);
			}
			if (payerId) {
				setShareAmounts((current) => ({
					...current,
					[payerId]: openPayerAmount(readableTotal),
					...(nextPayerId ? { [nextPayerId]: current[nextPayerId] ?? 0 } : {}),
				}));
			}
		}
		setPayerId(nextPayerId);
		setInitialPaidParticipantIds((current) =>
			current.filter((participantId) => participantId !== nextPayerId),
		);
	}

	function toggleParticipant(participantId: string, selected: boolean) {
		const next = selected
			? [...participantIds, participantId]
			: participantIds.filter((id) => id !== participantId);
		setParticipantIds(next);
		if (selected) setShareAmounts((current) => ({ ...current, [participantId]: 0 }));
		setInitialPaidParticipantIds((current) =>
			current.filter((id) => next.includes(id) || linePeople.includes(id)),
		);
	}

	function changeShareAmount(participantId: string, value: string) {
		setSharesEdited(true);
		setShareAmounts((current) => ({ ...current, [participantId]: value }));
		if (parseClpAmount(value) === 0) togglePaid(participantId, false);
	}

	function togglePaid(participantId: string, paid: boolean) {
		setInitialPaidParticipantIds((current) =>
			paid ? [...current, participantId] : current.filter((id) => id !== participantId),
		);
	}

	function removeLines() {
		setItemization(null);
		if (splitMode === "open" && payerId && !participantIds.includes(payerId))
			setParticipantIds([...participantIds, payerId]);
		setInitialPaidParticipantIds((current) => current.filter((id) => participantIds.includes(id)));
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
		changeAmount,
		changePayer,
		changeShareAmount,
		changeSplitMode,
		description,
		eligibleInitialPaidParticipants,
		expenseDate,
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
		name,
		paidWithoutAmount,
		participantIds,
		participants,
		payerId,
		removeLines,
		resolvedShareAmounts,
		selectedParticipants,
		sendEmailNotifications,
		setDescription,
		setExpenseDate,
		setKindId,
		setName,
		setSendEmailNotifications,
		shareAllocations,
		shareValues,
		splitMode,
		togglePaid,
		toggleParticipant,
	};
}

export type ExpenseFieldState = ReturnType<typeof useExpenseFields>;

/** The fields as a draft stores them, finished or not. */
export function draftContentFromFields(fields: ExpenseFieldState): ExpenseDraftPatch {
	return {
		amountMinor: fields.amountMinor || null,
		description: fields.description.trim() || null,
		expenseDate: fields.expenseDate || null,
		initialPaidParticipantIds: fields.initialPaidParticipantIds,
		kindId: fields.kindId || null,
		name: fields.name.trim() || null,
		paidByParticipantId: fields.payerId || null,
		participantIds: fields.participantIds,
		sendEmailNotifications: fields.sendEmailNotifications,
		// Receipt lines are only removed here. Their own editor is what changes them.
		...(fields.itemization
			? {}
			: {
					itemization: null,
					shareAllocations: fields.shareAllocations ?? [],
					splitMode: fields.splitMode,
				}),
	};
}

interface ExpenseFieldsProps {
	autoFocusName?: boolean;
	/** Unfinished work can be saved, so nothing is marked as mandatory until it is published. */
	draft?: boolean;
	errors: Record<string, string[] | undefined>;
	expenseKinds: ExpenseKind[];
	fields: ExpenseFieldState;
	/** Choices that only exist while an expense is being created. */
	isNew: boolean;
	payers: Participant[];
	receipt: ReactNode;
}

export function ExpenseFields({
	autoFocusName = false,
	draft = false,
	errors,
	expenseKinds,
	fields,
	isNew,
	payers,
	receipt,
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
		resolvedShareAmounts,
		selectedParticipants,
		splitMode,
	} = fields;
	const [confirmRemoval, setConfirmRemoval] = useState(false);
	const selectedSplit = useRef<HTMLInputElement>(null);
	const allocationDifference = amountMinor - allocatedTotal;
	const openPayerUnavailable = Boolean(
		payerId && !participants.some((participant) => participant.id === payerId),
	);

	return (
		<>
			<div className="grid max-w-full min-w-0 gap-5 sm:grid-cols-2">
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
					className="disabled:opacity-60"
					disabled={financialFieldsLocked}
					error={fields.amountInvalid ? CLP_INPUT_ERROR : errors.amountMinor?.[0]}
					hint="Monto entero en pesos chilenos"
					id="amountMinor"
					inputMode="numeric"
					label="Monto (CLP)"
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
								{participant.name}
							</option>
						))}
					</select>
					{errors.paidByParticipantId?.[0] ? (
						<span className="text-danger text-xs">{errors.paidByParticipantId[0]}</span>
					) : null}
				</div>

				<fieldset
					className="border-line bg-paper-strong/45 grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
					id="participantIds"
				>
					<legend className="px-1 text-sm font-semibold">¿Entre quiénes se divide?</legend>
					<p className="text-ink-muted flex items-center gap-2 text-xs leading-5">
						<UsersRound aria-hidden className="shrink-0" size={16} />
						<span>
							{itemization
								? "Comparten cada línea de la boleta que no indique a otras personas."
								: "Cada persona seleccionada recibe una parte. Quien pagó puede quedar fuera, salvo en una cuenta abierta."}
						</span>
					</p>
					<div className="grid min-w-0 gap-2 sm:grid-cols-2">
						{participants.map((participant) => {
							const selected = participantIds.includes(participant.id);
							const requiredOpenPayer =
								!itemization && splitMode === "open" && participant.id === payerId;
							const selectionLocked = financialFieldsLocked || requiredOpenPayer;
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

				{itemization ? (
					<section
						aria-label="Líneas de la boleta"
						className="border-line grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
						id="itemization"
					>
						<p className="flex min-w-0 items-start gap-3 text-sm">
							<ReceiptText aria-hidden className="text-accent-strong mt-0.5 shrink-0" size={18} />
							<span className="min-w-0">
								<strong className="block">
									{itemization.items.length === 1
										? "Boleta con 1 línea"
										: `Boleta con ${itemization.items.length} líneas`}
								</strong>
								<span className="text-ink-muted mt-1 block text-xs leading-5">
									Por ahora, aquí no puedes cambiar una línea por separado. Para repartir el total
									de otra forma, puedes quitar todas las líneas. El comprobante se conserva.
								</span>
							</span>
						</p>
						<Button onClick={() => setConfirmRemoval(true)} variant="secondary">
							Quitar líneas
						</Button>
						<Dialog
							description="Al guardar se perderán los productos, descuentos y asignaciones. Se conservarán el monto total y el archivo del comprobante. Revisa la nueva división antes de guardar."
							fallbackFocus={selectedSplit}
							onClose={() => setConfirmRemoval(false)}
							open={confirmRemoval}
							title="¿Quitar todas las líneas de la boleta?"
						>
							<div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
								<Button onClick={() => setConfirmRemoval(false)} variant="secondary">
									Conservar líneas
								</Button>
								<Button
									onClick={() => {
										setConfirmRemoval(false);
										fields.removeLines();
									}}
									variant="danger"
								>
									Quitar todas las líneas
								</Button>
							</div>
						</Dialog>
					</section>
				) : (
					<fieldset
						className="border-line grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
						id="splitMode"
					>
						<legend className="px-1 text-sm font-semibold">¿Cómo se divide?</legend>
						<div className="grid min-w-0 gap-2 sm:grid-cols-3">
							{splitModeOptions.map((option) => {
								const selected = splitMode === option.value;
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
											onChange={() => fields.changeSplitMode(option.value)}
											ref={selected ? selectedSplit : undefined}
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

				{splitMode !== "equal" && !itemization ? (
					<fieldset
						className="border-accent/20 bg-accent/5 grid max-w-full min-w-0 scroll-mt-4 gap-4 rounded-2xl border p-4 sm:col-span-2"
						id="shareAllocations"
					>
						<legend className="px-1 text-sm font-semibold">
							{splitMode === "custom" ? "Montos por persona" : "Montos iniciales"}
						</legend>
						<div className="grid min-w-0 gap-3">
							{selectedParticipants.map((participant) => {
								const isOpenPayer = splitMode === "open" && participant.id === payerId;
								const invalid = fields.invalidShares.has(participant.id);
								const messageId = `share-${participant.id}-message`;
								return (
									<label
										className="border-line bg-paper grid min-w-0 gap-2 rounded-xl border p-3 sm:grid-cols-[minmax(0,1fr)_min(100%,16rem)] sm:items-center"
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
											className="border-line-strong bg-paper-strong text-ink focus:border-accent focus:ring-accent/15 aria-invalid:border-danger min-h-11 w-full max-w-full min-w-0 rounded-xl border px-3 text-right text-base font-semibold tabular-nums outline-none focus:ring-3 disabled:opacity-60"
											disabled={financialFieldsLocked || isOpenPayer}
											id={`share-${participant.id}`}
											inputMode="numeric"
											onChange={(event) =>
												fields.changeShareAmount(participant.id, event.target.value)
											}
											value={
												isOpenPayer
													? fields.hasAmountErrors || !amountMinor
														? ""
														: resolvedShareAmounts[participant.id]
													: (fields.shareValues[participant.id] ?? 0)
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
						<div
							className="border-line flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm tabular-nums"
							aria-live="polite"
						>
							{fields.hasAmountErrors || !Number.isSafeInteger(allocatedTotal) ? (
								<span className="text-danger">Revisa los montos antes de continuar.</span>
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
						{errors.shareAllocations?.[0] ? (
							<span className="text-danger text-xs" role="alert">
								{errors.shareAllocations[0]}
							</span>
						) : null}
					</fieldset>
				) : null}

				{isNew && payerId && eligibleInitialPaidParticipants.length > 0 ? (
					<fieldset
						className="border-positive/20 bg-positive/5 grid max-w-full min-w-0 scroll-mt-4 gap-3 rounded-2xl border p-4 sm:col-span-2"
						id="initialPaidParticipantIds"
					>
						<legend className="px-1 text-sm font-semibold">¿Quién ya pagó su parte?</legend>
						<p className="text-ink-muted flex items-start gap-2 text-xs leading-5">
							<BadgeCheck aria-hidden className="text-positive mt-0.5 shrink-0" size={16} />
							Marca reembolsos ya recibidos. En una cuenta abierta se guarda exactamente el monto
							indicado arriba.
						</p>
						<div className="grid min-w-0 gap-2 sm:grid-cols-2">
							{eligibleInitialPaidParticipants.map((participant) => {
								const paid = initialPaidParticipantIds.includes(participant.id);
								const shareAmount = resolvedShareAmounts[participant.id] ?? 0;
								const withoutAmount = paidWithoutAmount.includes(participant);
								return (
									<label
										className={`flex min-h-12 min-w-0 items-center gap-3 rounded-xl border px-4 py-3 ${
											paid ? "border-positive/40 bg-positive/10" : "border-line bg-paper"
										} cursor-pointer ${CLOSED_OPTION}`}
										key={participant.id}
									>
										<input
											aria-describedby={withoutAmount ? paidErrorId(participant.id) : undefined}
											aria-invalid={withoutAmount}
											checked={paid}
											// Leaves room for the messages below when focus scrolls here.
											className="accent-positive size-4 scroll-mb-28"
											disabled={fields.hasAmountErrors || (shareAmount === 0 && !paid)}
											id={paidInputId(participant.id)}
											onChange={(event) => fields.togglePaid(participant.id, event.target.checked)}
											type="checkbox"
										/>
										<span className="min-w-0">
											<strong className="block text-sm">{participant.name}</strong>
											<span className="text-ink-muted text-xs tabular-nums">
												{fields.hasAmountErrors ? "Por revisar" : formatMoney(shareAmount)}
											</span>
										</span>
									</label>
								);
							})}
						</div>
						{paidWithoutAmount.map(({ id, name }) => (
							<p
								className="text-danger text-xs leading-5 [overflow-wrap:anywhere]"
								id={paidErrorId(id)}
								key={id}
							>
								{paidWithoutAmountError(name)}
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
						className={`border-line bg-paper-strong/55 focus-within:ring-accent/20 flex min-w-0 cursor-pointer items-center justify-between gap-4 rounded-2xl border p-4 transition focus-within:ring-3 sm:col-span-2 ${CLOSED_OPTION}`}
					>
						<span className="flex min-w-0 items-start gap-3">
							<span className="bg-accent/10 text-accent-strong mt-0.5 grid size-9 shrink-0 place-items-center rounded-full">
								<Mail aria-hidden size={17} />
							</span>
							<span className="min-w-0">
								<strong className="block text-sm">Enviar notificaciones por correo</strong>
								<span className="text-ink-muted mt-1 block text-xs leading-5">
									{draft
										? "Avisa a las personas participantes cuando se publique el gasto."
										: "Avisa a las personas participantes cuando guardes el gasto."}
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
			</div>

			<div className="border-line bg-paper-strong/55 rounded-2xl border p-4 text-sm">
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
		</>
	);
}
