import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { attachSharePaymentProof, updateShareStatus } from "@/lib/db/expense-shares";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { readFinancialExport, type ExportRow, type ExportScope } from "@/lib/db/financial-export";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { changeSplitPreset } from "@/lib/db/split-presets";
import {
	applyTransfer,
	previewTransferApplication,
	releaseAllocation,
	voidTransfer,
} from "@/lib/db/transfers";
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
				gasto_eliminado: null,
				participante_id: member.participantId,
				reembolsado_clp: 500,
				pago_grupal_clp: null,
			}),
		);
		expect(personal?.data.cuotas).toContainEqual(
			expect.objectContaining({ gasto_id: removed.id, gasto_eliminado: expect.any(String) }),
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

	it("refuses to label legacy amounts in another currency as Chilean pesos", async () => {
		const expense = (
			await createExpense(
				householdId,
				{
					amountMinor: 9000,
					currency: "CLP",
					kindId: "kind-other",
					expenseDate: "2026-12-01",
					name: "Compra anterior",
					paidByParticipantId: admin.participantId,
					participantIds: [admin.participantId, member.participantId],
				},
				admin.userId,
				db,
			)
		).unwrap();
		await db.prepare("UPDATE expenses SET currency = 'USD' WHERE id = ?").bind(expense.id).run();
		await expect(read(admin, "household")).rejects.toThrow("Only CLP");
	});

	it("counts redirected money once and keeps every application after a void", async () => {
		const purchase = {
			amountMinor: 6000,
			currency: "CLP" as const,
			kindId: "kind-other",
			expenseDate: "2026-11-29",
			name: "Feria",
			paidByParticipantId: admin.participantId,
			participantIds: [admin.participantId, member.participantId],
		};
		const first = (await createExpense(householdId, purchase, admin.userId, db)).unwrap();
		const second = (
			await createExpense(householdId, { ...purchase, amountMinor: 2000 }, admin.userId, db)
		).unwrap();
		const recorded = await recordReimbursement(
			{
				amountMinor: 3000,
				expenseIds: [first.id],
				paidToParticipantId: admin.participantId,
				paidOn: "2026-11-30",
				idempotencyKey: "private-retry",
			},
			member,
			"private-hash",
			null,
			db,
		);
		if (recorded.kind !== "recorded") throw new Error("Expected payment");
		const transferId = recorded.payment.id;
		const allocationId = Number((await read(member, "personal"))!.data.aplicaciones[0].id);
		expect((await releaseAllocation(member, { transferId, allocationId }, db)).unwrap().kind).toBe(
			"done",
		);
		const released = (await read(admin, "personal"))!.data;
		expect(released.transferencias).toMatchObject([
			{ id: transferId, aplicado_clp: 0, sin_aplicar_clp: 3000 },
		]);
		expect(released.resumen).toMatchObject([{ recibido_clp: 0, por_cobrar_clp: 4000 }]);

		const selection = { transferId, expenseIds: [second.id, first.id] };
		const preview = (await previewTransferApplication(member, selection, db)).unwrap();
		if (preview.kind !== "preview" || !preview.confirmationToken)
			throw new Error("Expected preview");
		const { confirmationToken } = preview;
		const applied = (await applyTransfer(member, { ...selection, confirmationToken }, db)).unwrap();
		if (applied.kind !== "done") throw new Error("Expected application");
		const data = (await read(member, "personal"))!.data;
		expect(data.transferencias).toMatchObject([
			{
				id: transferId,
				origen: "exact",
				evidencia: "recorded",
				registrada_por: member.participantId,
				fecha: recorded.payment.paidAt,
				fecha_pago: "2026-11-30",
				monto_clp: 3000,
				aplicado_clp: 3000,
				retenido_clp: 0,
				sin_aplicar_clp: 0,
			},
		]);
		expect(data.resumen).toMatchObject([{ enviado_clp: 3000, por_pagar_clp: 1000 }]);
		expect(data.aplicaciones).toMatchObject([
			{
				id: allocationId,
				gasto_id: first.id,
				motivo_reversion: "released",
				revertida_por: member.participantId,
			},
			{ gasto_id: second.id, monto_clp: 1000, aplicada_por: member.participantId },
			{ gasto_id: first.id, monto_clp: 2000, aplicada: applied.transfer.allocations[2].appliedAt },
		]);
		expect(new Set(data.aplicaciones.map((row) => row.id)).size).toBe(3);
		const activeAllocationIds = applied.transfer.allocations
			.filter((a) => !a.releasedAt)
			.map((a) => a.id);
		expect(
			(await voidTransfer(member, { transferId, activeAllocationIds }, db)).unwrap().kind,
		).toBe("done");
		const full = (await read(admin, "household"))!.data;
		expect(full.transferencias).toMatchObject([
			{
				anulada: expect.any(String),
				anulada_por: member.participantId,
				aplicado_clp: 0,
				sin_aplicar_clp: 0,
			},
		]);
		expect(full.aplicaciones.map((row) => row.motivo_reversion)).toEqual([
			"released",
			"voided",
			"voided",
		]);
		expect(full.resumen).toContainEqual(
			expect.objectContaining({
				participante_id: member.participantId,
				enviado_clp: 0,
				por_pagar_clp: 4000,
			}),
		);
		for (const secret of [confirmationToken, "private-retry", "private-hash"])
			expect(JSON.stringify([full, data])).not.toContain(secret);
	});

	it("keeps reversed payments interpretable and excludes files once the expense is deleted", async () => {
		const purchase = {
			amountMinor: 4500,
			currency: "CLP" as const,
			kindId: "kind-other",
			expenseDate: "2026-11-29",
			name: "Feria",
			paidByParticipantId: admin.participantId,
			participantIds: [admin.participantId, member.participantId],
		};
		const expense = (await createExpense(householdId, purchase, admin.userId, db)).unwrap();
		await recordReimbursement(
			{ paidToParticipantId: admin.participantId, amountMinor: 2250, idempotencyKey: "transfer" },
			member,
			"private-hash",
			{ contentType: "image/png", filename: "pago.png", objectKey: "private-proof", sizeBytes: 3 },
			db,
		);
		expect((await read(member, "personal"))?.files).toHaveLength(1);
		expect((await read(admin, "household"))?.files).toMatchObject([{ nombre: "pago.png" }]);
		const otherAdmin = { householdId, userId: "trinidad", participantId: "participant_trinidad" };
		await insertTestUser(db, {
			id: otherAdmin.userId,
			participantId: otherAdmin.participantId,
			role: "admin",
		});
		const household = await read(otherAdmin, "household");
		expect(household?.data.transferencias).toMatchObject([{ monto_clp: 2250 }]);
		expect(household?.files).toEqual([]);
		const updated = await updateExpense(
			householdId,
			expense.id,
			{ ...purchase, participantIds: [admin.participantId], resetPaidReimbursements: true },
			{ userId: admin.userId, householdRole: "admin", source: "session" },
			db,
		);
		expect(updated.unwrap().kind).toBe("updated");
		const history = (await read(member, "personal"))!.data;
		expect(history.aplicaciones).toMatchObject([
			{ gasto_id: expense.id, revertida: expect.any(String) },
		]);
		expect(history.gastos).toMatchObject([{ id: expense.id, nombre: "Feria" }]);
		expect(
			history.historial.some(
				(row) =>
					row.accion === "participant_removed" &&
					JSON.parse(String(row.antes)).shareId === history.aplicaciones[0].cuota_id,
			),
		).toBe(true);
		expect(history.resumen).toMatchObject([{ consumo_clp: 0, enviado_clp: 0, por_pagar_clp: 0 }]);
		(await softDeleteExpense(householdId, expense.id, admin.userId, db)).unwrap();
		expect((await read(member, "personal"))?.files).toEqual([]);
		expect((await read(admin, "household"))?.files).toEqual([]);
	});

	it("shares the allocation but only exports payments to their parties and the household", async () => {
		const other = "participant_trinidad";
		await insertTestUser(db, { id: "trinidad", participantId: other });
		const third = { householdId, participantId: other, userId: "trinidad" };
		const purchase = {
			amountMinor: 9000,
			currency: "CLP" as const,
			kindId: "kind-other",
			expenseDate: "2026-12-01",
			name: "Almacén",
			paidByParticipantId: admin.participantId,
			participantIds: [admin.participantId, member.participantId, other],
		};
		const expense = (await createExpense(householdId, purchase, admin.userId, db)).unwrap();
		const privateId = "v1.2.9900.opaque";
		await db
			.prepare(
				`UPDATE expense_shares SET status = 'paid', paid_at=created_at,
			marked_by_user_id='trinidad', bulk_payment_id = ?
			WHERE expense_id = ? AND participant_id = ?`,
			)
			.bind(privateId, expense.id, other)
			.run();
		const otherShare = expense.shares.find((share) => share.participant.id === other)!;
		(
			await attachSharePaymentProof(
				householdId,
				otherShare.id,
				{
					objectKey: "private-proof",
					contentType: "image/png",
					filename: "trini-banco.png",
					sizeBytes: 3,
				},
				{ id: "trinidad", participantId: other },
				db,
			)
		).unwrap();
		const payment = await recordReimbursement(
			{ paidToParticipantId: admin.participantId, amountMinor: 500, idempotencyKey: "transfer" },
			member,
			"private-hash",
			null,
			db,
		);
		const share = expense.shares.find((part) => part.participant.id === member.participantId)!;
		for (const status of ["paid", "pending"] as const) {
			(
				await updateShareStatus(
					householdId,
					share.id,
					status,
					{ id: member.userId, participantId: member.participantId },
					db,
				)
			).unwrap();
		}
		function paymentChanges(history: ExportRow[]) {
			return history
				.filter((event) => event.accion === "share_updated")
				.map((event) => JSON.parse(String(event.despues)))
				.filter((detail) => detail.shareId === share.id)
				.map((detail) => detail.reimbursedMinor);
		}
		const household = (await read(admin, "household"))!.data;
		const personal = (await read(member, "personal"))!.data;
		const otherData = (await read(third, "personal"))!.data;
		const creditor = (await read(admin, "personal"))!.data;
		for (const data of [household, personal, creditor]) {
			expect(paymentChanges(data.historial)).toEqual([500, 3000, 500]);
		}
		expect(paymentChanges(otherData.historial)).toEqual([]);
		expect(otherData.cuotas.find((row) => row.id === share.id)).toMatchObject({
			monto_clp: 3000,
			estado: null,
			pagado: null,
			reembolsado_clp: null,
			pendiente_clp: null,
		});
		expect(JSON.stringify(household.historial)).toContain("trini-banco.png");
		expect(JSON.stringify(otherData.historial)).toContain("trini-banco.png");
		expect(JSON.stringify(personal)).not.toContain("trini-banco.png");
		if (payment.kind !== "recorded") throw new Error("Expected payment");
		const transferId = payment.payment.id;
		const bulk = household.transferencias.find((row) => row.deudor_id === other)!;
		expect(bulk).toMatchObject({ origen: "bulk", fecha_pago: null, registrada_por: other });
		expect(JSON.stringify(personal)).not.toContain(bulk.id);
		expect(JSON.stringify(otherData.historial)).toContain(bulk.id);
		expect(personal.historial.filter((row) => row.accion === "share_updated")).toMatchObject([
			{ autor_id: member.participantId },
		]);
		expect(JSON.stringify(personal.historial)).toContain(transferId);
		expect(JSON.stringify(otherData)).not.toContain(transferId);
		expect(JSON.stringify([personal, household])).not.toContain(privateId);
		expect(household.cuotas.find((row) => row.participante_id === other)).toMatchObject({
			marcada_por: other,
			pago_grupal_id: expect.any(Number),
			pago_grupal_clp: 3000,
		});
		expect(personal.cuotas.find((row) => row.participante_id === other)).toMatchObject({
			pagado: null,
			reembolsado_clp: null,
			marcada_por: null,
			pago_grupal_id: null,
			pago_grupal_clp: null,
		});

		// Trinidad's former share and released transfer still explain this corrected purchase.
		const updated = await updateExpense(
			householdId,
			expense.id,
			{
				...purchase,
				participantIds: [admin.participantId, member.participantId],
				resetPaidReimbursements: true,
			},
			{ userId: admin.userId, householdRole: "admin", source: "session" },
			db,
		);
		expect(updated.unwrap().kind).toBe("updated");
		const after = (await read(third, "personal"))!;
		expect(after.data.gastos).toMatchObject([{ id: expense.id }]);
		const replaced = after.data.historial.find(
			(row) =>
				row.accion === "participant_removed" && JSON.parse(String(row.antes)).shareId === share.id,
		);
		expect(JSON.parse(String(replaced?.antes))).toEqual({
			shareId: share.id,
			participantId: member.participantId,
			shareAmountMinor: 3000,
			paidToParticipantId: admin.participantId,
		});
		expect(JSON.stringify(after.data.historial)).toContain("trini-banco.png");
		expect(after.files).toEqual([]);
		expect(JSON.stringify((await read(member, "personal"))!.data)).not.toContain("trini-banco.png");
	});

	it("keeps original values in JSON, escapes spreadsheet cells and streams a shared proof only once", async () => {
		const original = '=1+1;"Prueba"';
		const key = "proofs/private-key";
		await bindings.receipts.put(key, "png");
		const bucket = {
			async get(id: string) {
				if (id === "unavailable") throw new Error("Temporary storage error");
				return bindings.receipts.get(id);
			},
		};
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
								// Older receipts only recorded the global discount on each product.
								items: [
									{
										id: "a",
										label: "Pan",
										originalAmountMinor: 250,
										lineDiscountMinor: 50,
										netAmountMinor: 200,
										discountMinor: 50,
										finalAmountMinor: 150,
										shareAllocations: [{ participantId: "p1", shareAmountMinor: 150 }],
									},
									{
										id: "b",
										label: "Despacho",
										type: "charge",
										netAmountMinor: 80,
										discountMinor: 0,
										finalAmountMinor: 80,
										shareAllocations: [{ participantId: "p1", shareAmountMinor: 80 }],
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
					{ ...proof, referencia_id: "s4", object_key: "unavailable" },
				],
			},
			bucket,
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
				{ estado: "no disponible" },
			],
		});
		expect(contents.get("adjuntos/1.png")).toBe("png");
		expect(contents.has("ADJUNTOS_FALTANTES.txt")).toBe(true);
		expect(contents.get("gastos.csv")).toContain(`"'=1+1;""Prueba""";50`);
		expect(contents.get("productos.csv")).toContain('"Pan";200;50;150;"producto";250;50');
		expect(contents.get("productos.csv")).toContain('"Despacho";80;0;80;"cargo";;');
		expect(contents.get("repartos.csv")).toContain('"g1";"a";"p1";150');
	});

	it("checks the active role inside the snapshot and keeps other homes and unrelated purchases out", async () => {
		const division = (
			await changeSplitPreset(
				admin,
				{
					action: "create",
					input: {
						name: "La feria",
						method: "fixed",
						members: [
							{ participantId: member.participantId, value: 5000 },
							{ participantId: admin.participantId, value: null },
						],
						defaults: { merchantName: "Verdulería" },
					},
				},
				db,
			)
		).unwrap()!;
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
		const personal = await read(member, "personal");
		expect(personal?.data.gastos).toEqual([]);
		expect(personal?.data.divisiones).toEqual([]);
		expect(personal?.data.participantes).toStrictEqual([
			{ id: member.participantId, nombre: expect.any(String) },
		]);
		expect(await read(member, "household")).toBeNull();
		const full = await read(admin, "household");
		expect(full?.data.gastos).toMatchObject([{ nombre: "Solo Álvaro" }]);
		expect(full?.data.divisiones).toMatchObject([
			{
				id: division.id,
				metodo: "fixed",
				participante_id: member.participantId,
				valor: 5000,
				comercio: "Verdulería",
			},
			{ id: division.id, participante_id: admin.participantId, valor: null },
		]);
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
