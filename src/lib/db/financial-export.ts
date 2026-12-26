import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import { CLP_CONFIRMATION_KEY } from "@/lib/db/payment-currency";
import { safeDbCall } from "@/lib/db/safe-db-call";
import { activeRedirectsSql } from "@/lib/db/spending-insights";
import type { MemberActor } from "@/lib/types/actor";
import { confirmedBulkTransferAmount } from "@/lib/util/bulk-payments";

export type ExportScope = "personal" | "household";
export type ExportRow = Record<string, number | string | null>;

export class UnsupportedExportCurrency extends Error {}

export interface FinancialExport {
	data: Record<string, ExportRow[]>;
	files: ExportRow[];
	scope: ExportScope;
}

const visiblePayment = "(?4 OR ?3 IN (s.participant_id, s.paid_to_participant_id))";
const ownDeparture = "(?4 OR d.participant_id = ?3)";
const visibleBulkPayment = `s.bulk_payment_id IS NOT NULL AND ${visiblePayment}`;
const visibleRedirect = "(?4 OR ?3 IN (d.payer_id, d.recipient_id))";

// Keep the split that explains a shared purchase, even when the payment is private.
function personalShare(snapshot: ExportRow[string], participantId: string) {
	if (typeof snapshot !== "string") return null;
	const {
		shareId,
		participantId: debtor,
		paidToParticipantId,
		shareAmountMinor,
	} = JSON.parse(snapshot);
	if (participantId === debtor || participantId === paidToParticipantId) return snapshot;
	return JSON.stringify({ shareId, participantId: debtor, paidToParticipantId, shareAmountMinor });
}

// A shared purchase can contain payments and adjustments between other people.
// Resolve both current and replaced shares before exposing their history or proof filenames.
function filterPersonalPayments(data: FinancialExport["data"], participantId: string) {
	const transfers = new Set(data.transferencias.map((transfer) => transfer.id));
	const shares = new Set<string>();
	for (const row of data.cuotas) {
		if (row.participante_id === participantId || row.acreedor_id === participantId) {
			shares.add(String(row.id));
		}
	}
	for (const row of data.historial) {
		if (row.accion !== "participant_removed" || typeof row.antes !== "string") continue;
		const before = JSON.parse(row.antes);
		if (before.participantId === participantId || before.paidToParticipantId === participantId) {
			shares.add(before.shareId);
		}
	}
	data.historial = data.historial.filter((row) => {
		const action = String(row.accion);
		if (
			action === "share_updated" ||
			action === "participant_added" ||
			action === "participant_removed"
		) {
			row.antes = personalShare(row.antes, participantId);
			row.despues = personalShare(row.despues, participantId);
			// A payment or reopening also fires the share trigger. Drop its time and author too.
			return row.antes !== row.despues;
		}
		const shareEvent = action.startsWith("proof_") || action.startsWith("settlement_");
		if (!shareEvent && !action.startsWith("reimbursement_")) return true;
		const detail = JSON.parse(String(row.despues ?? row.antes));
		return shareEvent ? shares.has(detail?.shareId) : transfers.has(detail?.reimbursementId);
	});
	// A share settled by multiple transfers can have a proof without a transfer ID.
	data.comprobantes = data.comprobantes.filter(
		(row) =>
			(row.cuota_id === null || shares.has(String(row.cuota_id))) &&
			(row.transferencia_id === null || transfers.has(row.transferencia_id)),
	);
}

// A final statement keeps what the person reviewed. Account and file ids in it mean nothing outside
// Depto, and only the two parties of a transfer may know about its proofs.
function portableStatement(snapshot: ExportRow[string]): string {
	const internal = ["proofIds", "recordedByUserId", "idempotencyKey", "canVoid"];
	return JSON.stringify(JSON.parse(String(snapshot)), (key, value: unknown) =>
		internal.includes(key) ? undefined : value,
	);
}

