import { describe, expect, it } from "vitest";
import { compareDrafts, mergeDrafts } from "@/components/expenses/draft-content";
import {
	type DraftItem,
	EMPTY_DRAFT_CONTENT,
	type ExpenseDraftContent,
} from "@/lib/types/expense-draft";

const ALVARO = "alvaro";
const CAMILA = "camila";
const TRINIDAD = "trinidad";

const line = (id: string, netAmountMinor: number, participantIds?: string[]): DraftItem => ({
	id,
	label: id,
	netAmountMinor,
	...(participantIds && { participantIds }),
});

const tea = line("té", 5_000, [ALVARO]);
const teaForAll = line("té", 5_000);
const bread = line("pan", 1_000);

/** A receipt, or an equal split without lines. */
function version(participantIds: string[], items: DraftItem[] | null): ExpenseDraftContent {
	return {
		...EMPTY_DRAFT_CONTENT,
		amountMinor: 6_000,
		itemization: items && { discountMinor: null, items },
		participantIds,
	};
}

const mineFirst = [ALVARO, CAMILA];
const theirsFirst = [CAMILA, TRINIDAD];

/** Who shares each line, or the whole expense when it has none. */
function recipients({ itemization, participantIds }: ExpenseDraftContent) {
	return itemization
		? Object.fromEntries(
				itemization.items.map((item) => [item.id, item.participantIds ?? participantIds]),
			)
		: participantIds;
}

describe("lines for everyone when the people of the split change", () => {
	const base = version(mineFirst, [tea, bread]);

	it.each<[string, ExpenseDraftContent, ExpenseDraftContent, ExpenseDraftContent?]>([
		[
			"a line became for everyone",
			version(mineFirst, [teaForAll, bread]),
			version(theirsFirst, [tea, bread]),
		],
		[
			"both made the same line for everyone",
			version(mineFirst, [teaForAll, bread]),
			version(theirsFirst, [teaForAll, bread]),
		],
		[
			"a line for everyone was added",
			version(mineFirst, [tea, bread, line("queso", 3_000)]),
			version(theirsFirst, [tea, bread]),
		],
		[
			"a line for everyone has another price",
			version(mineFirst, [tea, line("pan", 9_000)]),
			version(theirsFirst, [tea, bread]),
		],
		[
			"both chose other people",
			version([ALVARO], [teaForAll, bread]),
			version(theirsFirst, [tea, bread]),
		],
		["the lines were dropped", version(mineFirst, null), version(theirsFirst, [tea, bread])],
		["both dropped the lines", version(mineFirst, null), version(theirsFirst, null)],
		[
			"the lines replaced an equal split",
			version(mineFirst, [teaForAll]),
			version(theirsFirst, null),
			version(mineFirst, null),
		],
	])("asks once when %s, whoever did it", (_change, mine, theirs, from = base) => {
		for (const [own, latest] of [
			[mine, theirs],
			[theirs, mine],
		]) {
			const { mine: kept, overlapping } = compareDrafts(from, own, latest);
			expect(overlapping).toHaveLength(1);
			// Either answer leaves each cost with the people its author was looking at.
			expect(recipients(mergeDrafts(own, latest, [...kept, ...overlapping]))).toEqual(
				recipients(own),
			);
			expect(recipients(mergeDrafts(own, latest, kept))).toEqual(recipients(latest));
		}
	});

	it("still combines lines with their own people, even next to one that needs a choice", () => {
		const milk = line("leche", 2_000, [CAMILA]);
		const theirs = version(theirsFirst, [tea, bread]);
		const apart = compareDrafts(base, version(mineFirst, [tea, bread, milk]), theirs);
		expect(apart.overlapping).toEqual([]);
		const combined = mergeDrafts(version(mineFirst, [tea, bread, milk]), theirs, apart.mine);
		expect(recipients(combined)).toEqual({
			leche: [CAMILA],
			pan: theirsFirst,
			té: [ALVARO],
		});

		const mine = version(mineFirst, [teaForAll, bread, milk]);
		const { mine: kept, overlapping } = compareDrafts(base, mine, theirs);
		expect(overlapping).toHaveLength(1);
		expect(recipients(mergeDrafts(mine, theirs, kept))).toEqual(recipients(combined));
	});

	it("asks about people taken back while an earlier save was still unconfirmed", () => {
		const latest = version(theirsFirst, [teaForAll, bread]);
		const { mine, overlapping, theirs } = compareDrafts(base, base, latest, ["participantIds"]);
		expect([mine, theirs]).toEqual([[], []]);
		expect(recipients(mergeDrafts(base, latest, overlapping))).toEqual(recipients(base));
	});

	it("leaves an ordinary equal split and its people apart", () => {
		const mine = { ...version(mineFirst, null), amountMinor: 8_000 };
		const { overlapping } = compareDrafts(
			version(mineFirst, null),
			mine,
			version(theirsFirst, null),
		);
		expect(overlapping).toEqual([]);
	});
});
