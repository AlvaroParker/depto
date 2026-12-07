import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { foldSql, foldText } from "./text-fold";
import { ExpenseDateSchema } from "@/lib/types/expense";
import { normalizeReceiptIdentity, receiptIdentityFields } from "@/lib/types/receipt-identity";

export const DuplicateExpenseQuery = z.object({
	...receiptIdentityFields,
	expenseDate: ExpenseDateSchema.optional(),
	amountMinor: z.number().int().positive().optional(),
	excludeExpenseId: z.string().min(1).optional(),
});
export const DuplicateExpenseMatch = z.object({
	expenseId: z.string(),
	name: z.string(),
	expenseDate: z.string(),
	amountMinor: z.number(),
	merchantName: z.string().nullable(),
	merchantRut: z.string().nullable(),
	receiptType: z.string().nullable(),
	folio: z.string().nullable(),
	reason: z.enum(["fiscal_identity", "merchant_date_total", "date_total"]),
});
const merchantSql = foldSql("coalesce(e.merchant_name,e.name)");

export function findDuplicateExpenses(
	householdId: string,
	input: z.infer<typeof DuplicateExpenseQuery>,
	database = getDatabase(),
) {
	return safeDbCall(async () => {
		const identity = normalizeReceiptIdentity(input);
		const candidates = await database
			.prepare(
				`
			WITH probe(rut,doc,folio,merchant,day,total,excluded,household) AS (VALUES (?,?,?,?,?,?,?,?)),
			matches AS (
				SELECT e.id AS expenseId,e.name,e.expense_date AS expenseDate,e.amount_minor AS amountMinor,
					e.merchant_name AS merchantName,e.merchant_rut AS merchantRut,e.receipt_type AS receiptType,e.receipt_folio AS folio,
					CASE
						WHEN e.merchant_rut=p.rut AND e.receipt_type=p.doc AND e.receipt_folio=p.folio THEN 'fiscal_identity'
						WHEN (e.merchant_rut=p.rut OR ${merchantSql}=p.merchant) THEN 'merchant_date_total'
						ELSE 'date_total' END AS reason
				FROM expenses e CROSS JOIN probe p
				WHERE e.household_id = p.household AND e.deleted_at IS NULL AND e.id IS NOT p.excluded AND (
					(e.merchant_rut=p.rut AND e.receipt_type=p.doc AND e.receipt_folio=p.folio) OR
					(e.expense_date=p.day AND e.amount_minor=p.total
					 AND (p.rut IS NULL OR e.merchant_rut IS NULL OR e.merchant_rut=p.rut)
					 AND (p.doc IS NULL OR e.receipt_type IS NULL OR e.receipt_type=p.doc)
					 AND (p.folio IS NULL OR e.receipt_folio IS NULL OR e.receipt_folio=p.folio)
					 AND (p.merchant IS NULL OR ${merchantSql}=p.merchant OR e.merchant_rut=p.rut))
				)
			)
			SELECT * FROM matches ORDER BY CASE reason WHEN 'fiscal_identity' THEN 0 WHEN 'merchant_date_total' THEN 1 ELSE 2 END,expenseDate DESC,expenseId LIMIT 51
		`,
			)
			.bind(
				identity.merchantRut,
				identity.receiptType,
				identity.folio,
				identity.merchantName && foldText(identity.merchantName),
				input.expenseDate ?? null,
				input.amountMinor ?? null,
				input.excludeExpenseId ?? null,
				householdId,
			)
			.all<z.infer<typeof DuplicateExpenseMatch>>();
		return { matches: candidates.results.slice(0, 50), truncated: candidates.results.length > 50 };
	});
}
