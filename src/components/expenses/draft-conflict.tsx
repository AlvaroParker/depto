"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
	changedLineOrder,
	compareRevisions,
	type DraftEdit,
	type DraftField,
	type DraftFieldGroup,
	lineNumbers,
	mergeDrafts,
	sameField,
	sameReceipt,
	storedContent,
} from "@/components/expenses/draft-content";
import { SavingLabel } from "@/components/expenses/draft-saving-label";
import { Button } from "@/components/ui/button";
import { ExpenseDateSchema } from "@/lib/types/expense";
import type { DraftItem, ExpenseDraft, ExpenseDraftContent } from "@/lib/types/expense-draft";
import type { ExpenseKind } from "@/lib/types/expense-kind";
import type { Participant } from "@/lib/types/participant";
import { productPart } from "@/lib/types/product";
import { sameLineContent } from "@/lib/util/draft-lines";
import { draftShares } from "@/lib/util/expense-shares";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { comparableName, participantNames } from "@/lib/util/participant-names";
import { describeProduct } from "@/lib/util/product-measure";
import {
	isCharge,
	itemizationProblem,
	linePrice,
	lineProblems,
	type ReceiptLineChoice,
	withLineIds,
} from "@/lib/util/receipt-lines";

interface Change {
	label: string;
	value: string;
}

type Describe = (
	group: DraftFieldGroup,
	content: ExpenseDraftContent,
	other: ExpenseDraftContent,
) => Change[];

const SPLIT_LABEL = "División";

const receiptLines = ({ itemization }: ExpenseDraftContent) =>
	new Map<string, DraftItem>(
		itemization ? withLineIds(itemization).items.map((item) => [item.id!, item]) : [],
	);

