import { describe, expect, it } from "vitest";
import { getSessionPolicy, sessionExpiry } from "@/lib/auth/session-policy";
import { describeDevice } from "@/lib/util/device-label";

const HOUR = 60 * 60 * 1000;
const START = new Date("2026-07-09T12:00:00.000Z");

describe("session policy", () => {
	it.each([
		[{}, { idleHours: 8, rememberedDays: 30 }],
		[
			{ SESSION_IDLE_HOURS: "2", SESSION_REMEMBERED_DAYS: "7" },
			{ idleHours: 2, rememberedDays: 7 },
		],
		[
			{ SESSION_IDLE_HOURS: "0", SESSION_REMEMBERED_DAYS: "9999" },
			{ idleHours: 1, rememberedDays: 90 },
		],
		[
			{ SESSION_IDLE_HOURS: "-3", SESSION_REMEMBERED_DAYS: "siempre" },
			{ idleHours: 8, rememberedDays: 30 },
		],
	])("bounds the configured durations in %j", (environment, expected) => {
		expect(getSessionPolicy(environment)).toEqual(expected);
	});

	it("extends ordinary sessions with use up to a day, and remembered ones never", () => {
		const policy = { idleHours: 8, rememberedDays: 30 };
		const expiry = (remembered: boolean, seenAfterHours: number) =>
			(sessionExpiry(
				{
					createdAt: START,
					lastSeenAt: new Date(START.getTime() + seenAfterHours * HOUR),
					remembered,
				},
				policy,
			).getTime() -
				START.getTime()) /
			HOUR;
		expect(expiry(false, 0)).toBe(8);
		expect(expiry(false, 5)).toBe(13);
		expect(expiry(false, 20)).toBe(24);
		expect(expiry(true, 500)).toBe(30 * 24);
	});
});

describe("device label", () => {
	it.each([
		[
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
			"Edge en Windows",
		],
		[
			"Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
			"Safari en iPhone",
		],
		[
			"Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36",
			"Chrome en Android",
		],
		["curl/8.0 <script>", "Dispositivo no identificado"],
		[null, "Dispositivo no identificado"],
	])("describes %s", (userAgent, label) => {
		expect(describeDevice(userAgent)).toBe(label);
	});
});
