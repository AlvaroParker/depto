import { describe, expect, it } from "vitest";
import { safeLocalPath } from "@/lib/util/request";

describe("safeLocalPath", () => {
	it("keeps same-site paths", () => {
		expect(safeLocalPath("/expenses/abc?tab=1#top")).toBe("/expenses/abc?tab=1#top");
	});

	it.each([
		"//evil.example",
		"/\\evil.example",
		"/\t/evil.example",
		"/.//evil.example",
		"https://evil.example",
		"x",
	])("sends %j home instead of off-site", (value) => {
		expect(safeLocalPath(value)).toBe("/");
	});
});
