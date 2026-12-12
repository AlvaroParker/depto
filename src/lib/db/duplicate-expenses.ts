import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { safeDbCall } from "./safe-db-call";
import { foldSql, foldText } from "./text-fold";
import { DEFAULT_CURRENCY } from "@/lib/const/currencies";
import { ExpenseDateSchema } from "@/lib/types/expense";
import { type AcknowledgedDuplicate, DuplicateReasonSchema } from "@/lib/types/expense-review";
import { normalizeReceiptIdentity, receiptIdentityFields } from "@/lib/types/receipt-identity";
import type { Participant } from "@/lib/types/participant";
import { participantNames } from "@/lib/util/participant-names";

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
	currency: z.string(),
	merchantName: z.string().nullable(),
	merchantRut: z.string().nullable(),
	receiptType: z.string().nullable(),
	folio: z.string().nullable(),
	reason: DuplicateReasonSchema,
	version: z.number(),
});
type DuplicateProbe = z.infer<typeof DuplicateExpenseQuery>;

const merchantSql = foldSql("coalesce(e.merchant_name,e.name)");

// A fact only one of the two expenses records says nothing, so only known differences rule a match
// out. The searched total is always in the default currency, and the same number in another one is
// not the same total. Takes the eight parameters of `probeBindings`.
const MATCHES_CTE = `
	WITH probe(rut,doc,folio,merchant,day,total,excluded,household) AS (VALUES (?1,?2,?3,?4,?5,?6,?7,?8)),
	matches AS (
		SELECT e.id AS expenseId,e.version,e.name,e.expense_date AS expenseDate,e.amount_minor AS amountMinor,e.currency,
			e.merchant_name AS merchantName,e.merchant_rut AS merchantRut,e.receipt_type AS receiptType,e.receipt_folio AS folio,
			CASE
				WHEN e.merchant_rut=p.rut AND e.receipt_type=p.doc AND e.receipt_folio=p.folio THEN 'fiscal_identity'
				WHEN (e.merchant_rut=p.rut OR ${merchantSql}=p.merchant) THEN 'merchant_date_total'
				ELSE 'date_total' END AS reason
		FROM expenses e CROSS JOIN probe p
		WHERE e.household_id = p.household AND e.deleted_at IS NULL AND e.id IS NOT p.excluded AND (
			(e.merchant_rut=p.rut AND e.receipt_type=p.doc AND e.receipt_folio=p.folio) OR
			(e.expense_date=p.day AND e.amount_minor=p.total AND e.currency='${DEFAULT_CURRENCY}'
			 AND (p.rut IS NULL OR e.merchant_rut IS NULL OR e.merchant_rut=p.rut)
			 AND (p.doc IS NULL OR e.receipt_type IS NULL OR e.receipt_type=p.doc)
			 AND (p.folio IS NULL OR e.receipt_folio IS NULL OR e.receipt_folio=p.folio)
			 AND (p.merchant IS NULL OR e.merchant_name IS NULL OR ${merchantSql}=p.merchant OR e.merchant_rut=p.rut))
		)
	)`;

// A match counts as reviewed only as it was shown. Editing it, or learning that it is the same
// receipt, makes it a different question. Takes the acknowledged matches as the ninth parameter.
const NOT_ACKNOWLEDGED = `NOT EXISTS (
	SELECT 1 FROM json_each(?9) seen
	WHERE json_extract(seen.value,'$.expenseId')=matches.expenseId
	  AND json_extract(seen.value,'$.version')=matches.version
	  AND json_extract(seen.value,'$.reason')=matches.reason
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

/** Leaves out the matches someone already reviewed. */
export function findDuplicateExpenses(
	householdId: string,
	input: DuplicateProbe,
	database = getDatabase(),
	acknowledged: AcknowledgedDuplicate[] = [],
) {
	return safeDbCall(async () => {
		const candidates = await database
			.prepare(
				`${MATCHES_CTE}
			SELECT * FROM matches WHERE ${NOT_ACKNOWLEDGED}
			ORDER BY CASE reason WHEN 'fiscal_identity' THEN 0 WHEN 'merchant_date_total' THEN 1 ELSE 2 END,expenseDate DESC,expenseId LIMIT 51
		`,
			)
			.bind(...probeBindings(householdId, input), JSON.stringify(acknowledged))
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
	acknowledged: AcknowledgedDuplicate[],
	expenseId: string,
	database: D1Database,
): D1PreparedStatement {
	return database
		.prepare(
			`UPDATE expenses SET amount_minor = 0 WHERE id = ?7 AND EXISTS (
				${MATCHES_CTE}
				SELECT 1 FROM matches WHERE ${NOT_ACKNOWLEDGED}
			)`,
		)
		.bind(
			...probeBindings(householdId, { ...input, excludeExpenseId: expenseId }),
			JSON.stringify(acknowledged),
		);
}

/** Only inspect matches after a confirmed rollback of the amount check, never a lost answer. */
export function rejectedByAmountCheck(cause: unknown): boolean {
	return /CHECK constraint failed: amount_minor\s*>\s*0/i.test(String(cause));
}

/** Resolve both roles against the same household roster, including namesakes outside this purchase. */
export async function findExpensePeople(
	householdId: string,
	expenseIds: string[],
	database: D1Database,
) {
	const rows = await database
		.prepare(
			`SELECT p.id, p.name, p.slug, p.sort_order AS sortOrder, p.active,
			        e.id AS expenseId, creator.id AS creatorId
			 FROM participants p
			 LEFT JOIN expenses e ON e.household_id = p.household_id AND e.paid_by_participant_id = p.id
			   AND e.id IN (SELECT value FROM json_each(?2))
			 LEFT JOIN participants creator ON creator.household_id = e.household_id
			   AND creator.user_id = e.created_by_user_id
			 WHERE p.household_id = ?1 ORDER BY p.sort_order, p.id`,
		)
		.bind(householdId, JSON.stringify(expenseIds))
		.all<Participant & { active: number; expenseId: string | null; creatorId: string | null }>();
	const names = participantNames(rows.results.map((row) => ({ ...row, active: row.active === 1 })));
	const people = new Map<string, { payerName: string; registeredByName: string | null }>();
	for (const { id, expenseId, creatorId } of rows.results) {
		if (!expenseId) continue;
		people.set(expenseId, {
			payerName: names.get(id)!,
			registeredByName: creatorId && creatorId !== id ? (names.get(creatorId) ?? null) : null,
		});
	}
	return people;
}
