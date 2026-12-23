import "server-only";

import type { Result } from "ts-results";
import {
	calculateSettlementPlan,
	type SettlementObligation,
	type SettlementPlan,
} from "@/lib/settlement-plan";
import type { MemberActor } from "@/lib/types/actor";
import type { Participant } from "@/lib/types/participant";
import { participantNames } from "@/lib/util/participant-names";
import { getDatabase } from "./bindings";
import { activeMembershipSql } from "./membership-sql";
import { type DbError, safeDbCall } from "./safe-db-call";
import { paymentCreditsStatement } from "./transfer-history";
import { type Agreement, agreementsStatement } from "./settlements";

export interface SimulationDebt extends SettlementObligation {
	expenseName: string;
	expenseDate: string;
	currency: string;
}

export interface SettlementSimulation {
	agreements: Agreement[];
	names: Map<string, string>;
	debts: SimulationDebt[];
	credits: { creditorId: string; amountMinor: number }[];
	plan: SettlementPlan | null;
	problems: ("currency" | "creditor" | "membership")[];
}

type Member = Participant & { active: number; eligible: number; viewer: number };

/** Keep the complete set of debts. Omitting an ineligible share would change the net plan. */
export function getSettlementSimulation(
	actor: MemberActor,
	db: D1Database = getDatabase(),
): Promise<Result<SettlementSimulation | null, DbError>> {
	return safeDbCall(async () => {
		const [roster, pending, credit, agreements] = await db.batch([
			db
				.prepare(
					`SELECT p.id, p.name, p.slug, p.sort_order AS sortOrder, p.active,
				        (${activeMembershipSql("p")}) AS eligible,
				        (p.id = ?2 AND p.user_id = ?3) AS viewer
				 FROM participants p WHERE p.household_id = ?1 ORDER BY p.sort_order`,
				)
				.bind(actor.householdId, actor.participantId, actor.userId),
			db
				.prepare(
					`SELECT e.household_id AS householdId, e.id AS expenseId, e.name AS expenseName,
				        e.expense_date AS expenseDate, e.version AS expenseVersion, e.currency,
				        s.id AS shareId, s.participant_id AS debtorId, s.paid_to_participant_id AS creditorId,
				        s.remaining_minor AS remainingMinor,
				        (s.paid_to_participant_id IS NOT e.paid_by_participant_id
				         OR s.participant_id = e.paid_by_participant_id OR EXISTS (
				           SELECT 1 FROM reimbursement_allocations a JOIN reimbursements r ON r.id=a.reimbursement_id
				           WHERE a.share_id=s.id AND a.reversed_at IS NULL
				             AND (a.expense_id<>e.id OR r.household_id<>e.household_id
				               OR r.creditor_id<>s.paid_to_participant_id OR r.debtor_id<>s.participant_id)
				         )) AS conflict
				 FROM expense_shares s JOIN expenses e ON e.id=s.expense_id
				 WHERE e.household_id=? AND e.deleted_at IS NULL AND s.remaining_minor>0
				 ORDER BY e.expense_date, e.created_at, e.id, s.id`,
				)
				.bind(actor.householdId),
			paymentCreditsStatement(actor, db),
			agreementsStatement(db, actor),
		]);

		const members = roster.results as Member[];
		if (!members.some((person) => person.viewer && person.eligible)) return null;
		const eligible = new Set(members.filter((p) => p.eligible).map((p) => p.id));
		const names = participantNames(members.map((p) => ({ ...p, active: Boolean(p.active) })));
		const problems = new Set<SettlementSimulation["problems"][number]>();
		const debts = (pending.results as (SimulationDebt & { conflict: number })[]).map(
			({ conflict, ...debt }) => {
				if (debt.currency !== "CLP") problems.add("currency");
				if (conflict) problems.add("creditor");
				if (!eligible.has(debt.debtorId) || !eligible.has(debt.creditorId))
					problems.add("membership");
				return debt;
			},
		);
		// Applied credit already reduced remaining_minor. Only the sender sees their unused credit.
		const credits = (credit.results as { id: string; amountMinor: number }[]).map(
			({ id, amountMinor }) => ({ creditorId: id, amountMinor }),
		);
		return {
			agreements: agreements.results as Agreement[],
			names,
			debts,
			credits,
			problems: [...problems],
			plan: problems.size ? null : calculateSettlementPlan(debts),
		};
	});
}
