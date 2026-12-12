import { describe, expect, it } from "vitest";
import { parseClpAmount } from "@/lib/util/clp-input";

describe("whole Chilean pesos", () => {
	it.each(["39990", "$39.990", "39 990", "$\u00a039\u202f990"])("reads %s", (text) => {
		expect(parseClpAmount(text)).toBe(39990);
	});

	it.each([
		"39.990,00",
		"39990.00",
		"3.99.0",
		"1 234.000",
		"-300",
		"12e3",
		"$",
		"9007199254740992",
	])("rejects %s without guessing an amount", (text) => {
		expect(parseClpAmount(text)).toBeNull();
	});
});