/** Writes a group the way a person would read it, leaving out what both versions share. */
function describer(
	expenseKinds: ExpenseKind[],
	participants: Participant[],
	numbers: Map<string, number>,
	paymentChoices: string[],
): Describe {
	const names = participantNames(participants);
	const people = (ids: string[]) =>
		ids.map((id) => names.get(id) ?? "Otra persona").join(", ") || "Nadie";

	/** The amount is what the mark settles, and it can differ while the people are the same. */
	function paid(content: ExpenseDraftContent): string {
		const shares = draftShares(content, [...names.keys()]);
		return (
			content.initialPaidParticipantIds
				.map((id) => `${people([id])}${shares[id] ? ` ${formatMoney(shares[id])}` : ""}`)
				.join(", ") || "Nadie"
		);
	}

	function split({ itemization, shareAllocations, splitMode }: ExpenseDraftContent): string {
		if (itemization) {
			const { discountMinor, items } = itemization;
			if (itemizationProblem(itemization))
				return `Boleta sin terminar con ${items.length} ${items.length === 1 ? "línea" : "líneas"}`;
			const total = items.reduce((sum, item) => sum + BigInt(item.netAmountMinor ?? 0), 0n);
			return `Boleta con ${items.length} ${items.length === 1 ? "línea" : "líneas"} por ${formatMoney(total - BigInt(discountMinor ?? 0))}`;
		}
		if (splitMode === "equal") return "Partes iguales";
		const amounts = shareAllocations
			.map((share) => `${people([share.participantId])} ${formatMoney(share.shareAmountMinor)}`)
			.join(", ");
		return `${splitMode === "open" ? "Cuenta abierta" : "Montos específicos"}: ${amounts || "sin montos"}`;
	}

	const priceOf = (item: DraftItem) => {
		const price = linePrice(item);
		const amounts = [price == null ? "Sin precio" : formatMoney(price)];
		if (item.originalAmountMinor !== undefined || item.lineDiscountMinor != null) {
			amounts.push(
				item.lineDiscountMinor == null
					? "Falta el descuento"
					: `Descuento de ${formatMoney(item.lineDiscountMinor)}`,
				item.netAmountMinor == null ? "Falta el neto" : `Neto ${formatMoney(item.netAmountMinor)}`,
			);
		}
		if (lineProblems(item).length) amounts.push("Sin terminar");
		return amounts.join(" · ");
	};

	/** Choosing a whole line also chooses its details, so then they have to be in sight. */
	function line(
		item: DraftItem,
		{ participantIds }: ExpenseDraftContent,
		withDetails = true,
	): string {
		const detail = [
			item.label || "Sin nombre",
			isCharge(item) ? "Cargo" : "Producto",
			priceOf(item),
			item.participantIds ? people(item.participantIds) : `Todos (${people(participantIds)})`,
			withDetails ? describeProduct(item.product) : null,
		];
		return detail.filter(Boolean).join(" · ");
	}

	/** These lines as they are here, and the ones only the other version has. */
	function lineChanges(
		choices: ReceiptLineChoice[],
		content: ExpenseDraftContent,
		other: ExpenseDraftContent,
	): Change[] {
		const own = receiptLines(content);
		const rest = receiptLines(other);
		const missing = choices.flatMap(({ lineId }) =>
			own.has(lineId) ? [] : (rest.get(lineId) ?? []),
		);
		return [
			...choices.flatMap(({ lineId, part }) => {
				const item = own.get(lineId);
				return item
					? [{ label: `Línea ${numbers.get(lineId)}`, value: line(item, content, !part) }]
					: [];
			}),
			...(missing.length
				? [
						{
							label: "No incluye",
							value: missing
								.map((item) => `${item.label || "Sin nombre"} ${priceOf(item)}`)
								.join(", "),
						},
					]
				: []),
		];
	}

	/** Two receipts can have as many lines and the same sum, and still charge other people. */
	function receiptChanges(content: ExpenseDraftContent, other: ExpenseDraftContent): Change[] {
		const own = receiptLines(content);
		const rest = receiptLines(other);
		const reordered =
			changedLineOrder(own.keys(), numbers) || changedLineOrder(rest.keys(), numbers);
		const differing = [...numbers.keys()].filter(
			(id) => !sameLineContent(own.get(id), rest.get(id)),
		);
		const discount = content.itemization?.discountMinor ?? 0;
		const changes = [
			...(reordered
				? []
				: lineChanges(
						differing.map((lineId) => ({ lineId })),
						content,
						other,
					)),
			...(discount === (other.itemization?.discountMinor ?? 0)
				? []
				: [{ label: "Descuento global", value: formatMoney(discount) }]),
		];
		if (reordered) {
			// With two insertions even identical products can have distinct IDs. Show
			// their actual positions in each option, including on an incomplete receipt.
			const otherItems = [...rest.values()];
			const items = [...own.values()];
			for (let index = 0; index < Math.max(items.length, otherItems.length); index++) {
				const item = items[index];
				const alternative = otherItems[index];
				if (item?.id === alternative?.id && sameLineContent(item, alternative)) continue;
				changes.push({
					label: `Posición ${index + 1}`,
					value: item ? line(item, content) : "Sin línea",
				});
			}
			const shares = draftShares(content, [...names.keys()]);
			changes.push({
				label: "Por persona",
				value:
					[...names]
						.flatMap(([id, name]) =>
							shares[id] === undefined ? [] : [`${name} ${formatMoney(shares[id])}`],
						)
						.join(", ") || "Faltan datos",
			});
		}
		const summary = split(content);
		return changes.length === 0 || summary !== split(other)
			? [{ label: SPLIT_LABEL, value: summary }, ...changes]
			: changes;
	}

	function value(field: DraftField, content: ExpenseDraftContent): string {
		switch (field) {
			case "amountMinor":
				return content.amountMinor ? formatMoney(content.amountMinor) : "Sin monto";
			case "expenseDate":
				if (!content.expenseDate) return "Sin fecha";
				return ExpenseDateSchema.safeParse(content.expenseDate).success
					? formatExpenseDate(content.expenseDate)
					: `${content.expenseDate} (fecha no válida)`;
			case "initialPaidParticipantIds":
				return paid(content);
			case "participantIds":
				return people(content.participantIds);
			case "kindId":
				return content.kindId
					? (expenseKinds.find((kind) => kind.id === content.kindId)?.name ?? "Otra categoría")
					: "Sin categoría";
			case "paidByParticipantId":
				return content.paidByParticipantId ? people([content.paidByParticipantId]) : "Sin definir";
			case "sendEmailNotifications":
				return content.sendEmailNotifications ? "Enviar avisos" : "No enviar avisos";
			case "itemization":
			case "shareAllocations":
			case "splitMode":
				return split(content);
			default:
				return content[field] || "Vacío";
		}
	}

	// Only a group that joins several decisions needs to name each one.
	const labels: Partial<Record<DraftField, string>> = {
		amountMinor: "Monto",
		currency: "Moneda",
		folio: "Folio",
		initialPaidParticipantIds: "Ya pagó su parte",
		itemization: SPLIT_LABEL,
		merchantRut: "RUT del comercio",
		paidByParticipantId: "Pagó",
		participantIds: "Participan",
		receiptType: "Tipo de documento",
		shareAllocations: SPLIT_LABEL,
		splitMode: SPLIT_LABEL,
	};
	return (group, content, other) => {
		if (group.lineName) {
			return [
				{
					label: `${group.label} ${numbers.get(group.lineName.id)}`,
					value: group.lineName.name || "Sin nombre",
				},
			];
		}
		if (group.receipt === "discount") {
			return [{ label: group.label, value: formatMoney(content.itemization?.discountMinor ?? 0) }];
		}
		const choices = group.receipt?.lines ?? [];
		if (group.receipt && group.fields.length === 0) {
			const [{ lineId, part }] = choices;
			const item = receiptLines(content).get(lineId);
			if (!item) return [{ label: group.label, value: "Línea eliminada" }];
			if (part && part !== "amounts") {
				const details = describeProduct(productPart(item.product, part));
				// The line is named because its number alone says little in a long receipt.
				return [
					{
						label: group.label,
						value: `${item.label || "Sin nombre"} · ${details || "Sin ese dato"}`,
					},
				];
			}
			return [{ label: group.label, value: line(item, content, !part) }];
		}
		const combined =
			Boolean(group.receipt) || new Set(group.fields.map((field) => labels[field])).size > 1;
		const rows = new Map<string, string>();
		for (const field of group.fields) {
			// The same mark settles another amount when anything else in the group differs.
			const settled = combined && field === "initialPaidParticipantIds";
			if (!settled && sameField(field, content, other)) continue;
			const changes =
				labels[field] === SPLIT_LABEL && content.itemization
					? receiptChanges(content, other)
					: [{ label: labels[field], value: value(field, content) }];
			for (const { label, value: text } of changes) {
				const named = combined || label !== labels[field];
				rows.set((named && label) || group.label, text);
			}
			if (settled && paymentChoices.length) {
				// Both versions can say “Nadie” but leave a different amount to pay.
				const shares = draftShares(content, [...names.keys()]);
				const pending = paymentChoices.filter(
					(id) =>
						id !== content.paidByParticipantId &&
						!content.initialPaidParticipantIds.includes(id) &&
						shares[id] > 0,
				);
				if (pending.length)
					rows.set(
						"Pendiente",
						pending.map((id) => `${people([id])} ${formatMoney(shares[id])}`).join(", "),
					);
			}
		}
		return [
			...[...rows].map(([label, text]) => ({ label, value: text })),
			...lineChanges(choices, content, other),
		];
	};
}

