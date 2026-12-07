import { Ok } from "ts-results";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	auth: vi.fn(),
	findAccessTokenPrincipal: vi.fn(),
	listActiveMemberships: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db/oauth", () => ({
	findAccessTokenPrincipal: mocks.findAccessTokenPrincipal,
}));
vi.mock("@/lib/db/households", () => ({
	listActiveMemberships: mocks.listActiveMemberships,
}));
vi.mock("@/lib/oauth/metadata", () => ({
	getOAuthOrigin: () => "https://expenses.example",
}));

import { authenticateRequestActor } from "@/lib/auth/actor";

function request(headers: Record<string, string> = {}) {
	return new Request("https://expenses.example/api/dashboard", { headers });
}

const principal = {
	clientId: "client",
	displayName: "Alvaro",
	grantId: "grant",
	householdId: "household-a",
	householdRole: "admin",
	participantId: "participant",
	resource: "https://expenses.example",
	scopes: ["expenses:read"],
	userId: "user",
	username: "alvaro",
};

const membership = (householdId: string, role: "admin" | "member") => ({
	householdId,
	householdName: householdId,
	participantId: `participant-${householdId}`,
	role,
});

describe("authenticated actor precedence, scopes, and households", () => {
	beforeEach(() => {
		mocks.auth.mockReset();
		mocks.findAccessTokenPrincipal.mockReset();
		mocks.listActiveMemberships.mockReset();
		mocks.auth.mockResolvedValue({
			user: { displayName: "Alvaro", id: "user", username: "alvaro" },
		});
	});

	it("does not fall back to a valid session when any Authorization header is invalid", async () => {
		const result = await authenticateRequestActor(request({ authorization: "Basic abc" }), {
			requiredScope: "expenses:read",
		});
		expect(result).toEqual({ kind: "unauthenticated" });
		expect(mocks.auth).not.toHaveBeenCalled();
	});

	it("binds a bearer token to its grant's household, ignoring the browser selection", async () => {
		mocks.findAccessTokenPrincipal.mockResolvedValue(Ok(principal));
		const result = await authenticateRequestActor(
			request({ authorization: `Bearer ${"a".repeat(43)}`, cookie: "depto-household=household-b" }),
			{ requiredScope: "expenses:read" },
		);
		expect(result.kind).toBe("authenticated");
		if (result.kind !== "authenticated") return;
		expect(result.actor).toMatchObject({ householdId: "household-a", source: "oauth" });
		expect(mocks.listActiveMemberships).not.toHaveBeenCalled();
	});

	it("reports the precise missing scope", async () => {
		mocks.findAccessTokenPrincipal.mockResolvedValue(Ok(principal));
		expect(
			await authenticateRequestActor(request({ authorization: `Bearer ${"a".repeat(43)}` }), {
				requiredScope: "expenses:write",
			}),
		).toEqual({ kind: "forbidden", requiredScope: "expenses:write" });
	});

	it("uses the only household of a session without asking", async () => {
		mocks.listActiveMemberships.mockResolvedValue(Ok([membership("household-a", "member")]));
		const result = await authenticateRequestActor(request());
		expect(result.kind).toBe("authenticated");
		if (result.kind === "authenticated") {
			expect(result.actor).toMatchObject({
				householdId: "household-a",
				householdRole: "member",
				source: "session",
			});
		}
	});

	it("requires a choice only when a session has several households", async () => {
		mocks.listActiveMemberships.mockResolvedValue(
			Ok([membership("household-a", "admin"), membership("household-b", "member")]),
		);
		expect((await authenticateRequestActor(request())).kind).toBe("household_required");
		const selected = await authenticateRequestActor(
			request({ cookie: "depto-household=household-b" }),
		);
		expect(selected.kind === "authenticated" && selected.actor.householdRole).toBe("member");
		const stale = await authenticateRequestActor(
			request({ cookie: "depto-household=household-removed" }),
		);
		expect(stale.kind).toBe("household_required");
	});

	it("gives a session without memberships no household access", async () => {
		mocks.listActiveMemberships.mockResolvedValue(Ok([]));
		expect(await authenticateRequestActor(request())).toEqual({ kind: "no_household" });
	});
});
