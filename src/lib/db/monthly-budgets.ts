import "server-only";
import { getDatabase } from "./bindings";
import { budgetBills } from "./household-bills";
import { activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { foldText } from "./text-fold";
import type { MemberActor } from "@/lib/types/actor";
import { santiagoDate, type MonthlyBill } from "@/lib/types/household-bills";
import {
	BudgetReport,
	type BudgetChange,
	type BudgetQuery,
	type BudgetCategory,
} from "@/lib/types/monthly-budgets";
import { createId } from "@/lib/util/ids";
import { checkedTotal } from "@/lib/util/spending-insights";

/** Every operation checks the live role, household, owner and category inside the write. */
export function changeMonthlyBudget(actor: MemberActor, change: BudgetChange, db = getDatabase()) {
	return safeDbCall(async () => {
		const { householdId, participantId, userId } = actor;
		const { month, scope, kindId, revision, amountMinor } = change;
		const shared = scope === "household";
		const params = [
			householdId,
			month,
			kindId,
			shared ? null : participantId,
			userId,
			participantId,
		];
		const authorized = `?6 = (${activeParticipantIdSql("?1", "?5", shared)})
			AND EXISTS (SELECT 1 FROM expense_kinds WHERE household_id=?1 AND id=?3)`;
		const target = `household_id=?1 AND period=?2 AND kind_id=?3 AND owner_id IS ?4
			AND revision=?7 AND ${authorized}`;
		const values = [amountMinor, createId(), new Date().toISOString()];
		const statement =
			revision === null
				? db
						.prepare(
							`INSERT INTO monthly_budgets
				(household_id,period,kind_id,owner_id,updated_by,amount_minor,revision,updated_at)
				SELECT ?1,?2,?3,?4,?5,?7,?8,?9 WHERE ${authorized}
				ON CONFLICT DO NOTHING`,
						)
						.bind(...params, ...values)
				: amountMinor === null
					? db.prepare(`DELETE FROM monthly_budgets WHERE ${target}`).bind(...params, revision)
					: db
							.prepare(
								`UPDATE monthly_budgets SET amount_minor=?8,revision=?9,updated_at=?10,updated_by=?5
					WHERE ${target}`,
							)
							.bind(...params, revision, ...values);
		return (await statement.run()).meta.changes === 1;
	});
}

type Limit = Pick<BudgetCategory, "kindId" | "name" | "limitMinor" | "revision">;
type Commitment = BudgetReport["commitments"][number];
interface RuleState {
	id: string;
	allocated: number;
	revision: string | null;
	version: number | null;
}
interface Spending {
	kindId: string;
	name: string;
	merchant: string | null;
	payer: string;
	linked: number;
	amount: number;
	currency: string;
}

function matches(
	row: Spending,
	{ kindId, merchantName, expenseName, paidByParticipantId }: MonthlyBill["criteria"],
) {
	return (
		!row.linked &&
		(!kindId || kindId === row.kindId) &&
		(!paidByParticipantId || paidByParticipantId === row.payer) &&
		(!expenseName || foldText(expenseName) === foldText(row.name)) &&
		(!merchantName || foldText(merchantName) === foldText(row.merchant ?? ""))
	);
}

function summarize(expenses: Spending[], commitments: Commitment[], personal: boolean) {
	const actualMinor = checkedTotal(expenses.map((e) => e.amount));
	const additionalMinor = checkedTotal(commitments.map((c) => c.additionalMinor ?? 0));
	const expected = commitments.map((c) => (personal ? c.expectedShareMinor : c.expectedMinor));
	return {
		actualMinor,
		additionalMinor,
		projectedMinor: checkedTotal([actualMinor, additionalMinor]),
		expectedMinor: expected.every((n) => n !== null) ? checkedTotal(expected) : null,
		incomplete: commitments.some((c) => c.projection === "review" || c.projection === "unknown"),
	};
}

export function getMonthlyBudget(
	actor: MemberActor,
	query: BudgetQuery,
	db = getDatabase(),
	now = new Date(),
) {
	return safeDbCall(async () => {
		const { householdId, participantId, userId } = actor;
		const { month, scope } = query;
		const personal = scope === "personal";
		const today = santiagoDate(now);
		const historical = month < today.slice(0, 7);
		const authorized = await db
			.prepare(activeParticipantIdSql("?1", "?2"))
			.bind(householdId, userId)
			.first("id");
		if (authorized !== participantId) return null;
		const bills = await budgetBills(householdId, month, db);
		const [limits, spending, rules] = await db.batch([
			db
				.prepare(
					`SELECT k.id AS kindId,k.name,b.amount_minor AS limitMinor,b.revision
				FROM expense_kinds k LEFT JOIN monthly_budgets b
				ON b.household_id=k.household_id AND b.kind_id=k.id AND b.period=?2 AND b.owner_id IS ?3
				WHERE k.household_id=?1 ORDER BY k.sort_order`,
				)
				.bind(householdId, month, personal ? participantId : null),
			db
				.prepare(
					`SELECT e.kind_id AS kindId,e.name,e.merchant_name AS merchant,
				e.paid_by_participant_id AS payer,b.rule_key IS NOT NULL AS linked,e.currency,
				${personal ? "COALESCE(s.share_amount_minor,0)" : "e.amount_minor"} AS amount
				FROM expenses e LEFT JOIN expense_shares s ON s.expense_id=e.id AND s.participant_id=?3
				LEFT JOIN household_bills b ON b.household_id=e.household_id AND b.expense_id=e.id
				WHERE e.household_id=?1 AND e.deleted_at IS NULL AND e.expense_date BETWEEN ?2||'-01' AND ?2||'-31'`,
				)
				.bind(householdId, month, participantId),
			// The inbox suggests all current members for legacy rules without a configured split.
			db
				.prepare(
					`SELECT r.rule_key AS id,r.allocation_json IS NOT NULL AS allocated,
				b.revision,e.version FROM expense_expectations r
				LEFT JOIN household_bills b ON b.household_id=r.household_id AND b.rule_key=r.rule_key AND b.period=?2
				LEFT JOIN expenses e ON e.household_id=b.household_id AND e.id=b.expense_id AND e.deleted_at IS NULL
				WHERE r.household_id=?1`,
				)
				.bind(householdId, month),
		]);
		const recorded = spending.results as Spending[];
		const otherCurrencyCount = recorded.filter((e) => e.currency !== "CLP" && e.amount).length;
		// Never add another currency as pesos. The purchase can still be the one a bill is waiting for.
		const expenses = recorded.map((e) => (e.currency === "CLP" ? e : { ...e, amount: 0 }));
		const ruleState = new Map((rules.results as RuleState[]).map((row) => [row.id, row]));
		const commitments = bills.map((bill): Commitment => {
			const state = ruleState.get(bill.ruleId);
			// A link or deletion between the two reads could double-count a bill.
			if (
				!state ||
				(state.revision && state.revision !== bill.revision) ||
				state.version !== (bill.expense?.version ?? null)
			)
				throw new Error("Bill changed during budget read.");
			function share(proposal: MonthlyBill["proposal"]) {
				if (
					proposal.amountMinor === null ||
					(!state?.allocated && !bill.division) ||
					proposal.problem
				)
					return null;
				return (
					proposal.shares.find((p) => p.participantId === participantId)?.shareAmountMinor ?? 0
				);
			}
			const amount = bill.actualAmountMinor ?? bill.expectedAmountMinor;
			const estimatedShareMinor = share(bill.proposal);
			const addition = personal ? estimatedShareMinor : amount;
			const possibleMatches = bill.expense
				? 0
				: expenses.filter((e) => matches(e, bill.criteria)).length;
			const projection = bill.expense
				? "linked"
				: historical
					? "historical"
					: possibleMatches
						? "review"
						: addition === null
							? "unknown"
							: "included";
			return {
				label: bill.label,
				kindId: bill.criteria.kindId ?? null,
				dueDate: bill.dueDate,
				paidOn: bill.paidOn,
				expectedMinor: bill.expectedAmountMinor,
				expectedShareMinor: share(bill.expectedProposal),
				invoiceMinor: bill.actualAmountMinor,
				estimatedShareMinor,
				expenseDate: bill.expense?.expenseDate ?? null,
				expenseChanged: bill.expense?.changed ?? false,
				deleted: bill.deletedExpenseId !== null,
				possibleMatches,
				projection,
				additionalMinor: projection === "included" ? addition : null,
			};
		});
		const categories = (limits.results as Limit[]).map((limit) => {
			const totals = summarize(
				expenses.filter((e) => e.kindId === limit.kindId),
				commitments.filter((c) => c.kindId === limit.kindId),
				personal,
			);
			return {
				...limit,
				...totals,
				remainingMinor: limit.limitMinor === null ? null : limit.limitMinor - totals.actualMinor,
			};
		});
		return BudgetReport.parse({
			month,
			scope,
			today,
			historical,
			currency: "CLP",
			otherCurrencyCount,
			categories,
			commitments,
			totals: summarize(expenses, commitments, personal),
		});
	});
}
