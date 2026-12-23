import "server-only";

import { proposeCharge } from "@/lib/db/departure-charges";
import {
	changeHouseholdBill,
	listHouseholdBills,
	prepareBillChange,
} from "@/lib/db/household-bills";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import {
	createDraftForActor,
	discardDraftForActor,
	type DraftDependencies,
} from "@/lib/services/expense-drafts";
import { billPeriod } from "@/lib/bill-split";
import type { AuthenticatedActor, MemberActor } from "@/lib/types/actor";
import type { DepartureCharge } from "@/lib/types/departure";
import type { ExpenseDraftContent } from "@/lib/types/expense-draft";
import { formatMonth } from "@/lib/util/format";
import {
	BillKey,
	type BillChargeRequest,
	type BillInbox,
	type BillTarget,
	type DepartureBill,
	type MonthlyBill,
	santiagoDate,
} from "@/lib/types/household-bills";

/**
 * Takes a monthly bill to the ordinary ways of recording an expense. Nothing here creates one: a
 * person reviews and publishes the draft, or everyone in a departure accepts the proposal.
 */

export type PrepareBillOutcome =
	{ draftId: string; kind: "ready" } | { kind: "conflict" } | { kind: "failed" };

type DraftingActor = Pick<AuthenticatedActor, "householdId" | "householdRole" | "userId"> &
	MemberActor;

const findBill = ({ bills }: BillInbox, { ruleId }: Pick<BillTarget, "ruleId">) =>
	bills.find((bill) => bill.ruleId === ruleId);

/** What the bill already says. Whoever prepares the expense reviews it and completes the rest. */
async function draftContent(
	bill: MonthlyBill,
	{ participants }: BillInbox,
	householdId: string,
	database: D1Database,
): Promise<Partial<ExpenseDraftContent>> {
	const { criteria, proposal } = bill;
	const active = new Set(participants.filter((p) => p.active).map((p) => p.id));
	const kind = criteria.kindId
		? (await findExpenseKindById(householdId, criteria.kindId, database)).unwrap()
		: null;
	const payerId = criteria.paidByParticipantId ?? bill.responsibleId;
	const name = criteria.expenseName;
	return {
		amountMinor: bill.actualAmountMinor,
		expenseDate: bill.paidOn ?? santiagoDate(),
		kindId: kind?.id ?? null,
		merchantName: criteria.merchantName ?? bill.providerName ?? null,
		name: name && name.length <= 120 ? name : bill.label,
		paidByParticipantId: payerId && active.has(payerId) ? payerId : null,
		participantIds: proposal.participantIds.filter((id) => active.has(id)),
		// With a problem there are no amounts to propose. Empty ones keep the draft from being
		// published until someone divides it by hand.
		...(bill.division || proposal.problem
			? { shareAllocations: proposal.shares, splitMode: "custom" }
			: { splitMode: "equal" }),
	};
}

/**
 * Starts a private draft from the bill, or returns the one the same person already started. The bill
 * remembers it, so publishing it links the expense without anyone having to search for it.
 */
export async function prepareBillExpense(
	actor: DraftingActor,
	target: BillTarget,
	dependencies: DraftDependencies,
): Promise<PrepareBillOutcome> {
	const { database } = dependencies;
	const inbox = await listHouseholdBills(actor.householdId, target.month, database);
	if (inbox.err) return { kind: "failed" };
	const bill = findBill(inbox.val, target);
	if (bill?.draft?.createdBy.id === actor.participantId)
		return { draftId: bill.draft.id, kind: "ready" };
	if (
		!bill?.actualAmountMinor ||
		bill.revision !== target.revision ||
		bill.draft ||
		bill.charge ||
		bill.expense ||
		bill.deletedExpenseId
	)
		return { kind: "conflict" };

	let content;
	try {
		content = await draftContent(bill, inbox.val, actor.householdId, database);
	} catch {
		return { kind: "failed" };
	}
	const key = await sha256Base64Url(JSON.stringify([bill.month, bill.ruleId, bill.revision]));
	const created = await createDraftForActor(actor, content, `bill:${key}`, { database });
	// A conflict is a draft from this same bill, started on another day and never linked.
	if (!("draft" in created)) return { kind: "failed" };

	const { id, status, version } = created.draft;
	if (status !== "open") return { kind: "conflict" };
	const linked = await changeHouseholdBill(
		actor,
		{ ...target, action: "draft", draftId: id },
		database,
	);
	if (linked.ok && linked.val) return { draftId: id, kind: "ready" };
	// The write may have been ours with its answer lost, or a double click that got there first.
	const current = await listHouseholdBills(actor.householdId, target.month, database);
	if (current.err) return { kind: "failed" };
	if (findBill(current.val, target)?.draft?.id === id) return { draftId: id, kind: "ready" };
	// Keep the draft after a storage error: trying again finds it by the same key and links it.
	if (linked.err) return { kind: "failed" };
	await discardDraftForActor(actor, id, version, dependencies);
	return { kind: "conflict" };
}

