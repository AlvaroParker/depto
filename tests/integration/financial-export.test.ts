import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paymentReview } from "@/lib/const/payment-proofs";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { issueFinalStatement, reviewFinalStatement } from "@/lib/db/departure-accounts";
import { answerCharge, proposeCharge } from "@/lib/db/departure-charges";
import { findFormerActor, setDepartureDay } from "@/lib/db/departures";
import {
	attachSharePaymentProof,
	findShareByExpenseAndParticipant,
	updateShareStatus,
} from "@/lib/db/expense-shares";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { readFinancialExport, type ExportRow, type ExportScope } from "@/lib/db/financial-export";
import { endHouseholdMembership } from "@/lib/db/households";
import { getMonthlyStatement } from "@/lib/db/monthly-statement";
import { configureExpectation } from "@/lib/db/expected-expenses";
import { changeHouseholdBill, listHouseholdBills } from "@/lib/db/household-bills";
import { createHouseholdInformation } from "@/lib/db/household-information";
import { changeMonthlyBudget } from "@/lib/db/monthly-budgets";
import { recordReimbursement } from "@/lib/db/reimbursements";
import { changeSplitPreset } from "@/lib/db/split-presets";
import { attachTransferProof } from "@/lib/db/transfer-history";
import {
	applyTransfer,
	previewTransferApplication,
	releaseAllocation,
	voidTransfer,
} from "@/lib/db/transfers";
import { replaceBillInvoice } from "@/lib/services/bill-invoices";
import { financialExportFiles } from "@/lib/services/financial-export";
import { TEST_HOUSEHOLD_ID as householdId } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import { insertTestHousehold, insertTestUser, prepareTestMembership } from "../fixtures/households";
import { createTestBindings, type TestBindings } from "../fixtures/miniflare";
import { applyTestOffset, reverseTestOffset } from "../fixtures/offset";
import { applyTestRedirect, reverseTestRedirect } from "../fixtures/redirects";

const member = { householdId, userId: "camila", participantId: "participant_camila" };
const admin = { householdId, userId: "alvaro", participantId: "participant_alvaro" };