/** Always the whole text, line breaks included. A cut could hide exactly what differs. */
function ChangeText({ change, labeled = true }: { change: Change; labeled?: boolean }) {
	return (
		<span className="block [overflow-wrap:anywhere] whitespace-pre-line">
			{labeled ? <strong className="font-semibold">{change.label}: </strong> : null}
			{change.value}
		</span>
	);
}

function ChangeList({ changes, title }: { changes: Change[]; title: string }) {
	if (changes.length === 0) return null;
	return (
		<div>
			<p className="text-ink-muted">{title}</p>
			<ul className="mt-1 grid gap-1">
				{changes.map((change) => (
					<li key={change.label}>
						<ChangeText change={change} />
					</li>
				))}
			</ul>
		</div>
	);
}

export const DRAFT_CONFLICT_ID = "draft-conflict";

interface DraftConflictProps {
	edit?: DraftEdit;
	/** The version the edits started from. */
	base: ExpenseDraft;
	expenseKinds: ExpenseKind[];
	/** Moves focus here, unless the page opened this way. */
	focusOnMount: boolean;
	latest: ExpenseDraft;
	mine: ExpenseDraftContent;
	note?: string;
	onDiscard: () => void;
	onSave: (merged: ExpenseDraftContent, payments: string[]) => void;
	/** The roster whose labels the person has already reviewed in the form. */
	participants: Participant[];
	pending: boolean;
	reviewedPayments: string[];
	saving: boolean;
}

