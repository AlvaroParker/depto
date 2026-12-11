import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { foldSql } from "./text-fold";
import { createId } from "@/lib/util/ids";

const month = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[012])$/, "Usa el formato YYYY-MM.");
const optionalName = z.string().trim().min(1).max(150).optional();
export const ExpectationInput = z.object({
	id: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.describe("Identificador estable de la regla. Reutilízalo para reemplazar su configuración."),
	label: z.string().trim().min(1).max(120),
	startMonth: month,
	endMonth: month.optional(),
	intervalMonths: z.number().int().min(1).max(60).default(1),
	dueDay: z.number().int().min(1).max(31).optional(),
	expectedAmountMinor: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe("Importe de referencia. Las facturas pueden variar de un mes a otro."),
	kindId: optionalName,
	merchantName: optionalName,
	expenseName: optionalName,
	paidByParticipantId: optionalName,
	enabled: z.boolean().default(true),
});
export const ExpectedExpenseQuery = z.object({
	month,
	page: z.number().int().min(1).max(100000).default(1),
	pageSize: z.number().int().min(1).max(100).default(25),
});
export const ExpectedExpenseSchema = z.object({
	id: z.string(),
	label: z.string(),
	dueDate: z.string().nullable(),
	expectedAmountMinor: z.number().nullable(),
	status: z.enum(["missing", "recorded", "ambiguous"]),
	matchCount: z.number(),
	matches: z.array(
		z.object({
			expenseId: z.string(),
			name: z.string(),
			expenseDate: z.string(),
			amountMinor: z.number(),
			matchingRuleCount: z.number(),
		}),
	),
});

/**
 * Creates or replaces a rule by its caller-chosen ID within one household. The stored primary key
 * is opaque, so two households can use the same rule ID without touching each other's rules.
 */
export function configureExpectation(
	householdId: string,
	input: z.infer<typeof ExpectationInput>,
	userId: string,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const row = await db
			.prepare(
				`INSERT INTO expense_expectations
			(id,rule_key,household_id,label,start_month,end_month,interval_months,due_day,expected_amount_minor,kind_id,merchant_name,expense_name,payer_id,enabled,updated_by_user_id,updated_at)
			SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (? IS NULL OR EXISTS(SELECT 1 FROM expense_kinds WHERE id=? AND household_id=?))
			AND (? IS NULL OR EXISTS(SELECT 1 FROM participants WHERE id=? AND household_id=?))
			AND EXISTS (${activeParticipantIdSql("?3", "?15")})
			ON CONFLICT(household_id, rule_key) DO UPDATE SET label=excluded.label,start_month=excluded.start_month,end_month=excluded.end_month,
			interval_months=excluded.interval_months,due_day=excluded.due_day,expected_amount_minor=excluded.expected_amount_minor,
			kind_id=excluded.kind_id,merchant_name=excluded.merchant_name,expense_name=excluded.expense_name,payer_id=excluded.payer_id,
			enabled=excluded.enabled,updated_by_user_id=excluded.updated_by_user_id,updated_at=excluded.updated_at RETURNING rule_key AS id`,
			)
			.bind(
				createId(),
				input.id,
				householdId,
				input.label,
				input.startMonth,
				input.endMonth ?? null,
				input.intervalMonths,
				input.dueDay ?? null,
				input.expectedAmountMinor ?? null,
				input.kindId ?? null,
				input.merchantName ?? null,
				input.expenseName ?? null,
				input.paidByParticipantId ?? null,
				Number(input.enabled),
				userId,
				new Date().toISOString(),
				input.kindId ?? null,
				input.kindId ?? null,
				householdId,
				input.paidByParticipantId ?? null,
				input.paidByParticipantId ?? null,
				householdId,
			)
			.first<{ id: string }>();
		return row?.id ?? null;
	});
}

interface MatchRow {
	id: string;
	label: string;
	due_day: number | null;
	expected_amount_minor: number | null;
	matchCount: number;
	expenseId: string | null;
	name: string;
	expenseDate: string;
	amountMinor: number;
	matchingRuleCount: number;
}

export function listExpectedExpenses(
	householdId: string,
	input: z.infer<typeof ExpectedExpenseQuery>,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const first = input.month + "-01";
		const [year, monthNumber] = input.month.split("-").map(Number);
		const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
		const due = `WITH due AS (
			SELECT rule_key AS id,label,due_day,expected_amount_minor,kind_id,payer_id,merchant_name,expense_name
			FROM expense_expectations WHERE household_id=?6 AND enabled=1 AND start_month<=?1 AND (end_month IS NULL OR end_month>=?1)
			AND ((?2 - (CAST(substr(start_month,1,4) AS INTEGER)*12 + CAST(substr(start_month,6,2) AS INTEGER))) % interval_months)=0
		)`;
		const monthIndex = year * 12 + monthNumber;
		const [count, rows] = await db.batch([
			db
				.prepare(due + " SELECT COUNT(*) AS total FROM due")
				.bind(input.month, monthIndex, null, null, null, householdId),
			db
				.prepare(
					`${due}, ranked AS (
				SELECT r.id,r.label,r.due_day,r.expected_amount_minor,e.id AS expenseId,e.name,e.expense_date AS expenseDate,e.amount_minor AS amountMinor,
					COUNT(e.id) OVER (PARTITION BY r.id) AS matchCount,COUNT(e.id) OVER (PARTITION BY e.id) AS matchingRuleCount,
					ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY e.expense_date,e.id) AS candidate
				FROM due r LEFT JOIN expenses e ON e.household_id=?6 AND e.deleted_at IS NULL AND e.expense_date>=?3 AND e.expense_date<date(?3,'+1 month')
				AND (r.kind_id IS NULL OR r.kind_id=e.kind_id) AND (r.payer_id IS NULL OR r.payer_id=e.paid_by_participant_id)
				AND (r.merchant_name IS NULL OR ${foldSql("r.merchant_name")}=${foldSql("e.merchant_name")})
				AND (r.expense_name IS NULL OR ${foldSql("r.expense_name")}=${foldSql("e.name")})
			)
			SELECT * FROM ranked WHERE candidate<=10 AND id IN (SELECT id FROM due ORDER BY label,id LIMIT ?4 OFFSET ?5) ORDER BY label,id,candidate`,
				)
				.bind(
					input.month,
					monthIndex,
					first,
					input.pageSize,
					(input.page - 1) * input.pageSize,
					householdId,
				),
		]);
		const grouped = new Map<string, z.infer<typeof ExpectedExpenseSchema>>();
		for (const row of rows.results as MatchRow[]) {
			let expectation = grouped.get(row.id);
			if (!expectation) {
				const day = row.due_day ? Math.min(row.due_day, lastDay) : null;
				expectation = {
					id: row.id,
					label: row.label,
					dueDate: day ? input.month + "-" + String(day).padStart(2, "0") : null,
					expectedAmountMinor: row.expected_amount_minor,
					matchCount: row.matchCount,
					status:
						row.matchCount === 0
							? "missing"
							: row.matchCount === 1 && row.matchingRuleCount === 1
								? "recorded"
								: "ambiguous",
					matches: [],
				};
				grouped.set(row.id, expectation);
			}
			if (row.expenseId)
				expectation.matches.push({
					expenseId: row.expenseId,
					name: row.name,
					expenseDate: row.expenseDate,
					amountMinor: row.amountMinor,
					matchingRuleCount: row.matchingRuleCount,
				});
		}
		return {
			expectations: [...grouped.values()],
			month: input.month,
			page: input.page,
			pageSize: input.pageSize,
			total: (count.results[0] as { total: number }).total,
		};
	});
}