// The personal archive needs names for historical counterparties too, but never
// contains the unrelated roster or membership administration data.
function personalParticipants(data: FinancialExport["data"]) {
	const ids = new Set<ExportRow[string]>();
	for (const row of data.casa) ids.add(row.participante_id);
	for (const row of data.gastos) ids.add(row.pagado_por);
	for (const row of data.cuotas)
		ids.add(row.participante_id).add(row.acreedor_id).add(row.marcada_por);
	for (const row of data.transferencias)
		ids.add(row.deudor_id).add(row.acreedor_id).add(row.registrada_por).add(row.anulada_por);
	for (const row of data.aplicaciones) ids.add(row.aplicada_por).add(row.revertida_por);
	for (const row of data.ajustes)
		ids
			.add(row.propuesto_por)
			.add(row.aplicado_por)
			.add(row.cerrado_por)
			.add(row.pagador_id)
			.add(row.destinatario_id);
	for (const row of data.lineas_ajuste) ids.add(row.deudor_id).add(row.acreedor_id);
	for (const row of data.comprobantes) ids.add(row.subido_por);
	for (const row of data.salidas)
		ids.add(row.participante_id).add(row.registrada_por).add(row.descartada_por);
	for (const row of data.salida_historial) ids.add(row.autor_id);
	for (const row of data.salida_cuentas)
		ids.add(row.acreedor_id).add(row.propuesta_por).add(row.cerrada_por);
	for (const row of data.salida_cuenta_partes) ids.add(row.participante_id);
	for (const row of data.salida_estados) ids.add(row.guardado_por);
	for (const row of data.reglas) ids.add(row.pagador_id).add(row.responsable_id);
	for (const row of data.cuentas) ids.add(row.responsable_id);
	for (const row of data.historial) {
		ids.add(row.autor_id);
		for (const snapshot of [row.antes, row.despues]) {
			if (typeof snapshot !== "string") continue;
			const record = JSON.parse(snapshot);
			ids.add(record.participantId).add(record.paidByParticipantId).add(record.paidToParticipantId);
			for (const id of record.participantIds ?? []) ids.add(id);
		}
	}
	return data.participantes
		.filter(({ id }) => ids.has(id))
		.map(({ id, nombre }) => ({ id, nombre }));
}

