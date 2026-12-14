import "server-only";

import { getDatabase } from "@/lib/db/bindings";
import { activeParticipantIdSql } from "@/lib/db/membership-sql";
import { CLP_CONFIRMATION_KEY } from "@/lib/db/payment-currency";
import { safeDbCall } from "@/lib/db/safe-db-call";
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
const visibleBulkPayment = `s.bulk_payment_id IS NOT NULL AND ${visiblePayment}`;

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

// A shared purchase can contain payments between other people. Proof events identify only
// the share, so resolve both current and replaced shares before exposing their filenames.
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
		if (!action.startsWith("proof_") && !action.startsWith("reimbursement_")) return true;
		const detail = JSON.parse(String(row.despues ?? row.antes));
		return action.startsWith("proof_")
			? shares.has(detail?.shareId)
			: transfers.has(detail?.reimbursementId);
	});
	// A share settled by multiple transfers can have a proof without a transfer ID.
	data.comprobantes = data.comprobantes.filter(
		(row) =>
			(row.cuota_id === null || shares.has(String(row.cuota_id))) &&
			(row.transferencia_id === null || transfers.has(row.transferencia_id)),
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
	for (const row of data.comprobantes) ids.add(row.subido_por);
	for (const row of data.reglas) ids.add(row.pagador_id);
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
		COALESCE(SUM(m.debe), 0) AS por_pagar_clp, COALESCE(SUM(m.cobra), 0) AS por_cobrar_clp
		FROM actor a JOIN participants p ON p.household_id = a.household_id
		LEFT JOIN (
			SELECT paid_by_participant_id AS id, 0 AS consumo, amount_minor AS anticipo,
				0 AS enviado, 0 AS recibido, 0 AS debe, 0 AS cobra
			FROM selected_expenses WHERE deleted_at IS NULL
			UNION ALL
			SELECT s.participant_id, s.share_amount_minor, 0, s.reimbursed_minor, 0, s.remaining_minor, 0
			FROM selected_expenses e JOIN expense_shares s ON s.expense_id = e.id WHERE e.deleted_at IS NULL
			UNION ALL
			SELECT s.paid_to_participant_id, 0, 0, 0, s.reimbursed_minor, 0, s.remaining_minor
			FROM selected_expenses e JOIN expense_shares s ON s.expense_id = e.id WHERE e.deleted_at IS NULL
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
	cuotas: `SELECT s.id, s.expense_id AS gasto_id, e.deleted_at AS gasto_eliminado, s.participant_id AS participante_id,
		s.share_amount_minor AS monto_clp, s.paid_to_participant_id AS acreedor_id,
		CASE WHEN ${visiblePayment} THEN s.status END AS estado,
		CASE WHEN ${visiblePayment} THEN s.paid_at END AS pagado,
		CASE WHEN ${visiblePayment} THEN s.reimbursed_minor END AS reembolsado_clp,
		CASE WHEN ${visiblePayment} THEN s.remaining_minor END AS pendiente_clp,
		CASE WHEN ${visiblePayment} THEN marker.id END AS marcada_por,
		CASE WHEN ${visibleBulkPayment} THEN
			DENSE_RANK() OVER (ORDER BY CASE WHEN ${visibleBulkPayment} THEN s.bulk_payment_id END)
		END AS pago_grupal_id,
		CASE WHEN ${visibleBulkPayment} THEN COALESCE(s.bulk_paid_minor, s.share_amount_minor) END AS pago_grupal_clp
		FROM selected_expenses e JOIN expense_shares s ON s.expense_id = e.id
		LEFT JOIN participants marker ON marker.household_id = e.household_id AND marker.user_id = s.marked_by_user_id
		ORDER BY e.id, s.id`,
	transferencias: `SELECT r.id, r.debtor_id AS deudor_id, r.creditor_id AS acreedor_id,
		r.amount_minor AS monto_clp, r.created_at AS fecha, r.paid_on AS fecha_pago,
		r.source AS origen, r.evidence AS evidencia, recorder.id AS registrada_por,
		t.applied_minor AS aplicado_clp, t.held_minor AS retenido_clp, t.unapplied_minor AS sin_aplicar_clp,
		r.voided_at AS anulada, voider.id AS anulada_por,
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
	historial: `SELECT h.id, h.expense_id AS gasto_id, p.id AS autor_id, h.occurred_at AS fecha,
		h.action AS accion, h.before_json AS antes, h.after_json AS despues
		FROM selected_expenses e JOIN expense_history h ON h.expense_id = e.id
		LEFT JOIN participants p ON p.user_id = h.actor_user_id AND p.household_id = e.household_id
		ORDER BY h.id`,
	reglas: `SELECT r.rule_key AS id, r.label AS nombre, r.start_month AS desde,
		r.end_month AS hasta, r.interval_months AS cada_meses, r.due_day AS dia_vencimiento,
		r.expected_amount_minor AS monto_estimado_clp, r.kind_id AS categoria_id,
		r.merchant_name AS comercio, r.expense_name AS gasto, r.payer_id AS pagador_id,
		r.enabled AS activa
		FROM actor a JOIN expense_expectations r ON r.household_id = a.household_id
		WHERE ?4 OR r.payer_id IS NULL OR r.payer_id = a.id ORDER BY r.rule_key`,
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
	ORDER BY id`;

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
