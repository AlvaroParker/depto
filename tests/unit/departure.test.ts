import { describe, expect, it } from "vitest";
import { billPeriodProblem, prorateBill } from "@/lib/util/departure";

const bill = (
	totalMinor: number,
	departureOn: string,
	othersIds = ["ana", "beto"],
	[periodStart, periodEnd] = ["2026-06-01", "2026-06-30"],
) =>
	prorateBill({ departingId: "sol", departureOn, othersIds, periodEnd, periodStart, totalMinor });

describe("prorateBill", () => {
	it.each([
		{ amounts: [4_000, 13_000, 13_000], days: 12, on: "2026-06-12", total: 30_000 },
		// Both ends count, so leaving on the first day still pays for that day.
		{ amounts: [333, 14_834, 14_833], days: 1, on: "2026-06-01", total: 30_000 },
		{ amounts: [10_000, 10_000, 10_000], days: 30, on: "2026-06-30", total: 30_000 },
		// Leaving after the period pays a full share, never more.
		{ amounts: [10_000, 10_000, 10_000], days: 30, on: "2026-08-15", total: 30_000 },
		// 45 * 1 / 90 is exactly half a peso, which rounds up.
		{ amounts: [1, 22, 22], days: 1, on: "2026-06-01", total: 45 },
	])("charges $days days of $total as $amounts", ({ amounts, days, on, total }) => {
		const result = bill(total, on)!;
		expect(result.parts.map(({ amountMinor }) => amountMinor)).toEqual(amounts);
		expect(result).toMatchObject({ daysPresent: days, daysTotal: 30, peopleCount: 3 });
	});

	it("adds up exactly beyond the precision of floating point", () => {
		const total = Number.MAX_SAFE_INTEGER;
		const { parts } = bill(total, "2026-06-17")!;
		expect(parts.reduce((sum, { amountMinor }) => sum + BigInt(amountMinor), 0n)).toBe(
			BigInt(total),
		);
	});

	it("has nothing to prorate for someone who left before the period", () => {
		expect(bill(30_000, "2026-05-31")).toBeNull();
	});
});

// The form and the API share this limit, so moving it changes which proposals are accepted.
it.each([
	["2026-06-01", "2026-06-01", undefined],
	["2026-06-02", "2026-06-01", "El periodo no puede terminar antes de empezar."],
	["2026-01-01", "2027-01-02", undefined],
	["2026-01-01", "2027-01-03", "Son 368 días. El periodo no puede superar un año."],
])("checks a bill from %s to %s", (start, end, problem) => {
	expect(billPeriodProblem(start, end)).toBe(problem);
});
