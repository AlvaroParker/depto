import type { DraftItemization } from "@/lib/types/expense-draft";
import { sameProduct } from "@/lib/types/product";
import { createId } from "@/lib/util/ids";

export type DraftLine = DraftItemization["items"][number];

/** The same label, amount, and people: everything in a line that decides how it is divided. */
export function sameLineAmounts(left: DraftLine, right: DraftLine): boolean {
	const people = ({ participantIds }: DraftLine) =>
		JSON.stringify(participantIds ? [...participantIds].sort() : null);
	return (
		left.label === right.label &&
		left.netAmountMinor === right.netAmountMinor &&
		left.originalAmountMinor === right.originalAmountMinor &&
		(left.lineDiscountMinor ?? null) === (right.lineDiscountMinor ?? null) &&
		(left.type === "charge") === (right.type === "charge") &&
		people(left) === people(right)
	);
}

/** The same line and product details, whatever its ID. No people means everyone in the split. */
export function sameLineContent(
	left: DraftLine | undefined,
	right: DraftLine | undefined,
): boolean {
	if (!left || !right) return left === right;
	return sameLineAmounts(left, right) && sameProduct(left.product, right.product);
}

/** A line without an ID is one the server has not answered for yet, so its content identifies it. */
export function sameItemization(
	left: DraftItemization | null | undefined,
	right: DraftItemization | null | undefined,
): boolean {
	if (!left || !right) return (left ?? null) === (right ?? null);
	return (
		(left.discountMinor ?? 0) === (right.discountMinor ?? 0) &&
		left.items.length === right.items.length &&
		left.items.every((line, index) => {
			const other = right.items[index];
			return (!line.id || !other.id || line.id === other.id) && sameLineContent(line, other);
		})
	);
}

/**
 * Gives every line an ID, so an editor can follow it across saves and into the expense. A line sent
 * without one that matches a stored line is that line: sending it again never turns it into another.
 * Reserve exact product matches first. Otherwise an older client omitting one product could take
 * the ID of a later line with the same label and price, losing the omitted details.
 */
export function withLineIds(lines: DraftLine[], stored: DraftLine[] = []): DraftLine[] {
	const taken = new Set(lines.flatMap((line) => (line.id ? [line.id] : [])));
	const match = (line: DraftLine, exact: boolean) => {
		const found = stored.find(
			(candidate) =>
				candidate.id &&
				!taken.has(candidate.id) &&
				sameLineAmounts(candidate, line) &&
				(!exact || sameProduct(candidate.product, line.product)),
		);
		if (found?.id) taken.add(found.id);
		return found?.id;
	};
	const ids = lines.map(
		(line) => line.id || (line.product !== undefined ? match(line, true) : undefined),
	);
	return lines.map((line, index) =>
		line.id ? line : { ...line, id: ids[index] ?? match(line, false) ?? createId() },
	);
}
