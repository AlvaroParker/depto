"use client";

import { useMemo, useState } from "react";
import type { TransferLine } from "@/lib/types/transfer";
import { formatExpenseDate } from "@/lib/util/format";

export type Purchase = Pick<TransferLine, "expenseDate" | "expenseId" | "name">;

export interface PurchaseLabel {
	/** The date, with the purchase number when that day has another one with the same name. */
	detail: string;
	/** Just the name while nothing else shares it. */
	label: string;
}

export type LabelPurchase = (purchase: Purchase) => PurchaseLabel;

const NO_PURCHASES: Purchase[] = [];

const dayKey = ({ expenseDate, name }: Purchase) => JSON.stringify([expenseDate, name]);
const versionKey = (purchase: Purchase) => `${purchase.expenseId}:${dayKey(purchase)}`;

/** Only appends, so a purchase keeps its number after the ones before it are paid. */
function addPurchases(known: Purchase[], seen: Purchase[]): Purchase[] {
	const keys = new Set(known.map(versionKey));
	const added = seen.filter((purchase) => {
		const key = versionKey(purchase);
		if (keys.has(key)) return false;
		keys.add(key);
		return true;
	});
	return added.length ? [...known, ...added] : known;
}

function labelPurchases(known: Purchase[]): LabelPurchase {
	const names = new Map<string, Set<string>>();
	const days = new Map<string, Map<string, number>>();
	for (const purchase of known) {
		const { expenseId, name } = purchase;
		names.set(name, (names.get(name) ?? new Set()).add(expenseId));
		const day = days.get(dayKey(purchase)) ?? new Map<string, number>();
		days.set(dayKey(purchase), day.set(expenseId, day.size + 1));
	}
	return (purchase) => {
		const date = formatExpenseDate(purchase.expenseDate);
		const day = days.get(dayKey(purchase));
		const number = day?.get(purchase.expenseId);
		const detail = day && day.size > 1 && number ? `${date}, compra ${number}` : date;
		const unique = (names.get(purchase.name)?.size ?? 0) < 2;
		return { detail, label: unique ? purchase.name : `${purchase.name}, ${detail}` };
	};
}

/**
 * Tells repeated purchases apart the same way in every step of a form. Numbers follow the complete
 * list, never the payment order or the part that a review pays.
 */
export function usePurchaseLabels(
	/** Everything owed, oldest first. */
	expenses: Purchase[],
	/** The review on screen, which can know about a newer purchase than the page. */
	lines: Purchase[] = NO_PURCHASES,
	/** What an earlier copy of the form had already numbered. */
	initial: Purchase[] = NO_PURCHASES,
): { labelOf: LabelPurchase; purchases: Purchase[] } {
	const [known, setKnown] = useState(initial);
	const purchases = useMemo(
		() => addPurchases(known, [...expenses, ...lines]),
		[expenses, known, lines],
	);
	if (purchases !== known) setKnown(purchases);
	const labelOf = useMemo(() => labelPurchases(purchases), [purchases]);
	return { labelOf, purchases };
}

/** Repeated purchases have commas in their label, which would blur where each one ends. */
export function joinLabels(purchases: Purchase[], labelOf: LabelPurchase): string {
	const labels = purchases.map((purchase) => labelOf(purchase).label);
	return labels.join(labels.some((label) => label.includes(",")) ? " · " : ", ");
}
