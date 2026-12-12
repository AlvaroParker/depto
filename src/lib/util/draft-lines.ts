import type { DraftItemization } from "@/lib/types/expense-draft";
import { createId } from "@/lib/util/ids";

export type DraftLine = DraftItemization["items"][number];

/** The same product, amount, and people, whatever its ID. No people means everyone in the split. */
export function sameLineContent(
	left: DraftLine | undefined,
	right: DraftLine | undefined,
): boolean {
	if (!left || !right) return left === right;
	const people = ({ participantIds }: DraftLine) =>
		JSON.stringify(participantIds ? [...participantIds].sort() : null);
	return (
		left.label === right.label &&
		left.netAmountMinor === right.netAmountMinor &&
		(left.originalAmountMinor ?? null) === (right.originalAmountMinor ?? null) &&
		(left.lineDiscountMinor ?? null) === (right.lineDiscountMinor ?? null) &&
		(left.type === "charge") === (right.type === "charge") &&
		people(left) === people(right)
	);
}

/**
 * Gives every line an ID, so an editor can follow it across saves and into the expense. A line sent
 * without one that matches a stored line is that line: sending it again never turns it into another.
 */
export function withLineIds(lines: DraftLine[], stored: DraftLine[] = []): DraftLine[] {
	const taken = new Set(lines.flatMap((line) => (line.id ? [line.id] : [])));
	return lines.map((line) => {
		if (line.id) return line;
		const match = stored.find(
			(candidate) => candidate.id && !taken.has(candidate.id) && sameLineContent(candidate, line),
		);
		const id = match?.id ?? createId();
		taken.add(id);
		return { ...line, id };
	});
}
