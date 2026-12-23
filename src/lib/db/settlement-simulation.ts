import "server-only";

import type { Result } from "ts-results";
import {
	calculateSettlementPlan,
	type SettlementObligation,
	type SettlementPath,
	type SettlementPlan,
	type SuggestedTransfer,
} from "@/lib/settlement-plan";
import type { MemberActor } from "@/lib/types/actor";
import type { Participant } from "@/lib/types/participant";
import { participantNames } from "@/lib/util/participant-names";
import { getDatabase } from "./bindings";
import { activeMembershipSql } from "./membership-sql";
import { type DbError, safeDbCall } from "./safe-db-call";
import { paymentCreditsStatement } from "./transfer-history";
import { type Agreement, agreementsStatement } from "./settlements";
import { sha256Base64Url } from "@/lib/oauth/crypto";

export interface SimulationDebt extends SettlementObligation {
	expenseName: string;
	expenseDate: string;
	currency: string;
}

export interface SettlementSimulation {
	agreements: Agreement[];
	memberSince: Map<string, string | null>;
	names: Map<string, string>;
	debts: SimulationDebt[];
	credits: { creditorId: string; amountMinor: number }[];
	plan:
		| (Pick<SettlementPlan, "obligations"> & {
				offsets: SettlementOffer[];
				transfers: (Omit<SuggestedTransfer, "paths"> & { paths: SettlementOffer[] })[];
		  })
		| null;
	problems: ("currency" | "creditor" | "membership")[];
}

type Member = Participant & {
	active: number;
	eligible: number;
	viewer: number;
	joinedAt: string | null;
};
export interface SettlementOffer extends SettlementPath {
	token?: string;
	blocked?: "unverified" | "open" | "later";
	agreementId?: string;
}

// Changes to a single share also change the version of its entire expense.
// Reuse this check at insertion so a second proposer cannot race the review.
export const openAgreementExpenses = `SELECT a.household_id AS householdId, l.expense_id AS expenseId FROM settlements a
	JOIN settlement_lines l ON l.settlement_id=a.id
	WHERE a.applied_at IS NULL AND a.closed_at IS NULL`;

/** Keep the complete set of debts. Omitting an ineligible share would change the net plan. */
export function getSettlementSimulation(
	actor: MemberActor,
	db: D1Database = getDatabase(),
): Promise<Result<SettlementSimulation | null, DbError>> {
	return safeDbCall(async () => {
		const [roster, pending, credit, agreements, reserved] = await db.batch([
			db
				.prepare(
					`SELECT p.id, p.name, p.slug, p.sort_order AS sortOrder, p.active, p.joined_at AS joinedAt,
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
				        (SELECT c.uncovered_minor FROM expense_share_coverage c WHERE c.share_id=s.id) AS uncovered,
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
			db.prepare(`${openAgreementExpenses} AND a.household_id=?`).bind(actor.householdId),
		]);

		const members = roster.results as Member[];
		if (!members.some((person) => person.viewer && person.eligible)) return null;
		const eligible = new Map(members.filter((p) => p.eligible).map((p) => [p.id, p.joinedAt]));
		const names = participantNames(members.map((p) => ({ ...p, active: Boolean(p.active) })));
		const problems = new Set<SettlementSimulation["problems"][number]>();
		const unverified = new Set<string>();
		const debts = (
			pending.results as (SimulationDebt & { conflict: number; uncovered: number })[]
		).map(({ conflict, uncovered, ...debt }) => {
			if (uncovered !== 0) unverified.add(debt.shareId);
			if (debt.currency !== "CLP") problems.add("currency");
			if (conflict) problems.add("creditor");
			if (!eligible.has(debt.debtorId) || !eligible.has(debt.creditorId))
				problems.add("membership");
			return debt;
		});
		// Applied credit already reduced remaining_minor. Only the sender sees their unused credit.
		const credits = (credit.results as { id: string; amountMinor: number }[]).map(
			({ id, amountMinor }) => ({ creditorId: id, amountMinor }),
		);
		const history = agreements.results as Agreement[];
		const busy = new Set((reserved.results as { expenseId: string }[]).map((row) => row.expenseId));
		const scheduled = new Set<string>();
		const plan = problems.size ? null : calculateSettlementPlan(debts);
		const byId = new Map(debts.map((d) => [d.shareId, d]));
		const open = new Map(
			history
				.filter((a) => !a.closedAt && !a.appliedAt && !a.blocker)
				.map((a) => [a.requestHash, a.id]),
		);
		async function offer(
			path: SettlementPath,
			kind: "offset" | "redirect",
		): Promise<SettlementOffer> {
			if (!path.requiredAgreementParticipantIds.includes(actor.participantId)) return path;
			if (kind === "redirect" && byId.get(path.shareIds[0])?.debtorId !== actor.participantId)
				return path;
			if (path.shareIds.some((id) => unverified.has(id))) return { ...path, blocked: "unverified" };
			const expenses = path.shareIds.map((id) => byId.get(id)!.expenseId);
			const occupied = expenses.some((id) => busy.has(id));
			if (kind === "redirect" && !occupied) {
				if (expenses.some((id) => scheduled.has(id))) return { ...path, blocked: "later" };
				for (const id of expenses) scheduled.add(id);
			}
			// Consent covers this exact path. A corrected expense or a new membership
			// must be reviewed even when the total number of pesos didn't change.
			const token = await sha256Base64Url(
				JSON.stringify([
					kind,
					actor.householdId,
					path.amountMinor,
					path.shareIds.map((id) => byId.get(id)),
					// A profile rename does not change who signed or create a new offer.
					path.requiredAgreementParticipantIds.map((id) => [id, eligible.get(id)]),
				]),
			);
			const agreementId = open.get(token);
			if (agreementId) return { ...path, agreementId };
			return occupied ? { ...path, blocked: "open" } : { ...path, token };
		}
		const offsets = await Promise.all((plan?.offsets ?? []).map((path) => offer(path, "offset")));
		const transfers = await Promise.all(
			(plan?.transfers ?? []).map(async (transfer) => ({
				...transfer,
				paths: await Promise.all(transfer.paths.map((path) => offer(path, "redirect"))),
			})),
		);
		return {
			agreements: history,
			memberSince: eligible,
			names,
			debts,
			credits,
			problems: [...problems],
			plan: plan ? { ...plan, offsets, transfers } : null,
		};
	});
}
