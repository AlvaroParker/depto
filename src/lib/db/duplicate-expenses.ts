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
type DuplicateProbe = z.infer<typeof DuplicateExpenseQuery>;

const merchantSql = foldSql("coalesce(e.merchant_name,e.name)");

// A fact only one of the two expenses records says nothing, so only known differences rule a match
// out. Takes the eight parameters of `probeBindings`.
const MATCHES_CTE = `
	WITH probe(rut,doc,folio,merchant,day,total,excluded,household) AS (VALUES (?1,?2,?3,?4,?5,?6,?7,?8)),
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
			 AND (p.merchant IS NULL OR e.merchant_name IS NULL OR ${merchantSql}=p.merchant OR e.merchant_rut=p.rut))
		)
	)`;

function probeBindings(householdId: string, input: DuplicateProbe) {
	const identity = normalizeReceiptIdentity(input);
	return [
		identity.merchantRut,
		identity.receiptType,
		identity.folio,
		identity.merchantName && foldText(identity.merchantName),
		input.expenseDate ?? null,
		input.amountMinor ?? null,
		input.excludeExpenseId ?? null,
		householdId,
	];
}

/** `acknowledgedIds` are matches someone already reviewed, so they are left out. */
export function findDuplicateExpenses(
	householdId: string,
	input: DuplicateProbe,
	database = getDatabase(),
	acknowledgedIds: string[] = [],
) {
	return safeDbCall(async () => {
		const candidates = await database
			.prepare(
				`${MATCHES_CTE}
			SELECT * FROM matches WHERE expenseId NOT IN (SELECT value FROM json_each(?9))
			ORDER BY CASE reason WHEN 'fiscal_identity' THEN 0 WHEN 'merchant_date_total' THEN 1 ELSE 2 END,expenseDate DESC,expenseId LIMIT 51
		`,
			)
			.bind(...probeBindings(householdId, input), JSON.stringify(acknowledgedIds))
			.all<z.infer<typeof DuplicateExpenseMatch>>();
		return { matches: candidates.results.slice(0, 50), truncated: candidates.results.length > 50 };
	});
}

/**
 * Aborts the transaction that creates an expense when a similar one exists that nobody reviewed.
 * Checking inside the transaction also catches one recorded while this request was on its way. The
 * invalid amount breaks the same constraint as the check for members who just left.
 */
export function prepareDuplicateGuard(
	householdId: string,
	input: DuplicateProbe,
	acknowledgedIds: string[],
	expenseId: string,
	database: D1Database,
): D1PreparedStatement {
	return database
		.prepare(
			`UPDATE expenses SET amount_minor = 0 WHERE id = ?7 AND EXISTS (
				${MATCHES_CTE}
				SELECT 1 FROM matches WHERE expenseId NOT IN (SELECT value FROM json_each(?9))
			)`,
		)
		.bind(
			...probeBindings(householdId, { ...input, excludeExpenseId: expenseId }),
			JSON.stringify(acknowledgedIds),
		);
}

/** Who paid and who recorded each expense, which is how people recognize a purchase. */
export async function findExpensePeople(
	householdId: string,
	expenseIds: string[],
	database: D1Database,
) {
	const rows = await database
		.prepare(
			`SELECT e.id, payer.name AS payerName, creator.name AS registeredByName
			 FROM expenses e
			 JOIN participants payer ON payer.id = e.paid_by_participant_id
			 LEFT JOIN participants creator
			   ON creator.household_id = e.household_id AND creator.user_id = e.created_by_user_id
			 WHERE e.household_id = ? AND e.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(householdId, JSON.stringify(expenseIds))
		.all<{ id: string; payerName: string; registeredByName: string | null }>();
	return new Map(rows.results.map((row) => [row.id, row]));
}
