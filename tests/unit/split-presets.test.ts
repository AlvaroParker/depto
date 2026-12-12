import { describe, expect, it } from "vitest";
import {
	allocateSplitPreset,
	type PresetCatalog,
	type SplitPresetInput,
	suggestSplitPreset,
} from "@/lib/split-presets";

const people = ["a", "b", "c"].map((id, sortOrder) => ({
	id,
	name: id,
	slug: id,
	sortOrder,
	active: true,
}));
function preset(method: SplitPresetInput["method"], values: (number | null)[]): SplitPresetInput {
	return {
		name: "Casa",
		method,
		defaults: {},
		members: values.map((value, i) => ({ participantId: people[i].id, value })).reverse(),
	};
}

describe("CLP split snapshots", () => {
	it.each<[SplitPresetInput["method"], (number | null)[], number, number[]]>([
		["equal", [null, null, null], 2, [1, 1, 0]],
		["percentage", [3333, 3333, 3334], 100, [33, 33, 34]],
		[
			"percentage",
			[5000, 5000, 0],
			Number.MAX_SAFE_INTEGER,
			[4503599627370496, 4503599627370495, 0],
		],
		[
			"weight",
			[Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, 1],
			Number.MAX_SAFE_INTEGER,
			[4503599627370496, 4503599627370495, 0],
		],
		["fixed", [null, 501, null], 1000, [250, 501, 249]],
		["fixed", [null, 501, null], 501, [0, 501, 0]],
	])("reconciles %s %j on %i in household order", (method, values, amount, expected) => {
		const result = allocateSplitPreset(preset(method, values), amount, people);
		expect(result.participantIds).toEqual(["a", "b", "c"]);
		expect(result.shareAllocations.map((s) => s.shareAmountMinor)).toEqual(expected);
	});

	it.each<[SplitPresetInput["method"], (number | null)[]]>([
		["percentage", [3300, 3300, 3300]],
		["percentage", [5000.5, 4999.5]],
		["weight", [1, 0]],
		["fixed", [80, 20]],
		["fixed", [-1, null]],
	])("rejects impossible %s %j", (method, values) => {
		expect(() => allocateSplitPreset(preset(method, values), 100, people)).toThrow();
	});

	it("says both amounts when the fixed ones do not fit in the expense", () => {
		expect(() => allocateSplitPreset(preset("fixed", [15_000, null]), 12_000, people)).toThrow(
			/\$15\.000.*\$12\.000/,
		);
	});

	it("does not silently redistribute an unavailable person's share", () => {
		const input = preset("equal", [null, null]);
		expect(() => allocateSplitPreset(input, 100, [people[0]])).toThrow(/no encontrada/);
		expect(() =>
			allocateSplitPreset(input, 100, [people[0], { ...people[1], active: false }]),
		).toThrow(/: b/);
		expect(() =>
			allocateSplitPreset({ ...input, members: [input.members[0], input.members[0]] }, 100, people),
		).toThrow(/repitas/);
	});
});

it("suggests recurring, merchant, category then household without applying any of them", () => {
	const catalog: PresetCatalog = {
		people,
		presets: [
			{ household: true },
			{ kindId: "k" },
			{ merchantName: "CAFÉ" },
			{ ruleKey: "water" },
		].map((defaults, i) => ({ ...preset("equal", [null]), id: String(i), version: 1, defaults })),
		rules: [
			{
				ruleKey: "water",
				label: "Agua",
				startMonth: "2026-12",
				endMonth: "2027-02",
				intervalMonths: 2,
				expenseName: "Agua",
				payerId: null,
				kindId: "k",
				merchantName: null,
			},
		],
	};
	const context = {
		expenseDate: "2027-02-04",
		kindId: "k",
		merchantName: " café ",
		name: "AGUA",
		paidByParticipantId: "a",
	};
	const match = (changes: Partial<typeof context>) =>
		suggestSplitPreset(catalog, { ...context, ...changes })?.preset.id;
	expect(match({})).toBe("3");
	expect(match({ expenseDate: "2027-01-01" })).toBe("2");
	expect(match({ name: "Otra", merchantName: "cafe" })).toBe("1");
	expect(match({ merchantName: "", kindId: "other" })).toBe("0");
});
