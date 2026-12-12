import { describe, expect, it } from "vitest";
import { parseClpAmount } from "@/lib/util/clp-amount";

describe("parseClpAmount", () => {
	it.each([
		["25000", 25_000],
		["25.000", 25_000],
		[" $1.250.000 ", 1_250_000],
	])("reads %j", (typed, amount) => {
		expect(parseClpAmount(typed)).toBe(amount);
	});

	// Dropping the separator instead would record many times the real amount.
	it.each(["1.500,50", "1500.50", "25,000", "1.50", "-500", "0", "", "99999999999999999"])(
		"rejects %j instead of guessing",
		(typed) => {
			expect(parseClpAmount(typed)).toBeNull();
		},
	);
});
