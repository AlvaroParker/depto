import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpense, softDeleteExpense } from "@/lib/db/expenses";
import { readFinancialExport, type ExportScope } from "@/lib/db/financial-export";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";

const member = { householdId, userId: "camila", participantId: "participant_camila" };
const admin = { householdId, userId: "alvaro", participantId: "participant_alvaro" };

describe("financial export snapshot", () => {
	let bindings: TestBindings;
	let db: D1Database;
	beforeEach(async () => {
		bindings = await createTestBindings();
		db = bindings.database;
		await insertTestUser(db, {
			id: admin.userId,
			displayName: "Álvaro",
			participantId: admin.participantId,
			role: "admin",
		});
		await insertTestUser(db, {
			id: member.userId,
			displayName: "Camila",
			participantId: member.participantId,
		});
	});
	afterEach(async () => bindings.dispose());

	async function read(actor: typeof member, scope: ExportScope) {
		const result = await readFinancialExport(actor, scope, db);
		if (result.err) throw result.val.cause;
		return result.val;
	}

	it("reconciles partial payments with the dashboard and separates current totals from history", async () => {
		const purchase = {
			amountMinor: 4500,
			currency: "CLP" as const,
			kindId: "kind-groceries",
			expenseDate: "2026-11-29",
			name: "Feria",
			paidByParticipantId: admin.participantId,
			participantIds: [admin.participantId, member.participantId],
			itemization: { items: [{ label: "Paltas", netAmountMinor: 5000 }], discountMinor: 500 },
		};
		const current = (await createExpense(householdId, purchase, admin.userId, db)).unwrap();
		const removed = (await createExpense(householdId, purchase, admin.userId, db)).unwrap();
		(await softDeleteExpense(householdId, removed.id, admin.userId, db)).unwrap();
		await recordReimbursement(
			{ paidToParticipantId: admin.participantId, amountMinor: 500, idempotencyKey: "partial" },
			member,
			"private-hash",
			null,
			db,
		);
		const dashboard = (
			await getDashboardSummary({
				currentParticipantId: member.participantId,
				database: db,
				householdId,
			})
		).unwrap();
		const personal = await read(member, "personal");
		expect(personal?.data.resumen).toMatchObject([
			{
				participante_id: member.participantId,
				consumo_clp: dashboard.expectedSpendMinor,
				enviado_clp: 500,
				por_pagar_clp: dashboard.amountOwedMinor,
				por_cobrar_clp: 0,
			},
		]);
		expect(personal?.data.aplicaciones).toMatchObject([{ gasto_id: current.id, monto_clp: 500 }]);
		expect(personal?.data.historial).toContainEqual(
			expect.objectContaining({
				gasto_id: removed.id,
				accion: "deleted",
			}),
		);
		const full = await read(admin, "household");
		expect(full?.data.resumen).toContainEqual(
			expect.objectContaining({
				participante_id: admin.participantId,
				pagado_clp: 4500,
				recibido_clp: 500,
				por_cobrar_clp: 1750,
			}),
		);
		expect(JSON.stringify(full?.data)).not.toContain("private-hash");
	});

	it("checks the active role inside the snapshot and keeps other homes and unrelated purchases out", async () => {
		await insertTestHousehold(db, "other", "Otra casa", "other-");
		await prepareTestMembership(db, {
			userId: admin.userId,
			participantId: "other-admin",
			householdId: "other",
			role: "member",
		}).run();
		(
			await createExpense(
				householdId,
				{
					amountMinor: 990,
					currency: "CLP",
					kindId: "kind-other",
					name: "Solo Álvaro",
					expenseDate: "2026-12-01",
					paidByParticipantId: admin.participantId,
					participantIds: [admin.participantId],
				},
				admin.userId,
				db,
			)
		).unwrap();
		expect((await read(member, "personal"))?.data.gastos).toEqual([]);
		expect(await read(member, "household")).toBeNull();
		const full = await read(admin, "household");
		expect(full?.data.gastos).toMatchObject([{ nombre: "Solo Álvaro" }]);
		expect(full?.data.participantes).toHaveLength(3);
		expect(
			await read({ ...admin, householdId: "other", participantId: "other-admin" }, "household"),
		).toBeNull();
		expect(await read({ ...admin, participantId: member.participantId }, "personal")).toBeNull();
		await db
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(member.participantId)
			.run();
		expect(await read(member, "personal")).toBeNull();
	});
});
