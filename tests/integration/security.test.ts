import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const scopedFinanceRoutes = [
	"src/app/api/dashboard/route.ts",
	"src/app/api/participants/route.ts",
	"src/app/api/expenses/route.ts",
	"src/app/api/expenses/[id]/route.ts",
	"src/app/api/expenses/[id]/receipt/route.ts",
	"src/app/api/expense-shares/[id]/status/route.ts",
	"src/app/api/expense-shares/[id]/amount/route.ts",
	"src/app/api/expense-shares/[id]/proof/route.ts",
	"src/app/api/reimbursements/pay-all/[paidToParticipantId]/route.ts",
];

const sessionOnlyRoutes = [
	"src/app/api/admin/expense-kinds/route.ts",
	"src/app/api/admin/expense-kinds/[id]/route.ts",
	"src/app/api/household-information/route.ts",
	"src/app/api/household-information/[id]/route.ts",
	"src/app/api/oauth/grants/route.ts",
	"src/app/api/oauth/grants/[id]/route.ts",
	"src/app/api/profile/telegram/route.ts",
];

describe("security gates", () => {
	it("uses the shared session-or-bearer actor on scoped finance routes", async () => {
		for (const route of scopedFinanceRoutes) {
			const source = await readFile(path.join(process.cwd(), route), "utf8");
			expect(source, route).toMatch(/await authenticateRequestActor\(request/);
			expect(source, route).toMatch(/actorAuthenticationErrorResponse\(/);
		}
	});

	it("keeps privileged and grant-management routes session-only", async () => {
		for (const route of sessionOnlyRoutes) {
			const source = await readFile(path.join(process.cwd(), route), "utf8");
			if (route.includes("/oauth/grants") || route.includes("/profile/telegram")) {
				expect(source, route).toMatch(/await authenticateRequestAccount\(request\)/);
				expect(source, route).toMatch(/unauthorizedResponse\(\)/);
			} else {
				expect(source, route).toMatch(/await authorizeHouseholdAdmin\(request\)/);
				expect(source, route).not.toMatch(/authenticateRequestActor/);
			}
		}
		// Both session-only helpers refuse any request that carries an Authorization header.
		const authorization = await readFile(
			path.join(process.cwd(), "src/lib/api/authorization.ts"),
			"utf8",
		);
		expect(authorization).toMatch(/authenticateRequestActor\(request, \{ allowBearer: false \}\)/);
		const actor = await readFile(path.join(process.cwd(), "src/lib/auth/actor.ts"), "utf8");
		expect(actor).toMatch(
			/authenticateRequestAccount[\s\S]*?if \(request\.headers\.get\("authorization"\) !== null \|\| isCrossOriginWrite\(request\)\) \{\s*return \{ kind: "unauthenticated" \};/,
		);
		const telegramRoute = await readFile(
			path.join(process.cwd(), "src/app/api/profile/telegram/route.ts"),
			"utf8",
		);
		expect(telegramRoute).not.toMatch(/export async function GET/);
	});
});
