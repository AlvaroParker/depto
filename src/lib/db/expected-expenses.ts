import "server-only";
import { z } from "zod";
import { getDatabase } from "./bindings";
import { activeMembershipSql, activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { foldSql } from "./text-fold";
import { createId } from "@/lib/util/ids";
import { BillMonth as month, type BillRule, ExpectationInput } from "@/lib/types/household-bills";

export { ExpectationInput };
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
	input: z.infer<typeof ExpectationInput> | BillRule,
	userId: string,
	db = getDatabase(),
) {
	// A web-managed rule stores its split and can only be changed by a current admin.
	// The legacy tool receives the narrower ExpectationInput and cannot overwrite these rules.
	const bill = "participantIds" in input ? input : null;
	return safeDbCall(async () => {
		const row = await db
			.prepare(
				`INSERT INTO expense_expectations
			(id,rule_key,household_id,label,start_month,end_month,interval_months,due_day,expected_amount_minor,kind_id,merchant_name,expense_name,payer_id,enabled,updated_by_user_id,updated_at,
			 provider_id,responsible_id,allocation_json)
			SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
			WHERE (?10 IS NULL OR EXISTS(SELECT 1 FROM expense_kinds WHERE id=?10 AND household_id=?3))
			AND (?13 IS NULL OR EXISTS(SELECT 1 FROM participants WHERE id=?13 AND household_id=?3 AND active=1)
				OR (?14=0 AND ?19 IS NULL AND EXISTS (
					SELECT 1 FROM expense_expectations WHERE household_id=?3 AND rule_key=?2
					AND allocation_json IS NULL AND payer_id=?13)))
			AND EXISTS (${activeParticipantIdSql("?3", "?15", Boolean(bill))})
			AND (?17 IS NULL OR EXISTS(SELECT 1 FROM household_information_items WHERE id=?17 AND household_id=?3 AND archived_at IS NULL))
			AND (?18 IS NULL OR EXISTS(SELECT 1 FROM participants p WHERE p.id=?18 AND p.household_id=?3 AND ${activeMembershipSql("p")}))
			AND NOT EXISTS(SELECT 1 FROM json_each(?19) a WHERE NOT EXISTS (
				SELECT 1 FROM participants p WHERE p.id=a.value AND p.household_id=?3 AND ${activeMembershipSql("p")}))
			AND (?20 IS NULL OR EXISTS(SELECT 1 FROM expense_expectations WHERE rule_key=?2 AND household_id=?3 AND updated_at=?20))
			ON CONFLICT(household_id, rule_key) DO UPDATE SET label=excluded.label,start_month=excluded.start_month,end_month=excluded.end_month,
			interval_months=excluded.interval_months,due_day=excluded.due_day,expected_amount_minor=excluded.expected_amount_minor,
			kind_id=excluded.kind_id,merchant_name=excluded.merchant_name,expense_name=excluded.expense_name,payer_id=excluded.payer_id,
			enabled=excluded.enabled,updated_by_user_id=excluded.updated_by_user_id,updated_at=excluded.updated_at,
			provider_id=excluded.provider_id,responsible_id=excluded.responsible_id,allocation_json=excluded.allocation_json
			WHERE (excluded.allocation_json IS NULL AND expense_expectations.allocation_json IS NULL)
			   OR (excluded.allocation_json IS NOT NULL AND expense_expectations.updated_at=?20)
			RETURNING rule_key AS id`,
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
				bill?.providerId ?? null,
				bill?.responsibleId ?? null,
				bill ? JSON.stringify(bill.participantIds) : null,
				bill?.updatedAt ?? null,
			)
			.first<{ id: string }>();
		return row?.id ?? null;
	});
}

export function expectedDueDate(month: string, dueDay: number | null) {
	if (!dueDay) return null;
	const [year, monthNumber] = month.split("-").map(Number);
	const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
	return month + "-" + String(Math.min(dueDay, lastDay)).padStart(2, "0");
}

export const dueRuleSql = `enabled=1 AND start_month<=?1 AND (end_month IS NULL OR end_month>=?1)
	AND ((?2 - (CAST(substr(start_month,1,4) AS INTEGER)*12 + CAST(substr(start_month,6,2) AS INTEGER))) % interval_months)=0`;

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
		const due = `WITH due AS (
			SELECT rule_key AS id,label,due_day,expected_amount_minor,kind_id,payer_id,merchant_name,expense_name
			FROM expense_expectations WHERE household_id=?6 AND ${dueRuleSql}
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
				expectation = {
					id: row.id,
					label: row.label,
					dueDate: expectedDueDate(input.month, row.due_day),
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
