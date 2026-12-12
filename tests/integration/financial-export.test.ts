import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpense, softDeleteExpense } from "@/lib/db/expenses";
import { readFinancialExport, type ExportScope } from "@/lib/db/financial-export";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { financialExportFiles } from "@/lib/services/financial-export";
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
		// Older reopened shares can retain a bulk amount after the payment ID was cleared.
		await db
			.prepare(
				"UPDATE expense_shares SET bulk_paid_minor = 2250 WHERE expense_id = ? AND participant_id = ?",
			)
			.bind(current.id, member.participantId)
			.run();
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
		expect(personal?.data.cuotas).toContainEqual(
			expect.objectContaining({
				gasto_id: current.id,
				participante_id: member.participantId,
				reembolsado_clp: 500,
				pago_grupal_clp: null,
			}),
		);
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

	it("keeps original values in JSON, escapes spreadsheet cells and streams a shared proof only once", async () => {
		const original = '=1+1;"Prueba"';
		const key = "proofs/private-key";
		await bindings.receipts.put(key, "png");
		const proof = {
			object_key: key,
			nombre: "../foto.png",
			formato: "image/png",
			tipo: "cuota",
			bytes: 3,
		};
		const files = financialExportFiles(
			{
				scope: "personal",
				data: {
					gastos: [
						{
							id: "g1",
							nombre: original,
							detalle: JSON.stringify({
								discountMinor: 50,
								items: [
									{
										id: "a",
										label: "Pan",
										netAmountMinor: 200,
										discountMinor: 50,
										finalAmountMinor: 150,
										shareAllocations: [{ participantId: "p1", shareAmountMinor: 150 }],
									},
								],
							}),
						},
					],
				},
				files: [
					{ ...proof, referencia_id: "s1" },
					{ ...proof, referencia_id: "s2" },
					{ ...proof, referencia_id: "s3", object_key: "missing" },
				],
			},
			bindings.receipts,
		);
		const contents = new Map<string, string>();
		for await (const { name, input } of files) {
			if (typeof input === "string") contents.set(name, input);
			else if (input instanceof ReadableStream)
				contents.set(name, await new Response(input).text());
			else contents.set(name, (await Array.fromAsync(input)).join(""));
		}
		const json = contents.get("datos.json")!;
		expect(json).not.toContain(key);
		expect(JSON.parse(json)).toMatchObject({
			gastos: [{ nombre: original, detalle: { discountMinor: 50 } }],
			adjuntos: [
				{ ruta: "adjuntos/1.png" },
				{ ruta: "adjuntos/1.png" },
				{ estado: "no disponible" },
			],
		});
		expect(contents.get("adjuntos/1.png")).toBe("png");
		expect(contents.has("ADJUNTOS_FALTANTES.txt")).toBe(true);
		expect(contents.get("gastos.csv")).toContain(`"'=1+1;""Prueba"""`);
		expect(contents.get("productos.csv")).toContain('"Pan";200;50;150');
		expect(contents.get("repartos.csv")).toContain('"g1";"a";"p1";150');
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