/**
 * The bill someone brought to a departure, with what the proposal can take from it. Null when there
 * is nothing to propose: another expense is on its way, or the proposal in force already fits.
 */
export async function findDepartureBill(
	actor: MemberActor,
	departure: { departureOn: string; id: string; participantId: string },
	query: { month?: string; rule?: string },
	charges: DepartureCharge[],
	database: D1Database,
): Promise<DepartureBill | null> {
	const key = BillKey.safeParse({ month: query.month, ruleId: query.rule });
	if (!key.success) return null;
	const { month, ruleId } = key.data;
	const inbox = (await listHouseholdBills(actor.householdId, month, database)).unwrap();
	const bill = findBill(inbox, key.data);
	if (
		!bill ||
		bill.actualAmountMinor === 0 ||
		bill.expense ||
		bill.deletedExpenseId ||
		bill.draft ||
		!bill.departures.some(({ id }) => id === departure.id)
	)
		return null;
	if (bill.charge) {
		const { state, totalMinor } = bill.charge;
		const charge = charges.find(({ id }) => id === bill.charge?.id);
		const fits = state !== "outdated" && totalMinor === bill.actualAmountMinor;
		// Only the people in a proposal can replace it.
		const mayReplace =
			state === "expected" ||
			charge?.proposedBy === actor.participantId ||
			charge?.parts.some(({ participantId }) => participantId === actor.participantId);
		if (!charge || fits || !mayReplace) return null;
	}
	return {
		...billPeriod(month, departure.departureOn),
		actualAmountMinor: bill.actualAmountMinor,
		chargeId: bill.charge?.id ?? null,
		creditorId: bill.criteria.paidByParticipantId ?? bill.responsibleId ?? "",
		divisionName: bill.division && bill.division.method !== "equal" ? bill.division.name : null,
		expenseOn: bill.paidOn ?? "",
		kindId: bill.criteria.kindId ?? "",
		label: `${bill.label.slice(0, 90)} de ${formatMonth(month)}`,
		others: inbox.participants
			.filter(
				({ id }) => id !== departure.participantId && bill.proposal.participantIds.includes(id),
			)
			.map(({ id, name }) => ({ id, name })),
		target: { month, revision: bill.revision, ruleId },
	};
}

/**
 * Proposes the bill to the people of a departure, with the parts they reviewed. Both writes happen
 * together, so the bill always knows which proposal becomes its expense.
 */
export function proposeBillCharge(
	actor: MemberActor,
	{ charge, departureId, ...target }: BillChargeRequest,
	database: D1Database,
) {
	return proposeCharge(actor, departureId, charge, database, undefined, async (chargeId) => {
		const inbox = (await listHouseholdBills(actor.householdId, target.month, database)).unwrap();
		const bill = findBill(inbox, target);
		if (
			!bill ||
			bill.revision !== target.revision ||
			charge.kind === "adjustment" ||
			(charge.kind === "bill" && charge.totalMinor !== bill.actualAmountMinor) ||
			bill.charge?.id !== charge.replacesId ||
			!bill.departures.some(({ id }) => id === departureId)
		)
			return null;
		const writes = await prepareBillChange(
			actor,
			{ ...target, action: "charge", chargeId },
			database,
		);
		if (!writes) return null;
		return [
			...writes,
			// Without this the proposal would stay when the bill changed right before the write.
			database
				.prepare(
					`INSERT INTO household_bills (household_id, rule_key, period, snapshot, revision, updated_by, updated_at)
					 SELECT ?1, ?2, ?3, '{}', NULL, ?4, ''
					 WHERE NOT EXISTS (SELECT 1 FROM household_bills WHERE charge_id = ?5)`,
				)
				.bind(actor.householdId, target.ruleId, target.month, actor.userId, chargeId),
		];
	});
}