// Keep the projection explicit. Account details, bank accounts, storage keys, invitation
// tokens and idempotency records never belong in a portable financial dataset.
const tables = {
	casa: `SELECT h.id, h.name AS nombre, h.created_at AS creada, a.id AS participante_id,
		strftime('%Y-%m-%dT%H:%M:%fZ','now') AS generado
		FROM actor a JOIN households h ON h.id = a.household_id`,
	participantes: `SELECT p.id, p.name AS nombre, p.role AS rol, p.active AS activo,
		p.joined_at AS ingreso, p.left_at AS salida
		FROM actor a JOIN participants p ON p.household_id = a.household_id ORDER BY p.sort_order`,
	// These are the generated residuals used by the dashboard. Transfer allocations are
	// supporting detail and must never be added to the same paid amounts a second time.
	resumen: `SELECT p.id AS participante_id, p.name AS nombre,
		COALESCE(SUM(m.consumo), 0) AS consumo_clp, COALESCE(SUM(m.anticipo), 0) AS pagado_clp,
		COALESCE(SUM(m.enviado), 0) AS enviado_clp, COALESCE(SUM(m.recibido), 0) AS recibido_clp,
		COALESCE(SUM(m.debe), 0) AS por_pagar_clp, COALESCE(SUM(m.cobra), 0) AS por_cobrar_clp,
		COALESCE(SUM(m.compensado_deuda), 0) AS compensado_por_pagar_clp,
		COALESCE(SUM(m.compensado_cobro), 0) AS compensado_por_cobrar_clp
		FROM actor a JOIN participants p ON p.household_id = a.household_id
		LEFT JOIN (
			SELECT paid_by_participant_id AS id, 0 AS consumo, amount_minor AS anticipo,
				0 AS enviado, 0 AS recibido, 0 AS debe, 0 AS cobra, 0 AS compensado_deuda, 0 AS compensado_cobro
			FROM selected_expenses WHERE deleted_at IS NULL
			UNION ALL
			SELECT participant_id, share_amount_minor, 0, cash_minor + sent_minor, 0, remaining_minor, 0,
				settled_minor - sent_minor, 0
			FROM selected_shares WHERE deleted_at IS NULL
			UNION ALL
			SELECT paid_to_participant_id, 0, 0, 0, cash_minor + received_minor, 0, remaining_minor, 0,
				settled_minor - received_minor
			FROM selected_shares WHERE deleted_at IS NULL
		) m ON m.id = p.id
		WHERE ?4 OR p.id = a.id GROUP BY p.id ORDER BY p.sort_order`,
	categorias: `SELECT k.id, k.name AS nombre, k.icon_key AS icono
		FROM actor a JOIN expense_kinds k ON k.household_id = a.household_id ORDER BY k.sort_order`,
	gastos: `SELECT id, name AS nombre, description AS descripcion, currency AS moneda, amount_minor AS monto_clp,
		expense_date AS fecha, paid_by_participant_id AS pagado_por, kind_id AS categoria_id,
		split_mode AS reparto, merchant_name AS comercio, merchant_rut AS rut,
		receipt_type AS tipo_documento, receipt_folio AS folio, itemization AS detalle,
		created_at AS creado, updated_at AS actualizado, deleted_at AS eliminado
		FROM selected_expenses ORDER BY expense_date, id`,
	cuotas: `SELECT s.id, s.expense_id AS gasto_id, s.deleted_at AS gasto_eliminado, s.participant_id AS participante_id,
		s.share_amount_minor AS monto_clp, s.paid_to_participant_id AS acreedor_id,
		CASE WHEN ${visiblePayment} THEN s.status END AS estado,
		CASE WHEN ${visiblePayment} THEN s.paid_at END AS pagado,
		CASE WHEN ${visiblePayment} THEN s.cash_minor END AS reembolsado_clp,
		CASE WHEN ${visiblePayment} THEN s.remaining_minor END AS pendiente_clp,
		CASE WHEN ${visiblePayment} THEN marker.id END AS marcada_por,
		CASE WHEN ${visibleBulkPayment} THEN
			DENSE_RANK() OVER (ORDER BY CASE WHEN ${visibleBulkPayment} THEN s.bulk_payment_id END)
		END AS pago_grupal_id,
		CASE WHEN ${visibleBulkPayment} THEN COALESCE(s.bulk_paid_minor, s.cash_minor) END AS pago_grupal_clp,
		CASE WHEN ${visiblePayment} THEN s.settled_minor - s.redirected_minor END AS compensado_clp,
		CASE WHEN ${visiblePayment} THEN s.redirected_minor END AS redirigido_clp
		FROM selected_shares s
		LEFT JOIN participants marker ON marker.household_id = s.household_id AND marker.user_id = s.marked_by_user_id
		ORDER BY s.expense_id, s.id`,
	ajustes: `SELECT id, CASE WHEN d.settlement_id IS NULL THEN kind ELSE 'redirect' END AS tipo,
		reverses_id AS revierte_id,
		proposed_at AS propuesto, proposed_by AS propuesto_por,
		applied_at AS aplicado, applied_by AS aplicado_por, reversed_at AS revertido,
		closed_at AS cerrado, closed_by AS cerrado_por, close_reason AS motivo_cierre,
		d.last_signature_at AS ultima_aceptacion,
		CASE WHEN ${visibleRedirect} THEN d.payer_id END AS pagador_id,
		CASE WHEN ${visibleRedirect} THEN d.recipient_id END AS destinatario_id,
		CASE WHEN ${visibleRedirect} THEN d.reimbursement_id END AS transferencia_id,
		CASE WHEN ${visibleRedirect} THEN d.resolved_at END AS resuelto,
		CASE WHEN ${visibleRedirect} THEN d.resolution END AS resolucion
		FROM selected_settlements t LEFT JOIN redirect_status d ON d.settlement_id = t.id
		ORDER BY proposed_at, id`,
	lineas_ajuste: `SELECT settlement_id AS ajuste_id, step AS paso, share_id AS cuota_id,
		expense_id AS gasto_id, expense_version AS version_gasto, expense_name AS nombre,
		expense_date AS fecha_gasto, debtor_id AS deudor_id, creditor_id AS acreedor_id,
		owed_minor AS pendiente_previo_clp, amount_minor AS monto_clp
		FROM selected_lines ORDER BY settlement_id, step`,
	acuerdos_ajuste: `SELECT t.id AS ajuste_id, p.participant_id AS participante_id,
		CASE WHEN ?4 THEN p.joined_at END AS ingreso, p.agreed_at AS aceptado
		FROM selected_settlements t JOIN settlement_participants p ON p.settlement_id = t.id
		WHERE ?4 OR p.participant_id = ?3 ORDER BY t.id, p.participant_id`,
	transferencias: `SELECT r.id, r.debtor_id AS deudor_id, r.creditor_id AS acreedor_id,
		r.amount_minor AS monto_clp, r.created_at AS fecha, r.paid_on AS fecha_pago,
		r.source AS origen, r.evidence AS evidencia, recorder.id AS registrada_por,
		t.applied_minor AS aplicado_clp, t.held_minor AS retenido_clp, t.unapplied_minor AS sin_aplicar_clp,
		r.voided_at AS anulada, voider.id AS anulada_por,
		t.settled_minor AS redirigido_clp,
		${CLP_CONFIRMATION_KEY} AS confirmationKey
		FROM selected_transfers r JOIN reimbursement_totals t ON t.reimbursement_id = r.id
		LEFT JOIN participants recorder ON recorder.household_id = r.household_id AND recorder.user_id = r.user_id
		LEFT JOIN participants voider ON voider.household_id = r.household_id AND voider.user_id = r.voided_by_user_id
		ORDER BY r.created_at, r.id`,
	aplicaciones: `SELECT t.id, r.id AS transferencia_id, t.expense_id AS gasto_id, t.share_id AS cuota_id,
		t.amount_minor AS monto_clp, t.remaining_minor AS saldo_posterior_clp,
		t.by_mark AS por_marca, t.applied_at IS NOT NULL AS reaplicada,
		COALESCE(t.applied_at, r.created_at) AS aplicada, applier.id AS aplicada_por,
		t.reversed_at AS revertida, p.id AS revertida_por, COALESCE(d.decision,t.release_reason) AS motivo_reversion,
		t.reversed_at IS NULL AND e.deleted_at IS NOT NULL AS retenida
		FROM selected_transfers r JOIN reimbursement_allocations t ON t.reimbursement_id = r.id
		LEFT JOIN payment_decisions d ON d.allocation_id=t.id
		JOIN expenses e ON e.id = t.expense_id AND e.household_id = r.household_id
		LEFT JOIN participants applier ON applier.household_id = r.household_id
			AND applier.user_id = CASE WHEN t.applied_at IS NULL THEN r.user_id ELSE t.applied_by_user_id END
		LEFT JOIN participants p ON p.user_id = t.reversed_by_user_id AND p.household_id = e.household_id
		ORDER BY r.created_at, r.id, t.id`,
	// Someone else's departure is only a reference for the bills and adjustments shared with them.
	salidas: `SELECT d.id, d.participant_id AS participante_id, d.departure_on AS ultimo_dia,
		CASE WHEN ${ownDeparture} THEN d.member_since END AS ingreso,
		CASE WHEN ${ownDeparture} THEN COALESCE(d.access_ended_at,
			CASE WHEN p.joined_at = d.member_since THEN p.left_at END) END AS fin_acceso,
		CASE WHEN ${ownDeparture} THEN d.opened_by END AS registrada_por,
		CASE WHEN ${ownDeparture} THEN d.opened_at END AS registrada,
		CASE WHEN ${ownDeparture} THEN d.cancelled_by END AS descartada_por,
		CASE WHEN ${ownDeparture} THEN d.cancelled_at END AS descartada
		FROM selected_departures d JOIN participants p ON p.id = d.participant_id
		ORDER BY d.opened_at, d.id`,
	salida_historial: `SELECT v.id, v.departure_id AS salida_id, v.actor_id AS autor_id,
		v.occurred_at AS fecha, v.action AS accion, v.before_on AS antes_dia, v.after_on AS despues_dia
		FROM selected_departures d JOIN departure_events v ON v.departure_id = d.id
		WHERE ${ownDeparture} ORDER BY v.id`,
	// The keys that identify each request are left out, as the token of each final statement is.
	salida_cuentas: `SELECT c.id, c.departure_id AS salida_id, c.kind AS tipo, c.label AS nombre,
		c.creditor_id AS acreedor_id, c.total_minor AS monto_clp, c.period_start AS periodo_desde,
		c.period_end AS periodo_hasta, c.departure_on AS ultimo_dia_usado,
		c.days_present AS dias_presente, c.days_total AS dias_total, c.people_count AS personas,
		c.expense_on AS fecha_gasto, c.kind_id AS categoria_id, c.proposed_by AS propuesta_por,
		c.proposed_at AS propuesta,
		CASE WHEN c.replaces_id IN (SELECT id FROM selected_charges) THEN c.replaces_id END AS reemplaza_id,
		c.closed_by AS cerrada_por, c.closed_at AS cerrada, c.close_reason AS motivo_cierre,
		c.applied_at AS aplicada, c.expense_id AS gasto_id
		FROM selected_charges c ORDER BY c.proposed_at, c.id`,
	salida_cuenta_partes: `SELECT p.charge_id AS cuenta_id, p.participant_id AS participante_id,
		p.amount_minor AS monto_clp, p.agreed_at AS aceptada
		FROM selected_charges c JOIN departure_charge_parts p ON p.charge_id = c.id
		ORDER BY c.proposed_at, c.id, p.participant_id`,
	salida_estados: `SELECT f.id, f.departure_id AS salida_id, f.number AS numero,
		f.issued_by AS guardado_por, f.issued_at AS guardado, f.snapshot AS contenido
		FROM selected_departures d JOIN departure_statements f ON f.departure_id = d.id
		WHERE ${ownDeparture} ORDER BY f.issued_at, f.id`,
	historial: `SELECT h.id, h.expense_id AS gasto_id, p.id AS autor_id, h.occurred_at AS fecha,
		h.action AS accion, h.before_json AS antes, h.after_json AS despues
		FROM selected_expenses e JOIN expense_history h ON h.expense_id = e.id
		LEFT JOIN participants p ON p.user_id = h.actor_user_id AND p.household_id = e.household_id
		ORDER BY h.id`,
	reglas: `SELECT r.rule_key AS id, r.label AS nombre, r.start_month AS desde,
		r.end_month AS hasta, r.interval_months AS cada_meses, r.due_day AS dia_vencimiento,
		r.expected_amount_minor AS monto_estimado_clp, r.kind_id AS categoria_id,
		r.merchant_name AS comercio, r.expense_name AS gasto, r.payer_id AS pagador_id,
		r.enabled AS activa, CASE WHEN ?4 THEN r.provider_id END AS servicio_id,
		CASE WHEN ?4 OR r.responsible_id = a.id THEN r.responsible_id END AS responsable_id
		FROM actor a JOIN expense_expectations r ON r.household_id = a.household_id
		WHERE ?4 OR r.payer_id IS NULL OR r.payer_id = a.id ORDER BY r.rule_key`,
	regla_integrantes: `SELECT r.rule_key AS regla_id, m.value AS participante_id
		FROM actor a JOIN expense_expectations r ON r.household_id = a.household_id
		JOIN json_each(r.allocation_json) m WHERE ?4 ORDER BY r.rule_key, m.key`,
	// A bill is not an amount owed. The customer number and payment link it keeps stay out, because
	// the current ones are in \`servicios\`. Drafts are private to whoever writes them.
	cuentas: `SELECT b.period || '/' || b.rule_key AS id, b.period AS mes, b.rule_key AS regla_id,
		json_extract(b.snapshot, '$.label') AS nombre,
		json_extract(b.snapshot, '$.providerName') AS proveedor,
		json_extract(b.snapshot, '$.responsibleId') AS responsable_id,
		json_extract(b.snapshot, '$.expectedAmountMinor') AS monto_estimado_clp,
		b.actual_minor AS monto_boleta_clp, b.due_date AS vencimiento,
		b.paid_on AS pagada_al_proveedor,
		CASE WHEN b.expense_id IN (SELECT id FROM selected_expenses) THEN b.expense_id END AS gasto_id,
		CASE WHEN b.charge_id IN (SELECT id FROM selected_charges) THEN b.charge_id END AS salida_cuenta_id,
		COALESCE(json_extract(b.snapshot, '$.division.method'), 'equal') AS reparto,
		CASE WHEN ?4 THEN json_extract(b.snapshot, '$.division.name') END AS division
		FROM selected_bills b ORDER BY b.period, b.rule_key`,
	cuenta_reparto: `SELECT b.period || '/' || b.rule_key AS cuenta_id,
		CASE m.type WHEN 'object' THEN json_extract(m.value, '$.participantId') ELSE m.value END AS participante_id,
		CASE m.type WHEN 'object' THEN json_extract(m.value, '$.value') END AS valor
		FROM selected_bills b JOIN json_each(b.snapshot, CASE
			WHEN json_extract(b.snapshot, '$.division.members') IS NULL THEN '$.allocation.participantIds'
			ELSE '$.division.members' END) m
		WHERE ?4 ORDER BY b.period, b.rule_key, m.key`,
	divisiones: `SELECT d.id, d.version, json_extract(d.definition, '$.name') AS nombre,
		json_extract(d.definition, '$.method') AS metodo,
		json_extract(m.value, '$.participantId') AS participante_id,
		json_extract(m.value, '$.value') AS valor,
		coalesce(json_extract(d.definition, '$.defaults.household'), 0) AS para_la_casa,
		json_extract(d.definition, '$.defaults.kindId') AS categoria_id,
		json_extract(d.definition, '$.defaults.merchantName') AS comercio,
		json_extract(d.definition, '$.defaults.ruleKey') AS regla_id
		FROM actor a JOIN split_presets d ON d.household_id = a.household_id
		JOIN json_each(d.definition, '$.members') m WHERE ?4 ORDER BY d.id, m.key`,
	// A personal limit belongs only in its owner's personal archive, never in the household one.
	presupuestos: `SELECT b.period AS mes, b.kind_id AS categoria_id, b.amount_minor AS limite_clp,
		b.updated_at AS actualizado
		FROM actor a JOIN monthly_budgets b ON b.household_id = a.household_id
		JOIN expense_kinds k ON k.id = b.kind_id
		WHERE b.owner_id IS CASE WHEN ?4 THEN NULL ELSE a.id END ORDER BY b.period, k.sort_order`,
	servicios: `SELECT i.id, i.title AS nombre, i.provider_name AS proveedor,
		i.customer_reference AS cliente, i.payment_url AS enlace_pago, i.notes AS notas,
		i.archived_at AS archivado
		FROM actor a JOIN household_information_items i ON i.household_id = a.household_id
		WHERE ?4 ORDER BY i.sort_order`,
	datos_servicios: `SELECT f.item_id AS servicio_id, f.label AS nombre, f.value AS valor
		FROM actor a JOIN household_information_items i ON i.household_id = a.household_id
		JOIN household_information_fields f ON f.item_id = i.id
		WHERE ?4 ORDER BY i.sort_order, f.sort_order`,
};