/** The saved version is fixed while the comparison is open. The editable side can change.
 * Tie an answer only to the fields it decides, excluding names already kept on both sides. */
function questionKeys(
	groups: DraftFieldGroup[],
	mine: ExpenseDraftContent,
	theirs: ExpenseDraftContent,
	payments: string[],
) {
	const names = new Map(theirs.itemization?.items.map((item) => [item.id, item.label]));
	const items = mine.itemization?.items.map((item) =>
		item.id && names.get(item.id) === item.label ? { ...item, label: undefined } : item,
	);
	const lines = new Map(items?.map((item) => [item.id, item]));
	// Only what the choice takes from the line, so writing another detail keeps the answer.
	const decided = ({ lineId, part }: ReceiptLineChoice) => {
		const item = lines.get(lineId);
		if (!item || !part) return [lineId, item];
		return [
			lineId,
			part,
			part === "amounts" ? { ...item, product: undefined } : productPart(item.product, part),
		];
	};
	const discount = mine.itemization?.discountMinor ?? 0;
	return groups.map(({ fields, receipt }) =>
		JSON.stringify([
			fields.map((field) => [
				field,
				field === "itemization" && items ? [discount, items] : mine[field],
			]),
			receipt === "discount" ? discount : receipt?.lines.map(decided),
			fields.includes("initialPaidParticipantIds") ? payments : undefined,
		]),
	);
}

/**
 * Two people edited the same draft. What only one of them changed is kept without asking. Where
 * both changed the same thing, saving waits for a choice, because either answer drops a real edit.
 */