async function archiveContents(files: ReturnType<typeof financialExportFiles>) {
	const contents = new Map<string, string>();
	for await (const { name, input } of files) {
		if (typeof input === "string") contents.set(name, input);
		else if (input instanceof ReadableStream) contents.set(name, await new Response(input).text());
		else contents.set(name, (await Array.fromAsync(input)).join(""));
	}
	return contents;
}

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

	async function chain() {
		const trini = { householdId, participantId: "participant_trinidad", userId: "trinidad" };
		const jose = { householdId, participantId: "participant_jose", userId: "jose" };
		for (const actor of [trini, jose]) {
			await insertTestUser(db, { id: actor.userId, participantId: actor.participantId });
		}
		async function debt(
			name: string,
			debtor: typeof member,
			creditor: typeof member,
			shareMinor: number,
			others: string[] = [],
		) {
			const participantIds = [debtor.participantId, creditor.participantId, ...others];
			const expense = (
				await createExpense(
					householdId,
					{
						name,
						expenseDate: "2026-12-01",
						amountMinor: shareMinor * participantIds.length,
						currency: "CLP",
						kindId: "kind-other",
						paidByParticipantId: creditor.participantId,
						participantIds,
					},
					creditor.userId,
					db,
				)
			).unwrap();
			return expense.shares.find((s) => s.participant.id === debtor.participantId)!.id;
		}
		const first = await debt("Feria", member, trini, 3000, [admin.participantId]);
		const second = await debt("Agua", trini, jose, 1000);
		return { first, second, trini, jose, debt };
	}

	it("separates offsets from cash and limits personal adjustment history to the affected shares", async () => {
		const { first, second, trini, jose, debt } = await chain();
		const third = await debt("Gas", jose, member, 2500);
		const applied = new Date().toISOString();
		const offset = await applyTestOffset(db, [first, second, third], 1000, applied);
		const payment = await recordReimbursement(
			{ paidToParticipantId: trini.participantId, amountMinor: 500, idempotencyKey: "partial" },
			member,
			"hash",
			null,
			db,
		);
		expect(payment.kind).toBe("recorded");

		const personal = (await read(member, "personal"))!;
		expect(personal.data.resumen).toMatchObject([
			{
				enviado_clp: 500,
				recibido_clp: 0,
				compensado_por_pagar_clp: 1000,
				compensado_por_cobrar_clp: 1000,
				por_pagar_clp: 1500,
				por_cobrar_clp: 1500,
			},
		]);
		expect(personal.data.cuotas.find((row) => row.id === first)).toMatchObject({
			monto_clp: 3000,
			reembolsado_clp: 500,
			compensado_clp: 1000,
			pendiente_clp: 1500,
		});
		expect(personal.data.lineas_ajuste).toMatchObject([
			{ cuota_id: first, monto_clp: 1000, pendiente_previo_clp: 3000 },
			{ cuota_id: third, monto_clp: 1000, pendiente_previo_clp: 2500 },
		]);
		expect(personal.data.acuerdos_ajuste).toMatchObject([
			{ ajuste_id: offset, participante_id: member.participantId, aceptado: expect.any(String) },
		]);
		const files = await archiveContents(financialExportFiles(personal));
		expect(files.get("ajustes.csv")).toContain('"offset"');
		expect(files.get("lineas_ajuste.csv")).toContain(first);
		expect(files.get("lineas_ajuste.csv")).not.toContain(second);
		expect(files.get("acuerdos_ajuste.csv")).toContain(member.participantId);
		expect(JSON.parse(files.get("datos.json")!).lineas_ajuste).toEqual(personal.data.lineas_ajuste);

		const household = (await read(admin, "household"))!.data;
		expect(household.transferencias).toMatchObject([{ monto_clp: 500, aplicado_clp: 500 }]);
		expect(household.cuotas.find((row) => row.id === second)).toMatchObject({
			reembolsado_clp: 0,
			compensado_clp: 1000,
			pendiente_clp: 0,
		});
		expect(
			household.resumen.find((row) => row.participante_id === trini.participantId),
		).toMatchObject({
			recibido_clp: 500,
			enviado_clp: 0,
		});
		expect(household.lineas_ajuste.map((row) => row.cuota_id)).toEqual([first, second, third]);
		expect(household.acuerdos_ajuste).toHaveLength(3);

		const reversed = new Date().toISOString();
		const reversal = await reverseTestOffset(db, offset, reversed);
		const after = (await read(member, "personal"))!.data;
		expect(after.ajustes).toMatchObject([
			{ id: offset, tipo: "offset", aplicado: applied, revertido: reversed },
			{ id: reversal, tipo: "reversal", revierte_id: offset, aplicado: reversed },
		]);
		expect(after.lineas_ajuste).toEqual(personal.data.lineas_ajuste);
		expect(after.acuerdos_ajuste.map((row) => row.ajuste_id).sort()).toEqual(
			[offset, reversal].sort(),
		);
		expect(after.resumen).toMatchObject([
			{
				enviado_clp: 500,
				recibido_clp: 0,
				compensado_por_pagar_clp: 0,
				compensado_por_cobrar_clp: 0,
				por_pagar_clp: 2500,
				por_cobrar_clp: 2500,
			},
		]);
		expect(after.historial.filter((row) => row.accion === "settlement_reversed")).toHaveLength(2);

		// Sharing the first purchase does not make the admin a party to the adjustment.
		const bystander = (await read(admin, "personal"))!.data;
		expect(bystander.cuotas.find((row) => row.id === first)).toMatchObject({
			compensado_clp: null,
		});
		expect(bystander.ajustes).toEqual([]);
		expect(bystander.lineas_ajuste).toEqual([]);
		expect(bystander.acuerdos_ajuste).toEqual([]);
		expect(JSON.stringify(bystander)).not.toContain(offset);
		expect(JSON.stringify(bystander)).not.toContain(reversal);
	});

	it("counts a redirected payment once and keeps its details between the two parties", async () => {
		const { first, second, trini, jose } = await chain();
		const paidOn = "2026-12-05";
		const { settlementId, transferId } = await applyTestRedirect(
			db,
			[first, second],
			1000,
			new Date().toISOString(),
			paidOn,
		);
		const proof = {
			contentType: "image/png" as const,
			filename: "banco.png",
			objectKey: "private-proof",
			sizeBytes: 3,
		};
		expect((await attachTransferProof(member, transferId, proof, db)).unwrap()).toBe("attached");

		const full = (await read(admin, "household"))!;
		expect(full.data.transferencias).toMatchObject([
			{
				id: transferId,
				monto_clp: 1000,
				aplicado_clp: 1000,
				redirigido_clp: 1000,
				sin_aplicar_clp: 0,
			},
		]);
		expect(full.data.aplicaciones).toEqual([]);
		expect(full.files).toEqual([]);
		for (const id of [first, second]) {
			expect(full.data.cuotas.find((row) => row.id === id)).toMatchObject({
				reembolsado_clp: 0,
				compensado_clp: 0,
				redirigido_clp: 1000,
			});
		}
		for (const actor of [member, jose]) {
			const copy = (await read(actor, "personal"))!;
			expect(copy.data.resumen).toMatchObject([
				{
					enviado_clp: actor === member ? 1000 : 0,
					recibido_clp: actor === jose ? 1000 : 0,
					compensado_por_pagar_clp: 0,
					compensado_por_cobrar_clp: 0,
				},
			]);
			expect(copy.data.ajustes).toMatchObject([
				{ id: settlementId, tipo: "redirect", transferencia_id: transferId, resolucion: "applied" },
			]);
			expect(copy.data.transferencias).toMatchObject([{ id: transferId, fecha_pago: paidOn }]);
			expect(copy.files).toMatchObject([{ nombre: proof.filename }]);
		}
		const middle = (await read(trini, "personal"))!;
		expect(middle.data.resumen).toMatchObject([
			{
				enviado_clp: 0,
				recibido_clp: 0,
				compensado_por_pagar_clp: 1000,
				compensado_por_cobrar_clp: 1000,
			},
		]);
		expect(middle.data.ajustes).toMatchObject([
			{ tipo: "redirect", transferencia_id: null, resolucion: null, resuelto: null },
		]);
		const bystander = await read(admin, "personal");
		expect(bystander?.data.ajustes).toEqual([]);
		const privateCopies = JSON.stringify([middle, bystander]);
		for (const value of [transferId, JSON.stringify(paidOn), proof.filename, proof.objectKey]) {
			expect(privateCopies).not.toContain(value);
		}

		const reversal = await reverseTestRedirect(db, settlementId, new Date().toISOString());
		const after = (await read(member, "personal"))!.data;
		expect(after.ajustes).toMatchObject([
			{ id: settlementId, transferencia_id: transferId, revertido: expect.any(String) },
			{ id: reversal, revierte_id: settlementId },
		]);
		expect(after.transferencias).toMatchObject([
			{
				id: transferId,
				fecha_pago: paidOn,
				aplicado_clp: 0,
				redirigido_clp: 0,
				sin_aplicar_clp: 1000,
			},
		]);
		expect(after.resumen).toMatchObject([{ enviado_clp: 0, por_pagar_clp: 3000 }]);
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
		expect(
			(
				await releaseAllocation(member, { transferId, allocationId, remainingMinor: 0 }, db)
			).unwrap().kind,
		).toBe("done");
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
		const snapshot = (await read(member, "personal"))!;
		const data = snapshot.data;
		const contents = await archiveContents(financialExportFiles(snapshot));
		const json = JSON.parse(contents.get("datos.json")!);
		expect(json.transferencias).toEqual(data.transferencias);
		expect(json.aplicaciones).toEqual(data.aplicaciones);
		expect(contents.get("resumen.csv")).toContain(";3000;0;1000;0");
		expect(contents.get("transferencias.csv")).toContain('"2026-11-30";"exact";"recorded"');
		expect(contents.get("aplicaciones.csv")).toContain('"released"');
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
				reaplicada: 0,
				motivo_reversion: "released",
				revertida_por: member.participantId,
			},
			{ gasto_id: second.id, monto_clp: 1000, aplicada_por: member.participantId },
			{
				gasto_id: first.id,
				monto_clp: 2000,
				reaplicada: 1,
				aplicada: applied.transfer.allocations[2].appliedAt,
			},
		]);
		expect(new Set(data.aplicaciones.map((row) => row.id)).size).toBe(3);
		const activeAllocations = applied.transfer.allocations
			.filter((a) => !a.releasedAt)
			.map((a) => ({
				id: a.id,
				remainingMinor: a.expenseId === first.id ? 1000 : 0,
				reimbursedMinor: a.amountMinor,
			}));
		expect((await voidTransfer(member, { transferId, activeAllocations }, db)).unwrap().kind).toBe(
			"done",
		);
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

	it("keeps how each amount was recorded after voiding another payment of the same share", async () => {
		const expense = (
			await createExpense(
				householdId,
				{
					amountMinor: 6000,
					currency: "CLP",
					kindId: "kind-other",
					expenseDate: "2026-11-29",
					name: "Feria",
					paidByParticipantId: admin.participantId,
					participantIds: [admin.participantId, member.participantId],
				},
				admin.userId,
				db,
			)
		).unwrap();
		const share = expense.shares.find(
			({ participant }) => participant.id === member.participantId,
		)!;
		const setStatus = async (status: "paid" | "pending") => {
			const reviewed = (
				await findShareByExpenseAndParticipant(householdId, expense.id, member.participantId, db)
			).unwrap()!;
			const result = (
				await updateShareStatus(
					householdId,
					share.id,
					status,
					{ id: member.userId, participantId: member.participantId },
					db,
					new Date(),
					reviewed.remainingMinor,
					paymentReview(reviewed),
				)
			).unwrap();
			expect(result.kind).toBe("updated");
		};
		const exported = async () => (await read(member, "personal"))!.data;
		const partial = await recordReimbursement(
			{ paidToParticipantId: admin.participantId, amountMinor: 1000, idempotencyKey: "partial" },
			member,
			"hash",
			null,
			db,
		);
		if (partial.kind !== "recorded") throw new Error("Expected payment");
		await setStatus("paid");
		const activeAllocations = [
			{
				id: Number((await exported()).aplicaciones[0].id),
				remainingMinor: 0,
				reimbursedMinor: 3000,
			},
		];
		expect(
			(
				await voidTransfer(member, { activeAllocations, transferId: partial.payment.id }, db)
			).unwrap().kind,
		).toBe("done");
		expect((await exported()).aplicaciones).toMatchObject([
			{ monto_clp: 1000, motivo_reversion: "voided", por_marca: 0 },
			{ monto_clp: 2000, por_marca: 1, revertida: null },
		]);

		// The surviving mark is now a partial payment, so reopening releases only what completed it.
		await setStatus("paid");
		await setStatus("pending");
		const reopened = await exported();
		expect(reopened.aplicaciones).toMatchObject([
			{ por_marca: 0 },
			{ por_marca: 1, revertida: null },
			{ monto_clp: 1000, motivo_reversion: "reopened", por_marca: 1 },
		]);
		expect(reopened.resumen).toMatchObject([{ enviado_clp: 2000, por_pagar_clp: 1000 }]);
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
		const updated = await updateExpense(
			householdId,
			expense.id,
			{ ...purchase, participantIds: [admin.participantId], resetPaidReimbursements: true },
			{ userId: admin.userId, householdRole: "admin", source: "session" },
			db,
		);
		expect(updated.unwrap().kind).toBe("updated");
		const unassigned = (await read(member, "personal"))!;
		const history = unassigned.data;
		expect(history.transferencias).toMatchObject([{ sin_aplicar_clp: 2250 }]);
		expect(unassigned.files).toMatchObject([{ tipo: "transferencia", nombre: "pago.png" }]);
		expect(history.aplicaciones).toMatchObject([
			{ gasto_id: expense.id, revertida: expect.any(String), motivo_reversion: "expense_edited" },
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
		const deleted = (await read(member, "personal"))!;
		expect(deleted.files).toEqual([]);
		expect(deleted.data.comprobantes).toMatchObject([{ nombre: "pago.png", descargable: 0 }]);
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
			expect(
				(
					await updateShareStatus(
						householdId,
						share.id,
						status,
						{ id: member.userId, participantId: member.participantId },
						db,
						undefined,
						status === "paid" ? 2_500 : 0,
					)
				).unwrap().kind,
			).toBe("updated");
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
		const paymentAuthors = personal.historial
			.filter((row) => row.accion === "share_updated")
			.map((row) => row.autor_id);
		expect(new Set(paymentAuthors)).toEqual(new Set([member.participantId]));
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
		expect(after.data.comprobantes).toMatchObject([
			{ transferencia_id: bulk.id, cuota_id: otherShare.id, descargable: 0 },
		]);
		expect(JSON.stringify(after.data.historial)).toContain("trini-banco.png");
		expect(after.files).toEqual([]);
		expect(JSON.stringify((await read(member, "personal"))!.data)).not.toContain("trini-banco.png");
	});

	it("retains replacement proofs on their expense and keeps transfer files between the parties", async () => {
		const creditor = { householdId, userId: "trinidad", participantId: "participant_trinidad" };
		await insertTestUser(db, { id: creditor.userId, participantId: creditor.participantId });
		const expense = (
			await createExpense(
				householdId,
				{
					amountMinor: 6000,
					currency: "CLP",
					kindId: "kind-other",
					expenseDate: "2026-11-29",
					name: "Almacén",
					paidByParticipantId: creditor.participantId,
					participantIds: [admin.participantId, member.participantId, creditor.participantId],
				},
				creditor.userId,
				db,
			)
		).unwrap();
		const share = expense.shares.find((s) => s.participant.id === member.participantId)!;
		const proof = (name: string) => ({
			contentType: "image/png" as const,
			filename: name + ".png",
			objectKey: "private/" + name,
			sizeBytes: 3,
		});
		// Two exact payments leave the share proof without a unique transfer.
		for (const amountMinor of [500, 1500]) {
			await recordReimbursement(
				{
					paidToParticipantId: creditor.participantId,
					amountMinor,
					idempotencyKey: String(amountMinor),
				},
				member,
				"private-hash",
				amountMinor === 500 ? proof("banco") : null,
				db,
			);
		}
		for (const name of ["anterior", "actual"]) {
			const result = await attachSharePaymentProof(
				householdId,
				share.id,
				proof(name),
				{ id: member.userId, participantId: member.participantId },
				db,
			);
			expect(result.unwrap().kind).toBe("updated");
		}
		const full = (await read(admin, "household"))!;
		expect(full.data.transferencias).toHaveLength(2);
		expect(full.data.comprobantes).toMatchObject([
			{ nombre: "anterior.png", cuota_id: share.id, transferencia_id: null, vigente_en_cuota: 0 },
			{ nombre: "actual.png", cuota_id: share.id, transferencia_id: null, vigente_en_cuota: 1 },
		]);
		expect(JSON.stringify(full)).not.toContain("banco.png");
		const personal = (await read(admin, "personal"))!;
		expect(personal.data.comprobantes).toEqual([]);
		expect(personal.files).toEqual([]);
		for (const actor of [member, creditor]) {
			const snapshot = (await read(actor, "personal"))!;
			expect(snapshot.data.comprobantes[0]).toMatchObject({
				nombre: "banco.png",
				subido_por: member.participantId,
				gasto_id: null,
				cuota_id: null,
			});
			expect(snapshot.files).toHaveLength(3);
		}
		for (const name of ["anterior", "actual"])
			await bindings.receipts.put(proof(name).objectKey, "png");
		const contents = await archiveContents(financialExportFiles(full, bindings.receipts));
		expect([...contents.values()].join("")).not.toMatch(/private\/|banco\.png/);
		const json = JSON.parse(contents.get("datos.json")!);
		expect(json.comprobantes).toEqual(full.data.comprobantes);
		expect(json.adjuntos).toMatchObject([
			{ comprobante_id: json.comprobantes[0].id, ruta: "adjuntos/1.png" },
			{ comprobante_id: json.comprobantes[1].id, ruta: "adjuntos/2.png" },
		]);
		expect(contents.get("comprobantes.csv")).toContain('"anterior.png"');
		// Keep coverage for historical exports from a pre-0031 deletion.
		await db
			.prepare("UPDATE expenses SET deleted_at=datetime('now') WHERE id=?")
			.bind(expense.id)
			.run();
		const deleted = (await read(member, "personal"))!;
		expect(deleted.files).toEqual([]);
		expect(deleted.data.comprobantes).toHaveLength(3);
		expect(deleted.data.aplicaciones).toMatchObject([{ retenida: 1 }, { retenida: 1 }]);
		for (const row of deleted.data.transferencias) {
			expect(row).toMatchObject({
				retenido_clp: row.monto_clp,
				aplicado_clp: 0,
				sin_aplicar_clp: 0,
			});
		}
		expect(deleted.data.resumen).toMatchObject([{ enviado_clp: 0, por_pagar_clp: 0 }]);
	});

	it("exports a departure to the member and household, limiting others to shared charges", async () => {
		const third = { householdId, userId: "trinidad", participantId: "participant_trinidad" };
		const bystander = { householdId, userId: "vecina", participantId: "participant_vecina" };
		for (const actor of [third, bystander])
			await insertTestUser(db, { id: actor.userId, participantId: actor.participantId });
		// Trinidad shares only the adjustment, not this partially paid purchase.
		(
			await createExpense(
				householdId,
				{
					amountMinor: 9_000,
					currency: "CLP",
					expenseDate: "2026-11-02",
					kindId: "kind-other",
					name: "Taller privado",
					paidByParticipantId: admin.participantId,
					participantIds: [member.participantId],
				},
				admin.userId,
				db,
			)
		).unwrap();
		await recordReimbursement(
			{ amountMinor: 1_000, idempotencyKey: "k", paidToParticipantId: admin.participantId },
			member,
			"private-hash",
			null,
			db,
		);
		const departed = (
			await setDepartureDay(
				member,
				{ departureOn: "2026-11-15", participantId: member.participantId, version: null },
				db,
			)
		).unwrap();
		if (departed.kind !== "done") throw new Error(departed.kind);
		const { departure } = departed;
		const propose = async (amountMinor: number, other: typeof member, label: string) => {
			const proposed = await proposeCharge(
				member,
				departure.id,
				{
					amountMinor,
					creditorId: other.participantId,
					debtorId: member.participantId,
					kind: "adjustment",
					label,
					requestKey: `private-key-${label}`,
				},
				db,
			);
			const change = proposed.unwrap();
			if (change.kind !== "done") throw new Error(change.kind);
			return change.chargeId;
		};
		const shared = await propose(2_000, third, "Llaves");
		const secret = await propose(3_000, admin, "Multa");
		(await answerCharge(third, shared, "agree", db)).unwrap();
		const review = (await reviewFinalStatement(member, departure, db)).unwrap();
		if (review?.kind !== "review") throw new Error("Expected a review.");
		(await issueFinalStatement(member, departure, review.reviewToken, db)).unwrap();

		const household = (await read(admin, "household"))!;
		const own = (await read(member, "personal"))!.data;
		for (const data of [household.data, own]) {
			expect(data.salidas).toMatchObject([{ id: departure.id, ultimo_dia: "2026-11-15" }]);
			expect(data.salida_historial).toMatchObject([{ accion: "opened" }]);
			expect(data.salida_cuentas).toHaveLength(2);
			expect(data.salida_cuentas.find(({ id }) => id === shared)).toMatchObject({
				aplicada: expect.any(String),
				gasto_id: data.gastos.find(({ nombre }) => nombre === "Llaves")?.id,
			});
			expect(data.salida_cuentas.find(({ id }) => id === secret)).toMatchObject({
				aplicada: null,
				gasto_id: null,
			});
			expect(data.salida_cuenta_partes).toHaveLength(4);
			// The agreed adjustment counts once, as the expense it became.
			expect(
				data.resumen.find(({ participante_id }) => participante_id === member.participantId),
			).toMatchObject({ enviado_clp: 1_000, por_pagar_clp: 10_000 });
		}
		const archive = await archiveContents(financialExportFiles(household));
		const [statement] = JSON.parse(archive.get("datos.json")!).salida_estados;
		expect(statement).toMatchObject({
			contenido: { owedMinor: 10_000, month: { month: "2026-11" } },
			numero: 1,
		});
		for (const text of archive.values())
			expect(text).not.toMatch(
				new RegExp(`private-|proofIds|recordedByUserId|${review.reviewToken}`),
			);

		const other = (await read(third, "personal"))!.data;
		expect(other.salidas).toEqual([
			expect.objectContaining({
				participante_id: member.participantId,
				registrada: null,
				ultimo_dia: "2026-11-15",
			}),
		]);
		expect(other).toMatchObject({ salida_estados: [], salida_historial: [] });
		expect(other.salida_cuentas.map(({ id }) => id)).toEqual([shared]);
		expect(JSON.stringify(other)).not.toMatch(/Taller|Multa/);
		expect((await read(bystander, "personal"))!.data).toMatchObject({
			salida_cuenta_partes: [],
			salida_cuentas: [],
			salida_estados: [],
			salida_historial: [],
			salidas: [],
		});

		expect((await endHouseholdMembership(householdId, member.userId, db)).unwrap().kind).toBe(
			"updated",
		);
		const former = (await findFormerActor(member.userId, member.participantId, db)).unwrap()!;
		expect((await read(admin, "household"))?.data.salidas).toMatchObject([
			{ fin_acceso: former.accessEndedAt, ultimo_dia: "2026-11-15" },
		]);
		expect((await reviewFinalStatement(former, departure, db)).unwrap()?.kind).toBe("review");
		expect((await getMonthlyStatement(former, "2026-11", db)).unwrap()).toBeNull();
		expect(await read(former, "personal")).toBeNull();
		expect(await read(former, "household")).toBeNull();
	});

	it("exports the bills of the month, to each person only theirs and never the file of one", async () => {
		const month = "2026-11";
		const bystander = { householdId, userId: "vecina", participantId: "participant_vecina" };
		await insertTestUser(db, { id: bystander.userId, participantId: bystander.participantId });
		const provider = (
			await createHouseholdInformation(
				householdId,
				{
					customerReference: "cliente-0004",
					fields: [],
					iconKey: "water",
					notes: undefined,
					paymentUrl: "https://example.com/pagar",
					providerName: "Aguas",
					title: "Agua",
				},
				admin.userId,
				db,
			)
		).unwrap()!;
		const rule = {
			enabled: true,
			expectedAmountMinor: 8_000,
			expenseName: "Agua",
			id: "water",
			intervalMonths: 1,
			label: "Agua",
			participantIds: [admin.participantId, member.participantId],
			providerId: provider.id,
			responsibleId: admin.participantId,
			startMonth: month,
			updatedAt: null,
		};
		// Gas is only Álvaro's, so nobody else finds out about it.
		for (const own of [{}, { id: "gas", label: "Gas", participantIds: [admin.participantId] }])
			(await configureExpectation(householdId, { ...rule, ...own }, admin.userId, db)).unwrap();
		await changeSplitPreset(
			admin,
			{
				action: "create",
				input: {
					defaults: { ruleKey: "water" },
					members: [
						{ participantId: admin.participantId, value: 7_000 },
						{ participantId: member.participantId, value: 3_000 },
					],
					method: "percentage",
					name: "Por pieza",
				},
			},
			db,
		);
		const bill = async (ruleId: string) => {
			const inbox = (await listHouseholdBills(householdId, month, db)).unwrap();
			const { revision } = inbox.bills.find((b) => b.ruleId === ruleId)!;
			return { month, revision, ruleId };
		};
		for (const ruleId of ["water", "gas"])
			(
				await changeHouseholdBill(
					admin,
					{ ...(await bill(ruleId)), action: "invoice", actualAmountMinor: 9_000, dueDate: null },
					db,
				)
			).unwrap();
		expect(
			await replaceBillInvoice(
				admin,
				await bill("water"),
				{
					input: { contentType: "image/png", filename: "agua.png", sizeBytes: PNG_BYTES.length },
					stream: new Blob([new Uint8Array(PNG_BYTES)]).stream(),
				},
				bindings,
			),
		).toBe("saved");
		const expense = (
			await createExpense(
				householdId,
				{
					amountMinor: 9_000,
					currency: "CLP",
					expenseDate: "2026-11-20",
					kindId: "kind-other",
					name: "Agua",
					paidByParticipantId: admin.participantId,
					participantIds: rule.participantIds,
				},
				admin.userId,
				db,
			)
		).unwrap();
		const link = { action: "link" as const, expenseId: expense.id, version: expense.version! };
		expect(
			(await changeHouseholdBill(admin, { ...(await bill("water")), ...link }, db)).unwrap(),
		).toBe(true);

		const household = (await read(admin, "household"))!;
		const water = { gasto_id: expense.id, id: `${month}/water`, monto_boleta_clp: 9_000 };
		expect(household.data).toMatchObject({
			cuenta_reparto: [
				{ cuenta_id: `${month}/gas`, participante_id: admin.participantId, valor: null },
				{ cuenta_id: water.id, participante_id: admin.participantId, valor: 7_000 },
				{ cuenta_id: water.id, participante_id: member.participantId, valor: 3_000 },
			],
			cuentas: [
				{ gasto_id: null, id: `${month}/gas`, reparto: "equal" },
				{ ...water, division: "Por pieza", proveedor: "Aguas", reparto: "percentage" },
			],
			regla_integrantes: [
				{ participante_id: admin.participantId, regla_id: "gas" },
				{ participante_id: admin.participantId, regla_id: "water" },
				{ participante_id: member.participantId, regla_id: "water" },
			],
		});
		const archive = await archiveContents(financialExportFiles(household, bindings.receipts));
		expect(JSON.parse(archive.get("datos.json")!).adjuntos).toMatchObject([
			{ nombre: "agua.png", referencia_id: water.id, ruta: "adjuntos/1.png", tipo: "cuenta" },
		]);
		const key = household.files[0].object_key as string;
		expect(archive.get("datos.json")).not.toContain(key);
		expect(archive.get("cuentas.csv")).not.toMatch(/cliente-0004|example\.com/);

		const personal = (await read(member, "personal"))!;
		expect(personal.files).toEqual([]);
		expect(personal.data).toMatchObject({ cuenta_reparto: [], regla_integrantes: [] });
		expect(personal.data.cuentas).toMatchObject([{ ...water, division: null }]);
		expect(JSON.stringify(personal.data.cuentas)).not.toMatch(/cliente-0004|example\.com/);
		expect((await read(bystander, "personal"))!.data.cuentas).toEqual([]);
	});

	it("exports shared limits for the household and only the caller's own limits in a personal copy", async () => {
		const limit = { month: "2026-12", kindId: "kind-water", revision: null };
		for (const [actor, scope, amountMinor] of [
			[admin, "household", 0],
			[admin, "personal", 1111],
			[member, "personal", 2222],
		] as const)
			expect(
				(await changeMonthlyBudget(actor, { ...limit, scope, amountMinor }, db)).unwrap(),
			).toBe(true);
		const limits = async (actor: typeof member, scope: ExportScope) =>
			(await read(actor, scope))!.data.presupuestos;
		const row = { mes: "2026-12", categoria_id: "kind-water", actualizado: expect.any(String) };
		expect(await limits(admin, "household")).toStrictEqual([{ ...row, limite_clp: 0 }]);
		expect(await limits(admin, "personal")).toStrictEqual([{ ...row, limite_clp: 1111 }]);
		expect(await limits(member, "personal")).toStrictEqual([{ ...row, limite_clp: 2222 }]);
	});

	it("exports an unapplied transfer with its own proof even without an expense", async () => {
		await db
			.prepare(
				`INSERT INTO reimbursements (id, household_id, user_id, debtor_id, creditor_id,
					amount_minor, created_at, idempotency_key, request_hash, proof_key, proof_filename, proof_type, proof_size)
				 VALUES ('pending', ?, ?, ?, ?, 900, '2026-11-29T10:00:00Z', 'retry', 'hash',
					'private-proof', 'solo.png', 'image/png', 3)`,
			)
			.bind(householdId, member.userId, member.participantId, admin.participantId)
			.run();
		const snapshot = (await read(admin, "personal"))!;
		expect(snapshot.data.gastos).toEqual([]);
		expect(snapshot.data.transferencias).toMatchObject([{ sin_aplicar_clp: 900, aplicado_clp: 0 }]);
		expect(snapshot.data.resumen).toMatchObject([{ recibido_clp: 0, por_cobrar_clp: 0 }]);
		const contents = await archiveContents(financialExportFiles(snapshot));
		expect(JSON.parse(contents.get("datos.json")!).adjuntos).toMatchObject([
			{ referencia_id: "pending", nombre: "solo.png", estado: "no solicitado", ruta: null },
		]);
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
									{
										id: "c",
										label: "Palta",
										netAmountMinor: 300,
										product: { name: "Palta", quantityMilli: 345, quantityUnit: "kg" },
										discountMinor: 0,
										finalAmountMinor: 300,
										shareAllocations: [],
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
		const contents = await archiveContents(files);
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
		// Chilean spreadsheets read a decimal comma.
		expect(contents.get("productos.csv")).toContain('"Palta";;;;"0,345";"kg";');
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
