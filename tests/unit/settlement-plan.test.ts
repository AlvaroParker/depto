import { describe, expect, it } from "vitest";
import {
	calculateSettlementPlan,
	type SettlementObligation,
	type SettlementPath,
} from "@/lib/settlement-plan";

function share(
	shareId: string,
	debtorId: string,
	creditorId: string,
	remainingMinor: number,
): SettlementObligation {
	return {
		householdId: "home",
		shareId,
		expenseId: `expense-${shareId}`,
		expenseVersion: 2,
		debtorId,
		creditorId,
		remainingMinor,
	};
}

describe("calculateSettlementPlan", () => {
	it("separates a reciprocal offset from the direct payment of the remaining difference", () => {
		const input = [share("a", "A", "B", 75), share("b", "B", "A", 35)];
		const before = structuredClone(input);
		const plan = calculateSettlementPlan(input);
		expect(input).toEqual(before);
		expect(plan.obligations).toEqual(before);
		expect(plan.transfers).toEqual([
			{
				debtorId: "A",
				creditorId: "B",
				amountMinor: 40,
				paths: [{ amountMinor: 40, shareIds: ["a"], requiredAgreementParticipantIds: [] }],
			},
		]);
		expect(plan.offsets).toEqual([
			{ amountMinor: 35, shareIds: ["a", "b"], requiredAgreementParticipantIds: ["A", "B"] },
		]);
	});

	it("keeps direct and redirected payments to the same person separately confirmable", () => {
		const plan = calculateSettlementPlan([
			share("ab", "A", "B", 10),
			share("bc", "B", "C", 8),
			share("ca", "C", "A", 3),
			share("ac", "A", "C", 4),
		]);
		expect(plan.transfers).toContainEqual({
			debtorId: "A",
			creditorId: "C",
			amountMinor: 4,
			paths: [{ amountMinor: 4, shareIds: ["ac"], requiredAgreementParticipantIds: [] }],
		});
		expect(plan.transfers).toContainEqual({
			debtorId: "A",
			creditorId: "C",
			amountMinor: 5,
			paths: [
				{
					amountMinor: 5,
					shareIds: ["ab", "bc"],
					requiredAgreementParticipantIds: ["A", "B", "C"],
				},
			],
		});
		expect(plan.transfers).toContainEqual(
			expect.objectContaining({ debtorId: "A", creditorId: "B", amountMinor: 2 }),
		);
		expect(plan.offsets).toEqual([
			{
				amountMinor: 3,
				shareIds: ["ab", "bc", "ca"],
				requiredAgreementParticipantIds: ["A", "B", "C"],
			},
		]);
	});

	it("keeps a balanced group visible even when no money needs to move", () => {
		const plan = calculateSettlementPlan([
			share("1", "A", "B", 11),
			share("2", "B", "C", 11),
			share("3", "C", "A", 11),
		]);
		expect(plan.transfers).toEqual([]);
		expect(plan.offsets).toEqual([
			{
				amountMinor: 11,
				shareIds: ["1", "2", "3"],
				requiredAgreementParticipantIds: ["A", "B", "C"],
			},
		]);
	});

	it("preserves an available direct payee before routing a chain and keeps tied groups apart", () => {
		const input = [
			share("1", "A", "X", 10),
			share("2", "X", "C", 10),
			share("3", "B", "C", 10),
			share("4", "C", "D", 10),
			share("5", "E", "F", 10),
		];
		const plan = calculateSettlementPlan(input);
		expect(calculateSettlementPlan(input.toReversed())).toEqual(plan);
		expect(plan.transfers.map((t) => [t.debtorId, t.creditorId])).toEqual(
			expect.arrayContaining([
				["B", "C"],
				["E", "F"],
				["A", "D"],
			]),
		);
		expect(plan.transfers.find((t) => t.debtorId === "A")?.paths).toEqual([
			{
				amountMinor: 10,
				shareIds: ["1", "2", "4"],
				requiredAgreementParticipantIds: ["A", "X", "C", "D"],
			},
		]);
	});

	it("bounds the gross sum before netting and accepts the last safe peso", () => {
		const largest = share("a", "A", "B", Number.MAX_SAFE_INTEGER);
		const peso = share("b", "B", "A", 1);
		expect(() => calculateSettlementPlan([largest, peso])).toThrow(RangeError);
		const plan = calculateSettlementPlan([largest, { ...peso, remainingMinor: 0 }]);
		expect(plan.transfers[0].amountMinor).toBe(Number.MAX_SAFE_INTEGER);
		expect(plan.offsets).toEqual([]);
	});

	it("reconciles every share and participant across seeded households and input orders", () => {
		let seed = 17;
		function draw(limit: number) {
			seed = (seed * 16807) % 2147483647;
			return seed % limit;
		}
		for (let trial = 0; trial < 40; trial++) {
			const people = 2 + draw(7);
			const input = Array.from({ length: draw(35) }, (_, i) => {
				const from = draw(people);
				const to = (from + 1 + draw(people - 1)) % people;
				return share(String(i), String(from), String(to), draw(10));
			});
			const plan = calculateSettlementPlan(input);
			expect(calculateSettlementPlan(input.toReversed())).toEqual(plan);
			const shares = new Map(input.map((s) => [s.shareId, s]));
			const remaining = new Map(input.map((s) => [s.shareId, s.remainingMinor]));
			const net = Array<number>(people).fill(0);
			const cash = Array<number>(people).fill(0);
			for (const s of input) {
				net[Number(s.debtorId)] -= s.remainingMinor;
				net[Number(s.creditorId)] += s.remainingMinor;
			}

			function checkPath(path: SettlementPath, start: string, end: string) {
				expect(path.amountMinor).toBeGreaterThan(0);
				let current = start;
				const participants = new Set([start]);
				for (const id of path.shareIds) {
					const s = shares.get(id)!;
					expect(s.debtorId).toBe(current);
					current = s.creditorId;
					participants.add(current);
					remaining.set(id, remaining.get(id)! - path.amountMinor);
				}
				expect(current).toBe(end);
				expect(new Set(path.requiredAgreementParticipantIds)).toEqual(
					path.shareIds.length === 1 ? new Set() : participants,
				);
			}

			for (const { paths, debtorId, creditorId, amountMinor } of plan.transfers) {
				expect(net[Number(debtorId)]).toBeLessThan(0);
				expect(net[Number(creditorId)]).toBeGreaterThan(0);
				expect(paths.reduce((sum, p) => sum + p.amountMinor, 0)).toBe(amountMinor);
				cash[Number(debtorId)] -= amountMinor;
				cash[Number(creditorId)] += amountMinor;
				for (const path of paths) checkPath(path, debtorId, creditorId);
			}
			for (const offset of plan.offsets) {
				const start = shares.get(offset.shareIds[0])!.debtorId;
				checkPath(offset, start, start);
			}
			expect([...remaining.values()]).toEqual(Array(input.length).fill(0));
			expect(cash).toEqual(net);
		}
	});

	it.each([
		{ remainingMinor: -1 },
		{ remainingMinor: 0.25 },
		{ remainingMinor: Number.MAX_SAFE_INTEGER + 1 },
		{ expenseVersion: 0 },
		{ expenseId: "expense-a", expenseVersion: 3 },
		{ shareId: "a" },
		{ creditorId: "B" },
		{ debtorId: "" },
		{ householdId: "other" },
	])("rejects an invalid snapshot with %o", (change) => {
		const input = [share("a", "A", "C", 1), { ...share("b", "B", "C", 2), ...change }];
		expect(() => calculateSettlementPlan(input)).toThrow();
	});
});