export function DraftConflict({
	edit,
	base,
	expenseKinds,
	focusOnMount,
	latest,
	mine: written,
	note,
	onDiscard,
	onSave,
	participants,
	pending,
	reviewedPayments,
	saving,
}: DraftConflictProps) {
	const id = useId();
	const panel = useRef<HTMLElement>(null);
	const [choices, setChoices] = useState<Record<string, "mine" | "theirs">>({});
	const [unanswered, setUnanswered] = useState(false);
	const {
		local: mine,
		mine: onlyMine,
		overlapping,
		paymentChoices,
		remote: theirs,
		theirs: onlyTheirs,
	} = compareRevisions(base, written, latest, edit, reviewedPayments, participants);
	const questions = questionKeys(overlapping, mine, theirs, paymentChoices);
	// A question that goes away and later returns needs a new answer.
	const current = new Set(questions);
	const answers = Object.entries(choices).filter(([key]) => current.has(key));
	if (answers.length !== Object.keys(choices).length) setChoices(Object.fromEntries(answers));
	// A namesake added in the competing version must not take a number already
	// shown in the form. Keep household order for remainder pesos in both splits.
	const known = new Set(participants.map(({ id }) => id));
	const seen = new Set(participants.map(({ name }) => comparableName(name)));
	const others = latest.participants
		.filter((person) => !known.has(person.id))
		.map((person) =>
			seen.has(comparableName(person.name))
				? { ...person, name: `${person.name} (solo en la versión guardada)` }
				: person,
		);
	const numbers = lineNumbers(storedContent(edit?.from ?? base), theirs, mine);
	const describe = describer(expenseKinds, [...participants, ...others], numbers, paymentChoices);
	const checkingPayment = reviewedPayments.length > 0 && !onlyMine.length && !overlapping.length;
	const edited = onlyMine.length > 0 || overlapping.length > 0 || checkingPayment;
	const other = latest.updatedByName;

	useEffect(() => {
		if (focusOnMount) panel.current?.focus();
	}, [focusOnMount]);

	function save() {
		const missing = questions.findIndex((key) => !choices[key]);
		if (missing >= 0) {
			setUnanswered(true);
			document.getElementById(`${id}-${missing}-theirs`)?.focus();
			return;
		}
		const kept = overlapping.filter((_, index) => choices[questions[index]] === "mine");
		// Choosing the saved payment is a decision too. It won't appear in the
		// patch, but a newer version can still contradict it before that save.
		onSave(mergeDrafts(mine, theirs, [...onlyMine, ...kept]), paymentChoices);
	}

	const theirChanges = [
		...onlyTheirs.flatMap((group) => describe(group, theirs, mine)),
		...(sameReceipt(latest, base)
			? []
			: [{ label: "Comprobante", value: latest.receipt?.filename ?? "Sin comprobante" }]),
		...(latest.visibility === base.visibility
			? []
			: [
					{
						label: "Quién lo ve",
						value: latest.visibility === "household" ? "Toda la casa" : "Solo quien lo creó",
					},
				]),
	];
	return (
		<section
			aria-labelledby={`${id}-title`}
			className="border-pending/30 bg-pending/8 grid min-w-0 gap-5 rounded-2xl border p-4 text-sm leading-6 outline-none sm:p-5"
			id={DRAFT_CONFLICT_ID}
			ref={panel}
			tabIndex={-1}
		>
			<div>
				<h2 className="text-base font-semibold [overflow-wrap:anywhere]" id={`${id}-title`}>
					{other} guardó cambios mientras editabas
				</h2>
				<p className="text-ink-muted">
					{overlapping.length > 0
						? "Las dos versiones cambian lo mismo. Elige cuál guardar en cada caso."
						: checkingPayment
							? "Tu decisión sobre quién ya pagó sigue sin confirmar. Guárdala con esta versión o descártala."
							: edited
								? "Las dos versiones cambian cosas distintas, así que se pueden guardar juntas."
								: "Carga la versión guardada para seguir."}
				</p>
				{note ? <p className="mt-1">{note}</p> : null}
			</div>

			{overlapping.map((group, index) => {
				const question = questions[index];
				const missing = unanswered && !choices[question];
				return (
					<fieldset
						aria-describedby={missing ? `${id}-${index}-error` : undefined}
						className="min-w-0"
						key={group.label}
					>
						<legend className="font-semibold">{group.label}</legend>
						<div className="mt-2 grid min-w-0 gap-2 sm:grid-cols-2">
							{(["theirs", "mine"] as const).map((side) => {
								const selected = choices[question] === side;
								const rows =
									side === "mine" ? describe(group, mine, theirs) : describe(group, theirs, mine);
								return (
									<label
										className={`bg-paper flex min-h-12 min-w-0 cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${selected ? "border-accent" : "border-line-strong hover:border-ink/40"}`}
										key={side}
									>
										<input
											checked={selected}
											className="accent-accent focus-visible:outline-accent mt-1 size-4 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
											disabled={pending}
											id={`${id}-${index}-${side}`}
											name={`${id}-${index}`}
											onChange={() => setChoices((current) => ({ ...current, [question]: side }))}
											type="radio"
										/>
										<span className="min-w-0">
											<span className="text-ink-muted block [overflow-wrap:anywhere]">
												{side === "mine" ? "Tu cambio" : `Guardado por ${other}`}
											</span>
											{rows.map((change) => (
												<ChangeText
													change={change}
													key={change.label}
													labeled={change.label !== group.label}
												/>
											))}
										</span>
									</label>
								);
							})}
						</div>
						{missing ? (
							<p className="text-danger mt-1" id={`${id}-${index}-error`} role="alert">
								Elige una opción para guardar.
							</p>
						) : null}
					</fieldset>
				);
			})}

			<ChangeList
				changes={onlyMine.flatMap((group) => describe(group, mine, theirs))}
				title="Se guardará lo que cambiaste tú:"
			/>
			<ChangeList changes={theirChanges} title={`Se mantendrá lo que cambió ${other}:`} />

			{edited && latest.visibility === "household" && base.visibility === "private" ? (
				<p className="font-semibold">
					El borrador ahora es compartido. Si guardas, toda la casa podrá ver tus cambios.
				</p>
			) : null}
			<div className="flex flex-col gap-3 sm:flex-row">
				{edited ? (
					<Button disabled={pending} onClick={save}>
						<SavingLabel saving={saving}>
							{overlapping.length > 0 ? "Guardar lo elegido" : "Guardar mis cambios"}
						</SavingLabel>
					</Button>
				) : null}
				<Button disabled={pending} onClick={onDiscard} variant="secondary">
					{edited ? "Descartar mis cambios" : "Cargar versión guardada"}
				</Button>
			</div>
		</section>
	);
}