const receipts = `SELECT 'boleta' AS tipo, id AS referencia_id, NULL AS comprobante_id, receipt_filename AS nombre,
	receipt_content_type AS formato, receipt_size_bytes AS bytes, receipt_object_key AS object_key
	FROM current_expenses WHERE receipt_object_key IS NOT NULL AND deleted_at IS NULL
	UNION ALL
	-- The file of a bill can name more than one shared expense would, so only the household copy has it.
	SELECT 'cuenta', period || '/' || rule_key, NULL, invoice_name, invoice_type, invoice_size, invoice_key
	FROM selected_bills WHERE ?4 AND invoice_key IS NOT NULL
	ORDER BY 1, 2`;

// Share proofs stay with their original expense, even if the money moved elsewhere. Only
// the parties can see a transfer's own proof, including in the household archive. A transfer
// without allocations stands alone. Deleted expenses alone never authorize a file download.
const proofs = `SELECT p.id, p.expense_id AS gasto_id, p.share_id AS cuota_id,
	p.reimbursement_id AS transferencia_id, p.filename AS nombre, p.content_type AS formato,
	p.size_bytes AS bytes, p.uploaded_at AS subido, uploader.id AS subido_por,
	p.current_share_proof AS vigente_en_cuota, p.downloadable AS descargable, p.object_key
	FROM (
		SELECT f.*, e.household_id, shown.share_id IS NOT NULL AS current_share_proof,
			e.deleted_at IS NULL AND e.id IN (SELECT id FROM current_expenses) AS downloadable
		FROM selected_expenses e JOIN reimbursement_proofs f ON f.expense_id = e.id
		LEFT JOIN expense_share_payment_proofs shown
			ON shown.share_id = f.share_id AND shown.object_key = f.object_key
		UNION ALL
		SELECT f.*, r.household_id, NULL,
			NOT EXISTS (SELECT 1 FROM reimbursement_allocations t WHERE t.reimbursement_id = r.id)
			OR EXISTS (
				SELECT 1 FROM reimbursement_allocations t JOIN expenses e ON e.id = t.expense_id
				WHERE t.reimbursement_id = r.id AND e.household_id = r.household_id AND e.deleted_at IS NULL
			)
		FROM selected_transfers r JOIN reimbursement_proofs f ON f.reimbursement_id = r.id
		WHERE f.expense_id IS NULL AND ?3 IN (r.debtor_id, r.creditor_id)
	) p LEFT JOIN participants uploader
		ON uploader.household_id = p.household_id AND uploader.user_id = p.uploaded_by_user_id
	ORDER BY p.id`;

