import { describe, expect, it } from "vitest";
import {
	calculateMonthlyStatement,
	santiagoDay,
	StatementMonth,
} from "@/lib/util/monthly-statement";

describe("statement dates and exact CLP", () => {
	it.each([
		["2026-12-01T02:59:59Z", "2026-11-30"],
		["2026-12-01T03:00:00Z", "2026-12-01"],
		["2026-07-01T03:30:00Z", "2026-06-30"],
	])("uses the Santiago calendar for %s", (instant, day) => {
		expect(santiagoDay(instant)).toBe(day);
	});

	it.each([
		{ value: "2025-00" },
		{ value: "2026-13" },
		{ value: "2026-2" },
		{ value: ["2026-01", "2026-02"] },
	])("rejects invalid or ambiguous periods", ({ value }) => {
		expect(StatementMonth.safeParse(value).success).toBe(false);
	});

	it("refuses a rounded total even when both individual amounts are safe", () => {
		const shares = [Number.MAX_SAFE_INTEGER, 2].map((shareMinor, i) => ({
			expenseId: String(i),
			shareId: String(i),
			name: "Compra",
			expenseDate: "2026-11-01",
			payerId: "me",
			participantId: "me",
			shareMinor,
			totalMinor: shareMinor,
			remainingMinor: 0,
		}));
		expect(() =>
			calculateMonthlyStatement({
				householdId: "home",
				month: "2026-11",
				participantId: "me",
				people: [],
				shares,
				payments: [],
				changes: [],
			}),
		).toThrow(RangeError);
	});
});
