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

	it("carries earlier offsets into opening balances and dates only this month's reduction", () => {
		const share = {
			expenseId: "gas",
			shareId: "gas",
			name: "Gas",
			expenseDate: "2026-10-01",
			payerId: "other",
			participantId: "me",
			shareMinor: 7000,
			totalMinor: 7000,
			remainingMinor: 1000,
		};
		const agreements = [
			{ settlementId: "first", appliedAt: "2026-10-23T18:00:00Z" },
			{ settlementId: "second", appliedAt: "2026-12-01T02:59:59Z" },
		];
		const expenses = agreements.map(({ settlementId }) => ({
			...share,
			expenseId: settlementId,
			shareId: settlementId,
			name: "Pan",
			payerId: "me",
			participantId: "other",
			shareMinor: 3000,
			totalMinor: 3000,
			remainingMinor: 0,
		}));
		const report = calculateMonthlyStatement({
			householdId: "home",
			month: "2026-11",
			participantId: "me",
			people: [],
			shares: [share, ...expenses],
			payments: [],
			changes: [],
			offsets: agreements.flatMap((agreement, i) =>
				[share, expenses[i]].map((s) => ({
					...agreement,
					redirectRole: null,
					reversedAt: null,
					latestExpenseDate: s.expenseDate,
					shareId: s.shareId,
					expenseId: s.expenseId,
					expenseName: s.name,
					debtorId: s.participantId,
					creditorId: s.payerId,
					amountMinor: 3000,
				})),
			),
		});
		expect(report).toMatchObject({
			owed: {
				opening: { amountMinor: 4000 },
				offsetMinor: 3000,
				appliedMinor: 0,
				closing: { amountMinor: 1000 },
			},
			due: {
				opening: { amountMinor: 3000 },
				offsetMinor: 3000,
				appliedMinor: 0,
				closing: { amountMinor: 0 },
			},
			cash: [],
			undated: [],
			explanation: {
				owed: { applied: [], offsets: [{ settlementId: "second", effectiveOn: "2026-11-30" }] },
				due: { applied: [], offsets: [{ settlementId: "second", effectiveOn: "2026-11-30" }] },
			},
		});
	});

	it("counts a direct transfer and an ordinary payment on the same debt only once each", () => {
		const share = {
			expenseId: "gas",
			shareId: "mine",
			name: "Gas",
			expenseDate: "2026-11-01",
			payerId: "ana",
			participantId: "me",
			shareMinor: 9000,
			totalMinor: 9000,
			remainingMinor: 1000,
		};
		const payment = {
			debtorId: "me",
			paidOn: "2026-11-05",
			recordedAt: "2026-11-05T14:00Z",
			source: "exact" as const,
			evidence: "recorded" as const,
			unsupportedCurrency: false,
			unappliedMinor: 0,
			heldMinor: 0,
			voidedAt: null,
		};
		const report = calculateMonthlyStatement({
			householdId: "home",
			month: "2026-11",
			participantId: "me",
			people: [],
			changes: [],
			shares: [share],
			offsets: [
				{
					settlementId: "agreement",
					redirectRole: "payer",
					appliedAt: payment.recordedAt,
					reversedAt: null,
					shareId: share.shareId,
					expenseId: share.expenseId,
					expenseName: share.name,
					latestExpenseDate: share.expenseDate,
					debtorId: "me",
					creditorId: "ana",
					amountMinor: 6000,
				},
			],
			payments: [
				{
					...payment,
					id: "direct",
					creditorId: "beto",
					amountMinor: 6000,
					appliedMinor: 6000,
					redirectId: "agreement",
					redirectedMinor: 6000,
					allocations: [],
				},
				{
					...payment,
					id: "ordinary",
					creditorId: "ana",
					amountMinor: 2000,
					appliedMinor: 2000,
					allocations: [
						{
							id: 1,
							amountMinor: 2000,
							shareId: share.shareId,
							expenseId: share.expenseId,
							expenseName: share.name,
							expenseDate: share.expenseDate,
							deletedAt: null,
							appliedAt: null,
							releasedAt: null,
							releaseReason: null,
						},
					],
				},
			],
		});
		expect(report.sent.datedMinor).toBe(8000);
		expect(report.owed).toMatchObject({
			appliedMinor: 2000,
			redirectedMinor: 6000,
			offsetMinor: 0,
			closing: { amountMinor: 1000 },
		});
		expect(report.explanation.owed).toMatchObject({
			redirectCashMinor: 6000,
			paid: { thisMonthMinor: 2000 },
			applied: [{ transferId: "ordinary" }],
			cashElsewhere: { otherMonthsMinor: 0, retiredMinor: 0, heldMinor: 0, unappliedMinor: 0 },
		});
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
				offsets: [],
				changes: [],
			}),
		).toThrow(RangeError);
	});
});