/** D1 runs the batch in one transaction, including the live role and membership check. */
export function readFinancialExport(actor: MemberActor, scope: ExportScope, db = getDatabase()) {
	return safeDbCall<FinancialExport | null>(async () => {
		if (actor.former) return null;
		const household = scope === "household";
		const context = `WITH actor AS (
			SELECT id, household_id FROM participants
			WHERE id = ?3 AND id = (${activeParticipantIdSql("?1", "?2", household)})
		), current_expenses AS (
			SELECT e.* FROM actor a JOIN expenses e ON e.household_id = a.household_id
			WHERE ?4 OR e.paid_by_participant_id = a.id
				OR EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.participant_id = a.id)
		), selected_transfers AS (
			SELECT r.* FROM actor a JOIN reimbursements r ON r.household_id = a.household_id
			WHERE ?4 OR a.id IN (r.debtor_id, r.creditor_id)
		), selected_charges AS (
			SELECT c.* FROM actor a JOIN departures d ON d.household_id = a.household_id
			JOIN departure_charges c ON c.departure_id = d.id
			WHERE ?4 OR a.id IN (d.participant_id, c.creditor_id) OR EXISTS (
				SELECT 1 FROM departure_charge_parts p WHERE p.charge_id = c.id AND p.participant_id = a.id
			)
		), selected_departures AS (
			SELECT d.* FROM actor a JOIN departures d ON d.household_id = a.household_id
			WHERE ?4 OR d.participant_id = a.id OR d.id IN (SELECT departure_id FROM selected_charges)
		), selected_expenses AS (
			SELECT * FROM current_expenses
			UNION ALL
			SELECT e.* FROM actor a JOIN expenses e ON e.household_id = a.household_id
			WHERE NOT ?4 AND e.id NOT IN (SELECT id FROM current_expenses)
			  AND (e.id IN (
			    SELECT t.expense_id FROM selected_transfers r
			    JOIN reimbursement_allocations t ON t.reimbursement_id = r.id
			  ) OR EXISTS (
			    SELECT 1 FROM expense_history h WHERE h.expense_id = e.id
			      AND h.action IN ('participant_removed', 'expense_updated')
			      AND a.id IN (json_extract(h.before_json, '$.participantId'), json_extract(h.before_json, '$.paidByParticipantId'))
			  ))
		), redirects AS (${activeRedirectsSql}), selected_shares AS (
			SELECT s.*, e.household_id, e.deleted_at, COALESCE(t.settled_minor, 0) AS settled_minor,
				s.reimbursed_minor - COALESCE(t.settled_minor, 0) AS cash_minor,
				COALESCE(r.redirected_minor, 0) AS redirected_minor,
				COALESCE(r.sent_minor, 0) AS sent_minor, COALESCE(r.received_minor, 0) AS received_minor
			FROM selected_expenses e JOIN expense_shares s ON s.expense_id = e.id
			LEFT JOIN expense_share_settlements t ON t.share_id = s.id
			LEFT JOIN redirects r ON r.share_id = s.id
		), selected_lines AS (
			SELECT l.* FROM actor a JOIN settlements t ON t.household_id = a.household_id
			JOIN settlement_lines l ON l.settlement_id = t.id
			WHERE ?4 OR a.id IN (l.debtor_id, l.creditor_id)
		), selected_settlements AS (
			SELECT t.* FROM actor a JOIN settlements t ON t.household_id = a.household_id
			WHERE ?4 OR COALESCE(t.reverses_id, t.id) IN (SELECT settlement_id FROM selected_lines)
		), selected_bills AS (
			SELECT b.* FROM actor a JOIN household_bills b ON b.household_id = a.household_id
			WHERE ?4 OR json_extract(b.snapshot, '$.responsibleId') = a.id
				OR b.expense_id IN (SELECT id FROM current_expenses)
				OR b.charge_id IN (SELECT id FROM selected_charges)
		)`;
		const statements = [receipts, proofs, ...Object.values(tables)].map((query) =>
			db
				.prepare(`${context} ${query}`)
				.bind(actor.householdId, actor.userId, actor.participantId, Number(household)),
		);
		const [files, history, ...results] = await db.batch<ExportRow>(statements);
		const data = Object.fromEntries(
			Object.keys(tables).map((name, i) => [name, results[i].results]),
		);
		if (!data.casa.length) return null;
		if (data.gastos.some((expense) => expense.moneda !== "CLP")) {
			throw new UnsupportedExportCurrency("Only CLP amounts can be included in this export.");
		}
		// The currency check covers every selected allocation, even released ones. Decode the
		// historical total here so neither the snapshot nor its serializers see the retry key.
		data.transferencias = data.transferencias.map(({ confirmationKey, ...row }) => ({
			...row,
			monto_original_clp:
				row.evidencia === "reconstructed_unverified"
					? confirmedBulkTransferAmount(
							typeof confirmationKey === "string" ? confirmationKey : null,
							Number(row.monto_clp),
						)
					: row.monto_clp,
		}));
		data.comprobantes = history.results;
		for (const row of data.salida_estados) row.contenido = portableStatement(row.contenido);
		if (!household) {
			filterPersonalPayments(data, actor.participantId);
			data.participantes = personalParticipants(data);
		}
		// Only file references carry storage keys. Keep proof history even without a download.
		data.comprobantes = data.comprobantes.map(({ object_key, ...proof }) => {
			if (proof.descargable) {
				files.results.push({
					tipo: proof.cuota_id === null ? "transferencia" : "cuota",
					referencia_id: proof.cuota_id ?? proof.transferencia_id,
					comprobante_id: proof.id,
					nombre: proof.nombre,
					formato: proof.formato,
					bytes: proof.bytes,
					object_key,
				});
			}
			return proof;
		});
		for (const row of data.resumen) {
			if (
				Object.values(row).some(
					(value) => typeof value === "number" && !Number.isSafeInteger(value),
				)
			) {
				throw new Error("Export totals exceed the safe integer range.");
			}
		}
		return { data, files: files.results, scope };
	});
}
