import "server-only";

import { NOTIFICATION_LEAD_DAYS } from "@/lib/const/notifications";
import { listHouseholdBills } from "@/lib/db/household-bills";
import { readParticipantNames } from "@/lib/db/participants";
import { foldSql, foldText } from "@/lib/db/text-fold";
import type { MonthlyBill } from "@/lib/types/household-bills";
import { addDays, addMonths, santiagoDayStart } from "@/lib/util/santiago";

/** Older events stay silent, even when the mail provider or the schedule was down for a while. */
export const NOTIFICATION_LOOKBACK_DAYS = 14;

/** Days after the due date before an unrecorded expense counts as missing. */
export const MISSING_EXPENSE_GRACE_DAYS = 3;

export interface MissingExpense {
	bill: MonthlyBill;
	/** The first calendar day on which the expense counts as missing. */
	from: string;
}

export interface BillIncrease {
	actualMinor: number;
	bill: MonthlyBill;
	recordedAt: string;
	usualMinor: number;
}

/** One saved edit by one person. Amounts are only what the summary can mention. */
export interface ExpenseCorrection {
	actorUserId: string | null;
	expenseId: string;
	occurredAt: string;
	previousDeleted: boolean | null;
	previousPayerId: string | null;
	previousTotalMinor: number | null;
	/** Shares this edit replaced. Null means the person was not in the split before it. */
	previousShares: Map<string, number | null>;
}

export interface CorrectedExpense {
	corrections: ExpenseCorrection[];
	deleted: boolean;
	id: string;
	name: string;
	payerId: string;
	payerName: string;
	shares: Map<string, number>;
	totalMinor: number;
}

function increaseOver(usualMinor: number, actualMinor: number) {
	return usualMinor > 0 && actualMinor >= usualMinor * 1.25 && actualMinor - usualMinor >= 3_000;
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Reads of one household, shared by its recipients during a scheduled run. Every statement filters
 * by that household. Payment sites, customer numbers, receipts, and descriptions are never used.
 */
export class HouseholdFacts {
	private readonly cache = new Map<string, Promise<unknown>>();

	constructor(
		readonly householdId: string,
		readonly today: string,
		private readonly database: D1Database,
	) {}

	private once<T>(name: string, load: () => Promise<T>): Promise<T> {
		const existing = this.cache.get(name) as Promise<T> | undefined;
		if (existing) return existing;
		const loaded = load();
		this.cache.set(name, loaded);
		return loaded;
	}

	/** Include late invoices when they arrive or fall due, regardless of the month they cover. */
	bills(): Promise<MonthlyBill[]> {
		return this.once("bills", async () => {
			const month = this.today.slice(0, 7);
			const earliest = addDays(this.today, -NOTIFICATION_LOOKBACK_DAYS);
			const saved = await this.database
				.prepare(
					`SELECT DISTINCT period FROM household_bills WHERE household_id=? AND (
					due_date BETWEEN ? AND ? OR amount_changed_at>=?
				) ORDER BY period`,
				)
				.bind(
					this.householdId,
					addDays(earliest, -MISSING_EXPENSE_GRACE_DAYS),
					addDays(this.today, Math.max(...NOTIFICATION_LEAD_DAYS)),
					santiagoDayStart(earliest),
				)
				.all<{ period: string }>();
			// Unsaved expectations use calendar months. Only saved bills can have a later due date.
			const periods = new Set([addMonths(month, -1), month, addMonths(month, 1)]);
			for (const row of saved.results) periods.add(row.period);
			const bills: MonthlyBill[] = [];
			for (const period of periods) {
				const inbox = await listHouseholdBills(this.householdId, period, this.database);
				if (inbox.err) throw inbox.val.cause;
				bills.push(...inbox.val.bills);
			}
			return bills;
		});
	}

	/** Uses the same criteria as the recurring report, without choosing a match for anyone. */
	missingExpenses(): Promise<MissingExpense[]> {
		return this.once("missing", async () => {
			const earliest = addDays(this.today, -NOTIFICATION_LOOKBACK_DAYS);
			const candidates = (await this.bills()).flatMap((bill): MissingExpense[] => {
				if (bill.expense) return [];
				const expected = bill.dueDate ?? addDays(`${addMonths(bill.month, 1)}-01`, -1);
				const from = addDays(expected, MISSING_EXPENSE_GRACE_DAYS);
				return from <= this.today && from >= earliest ? [{ bill, from }] : [];
			});
			if (!candidates.length) return [];
			const criteria = candidates.map(({ bill }, index) => ({
				expenseName: bill.criteria.expenseName ? foldText(bill.criteria.expenseName) : null,
				index,
				kindId: bill.criteria.kindId ?? null,
				merchantName: bill.criteria.merchantName ? foldText(bill.criteria.merchantName) : null,
				month: bill.month,
				payerId: bill.criteria.paidByParticipantId ?? null,
			}));
			const recorded = await this.database
				.prepare(
					`SELECT c.value->>'index' AS position FROM json_each(?2) c WHERE EXISTS (
					 SELECT 1 FROM expenses e WHERE e.household_id=?1 AND e.deleted_at IS NULL
					 AND e.expense_date BETWEEN (c.value->>'month')||'-01' AND (c.value->>'month')||'-31'
					 AND e.expense_date<=?3
					 AND (c.value->>'kindId' IS NULL OR e.kind_id=c.value->>'kindId')
					 AND (c.value->>'payerId' IS NULL OR e.paid_by_participant_id=c.value->>'payerId')
					 AND (c.value->>'merchantName' IS NULL OR ${foldSql("e.merchant_name")}=c.value->>'merchantName')
					 AND (c.value->>'expenseName' IS NULL OR ${foldSql("e.name")}=c.value->>'expenseName')
					 AND NOT EXISTS (SELECT 1 FROM household_bills b
					  WHERE b.household_id=e.household_id AND b.expense_id=e.id))`,
				)
				.bind(this.householdId, JSON.stringify(criteria), this.today)
				.all<{ position: number }>();
			const found = new Set(recorded.results.map(({ position }) => Number(position)));
			return candidates.filter((_, index) => !found.has(index));
		});
	}

	/** Compares with the median of the last three invoices, or the estimate when there are none. */
	billIncreases(): Promise<BillIncrease[]> {
		return this.once("increases", async () => {
			const earliest = santiagoDayStart(addDays(this.today, -NOTIFICATION_LOOKBACK_DAYS));
			const rows = await this.database
				.prepare(
					`SELECT rule_key AS ruleId,period,actual_minor AS actualMinor,amount_changed_at AS recordedAt
					 FROM household_bills WHERE household_id=? AND actual_minor IS NOT NULL
					 ORDER BY period DESC`,
				)
				.bind(this.householdId)
				.all<{ actualMinor: number; period: string; ruleId: string; recordedAt: string | null }>();
			const invoices = Map.groupBy(rows.results, (row) => row.ruleId);
			return (await this.bills()).flatMap((bill): BillIncrease[] => {
				if (bill.actualAmountMinor === null) return [];
				const saved = invoices.get(bill.ruleId) ?? [];
				const current = saved.find((row) => row.period === bill.month);
				if (!current?.recordedAt || current.recordedAt < earliest) return [];
				const previous = saved
					.filter((row) => row.period < bill.month)
					.slice(0, 3)
					.map((row) => row.actualMinor);
				const usualMinor = previous.length ? median(previous) : bill.expectedAmountMinor;
				return usualMinor !== null && increaseOver(usualMinor, current.actualMinor)
					? [{ actualMinor: current.actualMinor, bill, recordedAt: current.recordedAt, usualMinor }]
					: [];
			});
		});
	}

	/** Pending notices only. Provider and reference text comes from connected apps and stays in Casa. */
	observations(): Promise<{ id: string; receivedAt: string }[]> {
		return this.once("observations", async () => {
			const rows = await this.database
				.prepare(
					`SELECT id,received_at AS receivedAt FROM pending_bill_observations
					 WHERE household_id=? AND received_at>=? ORDER BY received_at,id`,
				)
				.bind(this.householdId, santiagoDayStart(addDays(this.today, -NOTIFICATION_LOOKBACK_DAYS)))
				.all<{ id: string; receivedAt: string }>();
			return rows.results;
		});
	}

	/**
	 * Changes to amounts, payer or split, including the payer's share when another member adjusts
	 * an open split. Creating an expense has its own email. A payment is not a correction.
	 */
	corrections(): Promise<CorrectedExpense[]> {
		return this.once("corrections", async () => {
			const since = santiagoDayStart(addDays(this.today, -NOTIFICATION_LOOKBACK_DAYS));
			const [events, current] = await this.database.batch([
				this.database
					.prepare(
						`SELECT * FROM (SELECT h.id,h.expense_id AS expenseId,h.actor_user_id AS actorUserId,
						 h.occurred_at AS occurredAt,h.action,
						 json_extract(h.before_json,'$.amountMinor') AS totalMinor,
						 json_extract(h.before_json,'$.paidByParticipantId') AS payerId,
						 json_extract(h.before_json,'$.deletedAt') AS deletedAt,
						 json_extract(h.before_json,'$.shareAmountMinor') AS shareMinor,
						 COALESCE(json_extract(h.before_json,'$.participantId'),
						  json_extract(h.after_json,'$.participantId')) AS participantId
						 FROM expense_history h JOIN expenses e ON e.id=h.expense_id AND e.household_id=?1
						 WHERE h.occurred_at>=?2 AND e.currency='CLP' AND (h.action IN
						 ('created','expense_updated','deleted','restored','participant_added','participant_removed')
						 OR (h.action='share_updated' AND h.before_json->>'shareAmountMinor' IS NOT h.after_json->>'shareAmountMinor'))
						 ORDER BY h.id DESC LIMIT 5000) ORDER BY id`,
					)
					.bind(this.householdId, since),
				this.database
					.prepare(
						`SELECT e.id,e.name,e.amount_minor AS totalMinor,e.paid_by_participant_id AS payerId,
						 payer.name AS payerName,e.deleted_at AS deletedAt,
						 s.participant_id AS participantId,s.share_amount_minor AS shareMinor
						 FROM expenses e JOIN participants payer ON payer.id=e.paid_by_participant_id
						 LEFT JOIN expense_shares s ON s.expense_id=e.id
						 WHERE e.household_id=?1 AND e.id IN (SELECT expense_id FROM expense_history
						 WHERE occurred_at>=?2)`,
					)
					.bind(this.householdId, since),
			]);
			const corrections = new Map<string, ExpenseCorrection>();
			const creations = new Set<string>();
			for (const event of events.results as {
				action: string;
				actorUserId: string | null;
				deletedAt: string | null;
				expenseId: string;
				occurredAt: string;
				participantId: string | null;
				payerId: string | null;
				shareMinor: number | null;
				totalMinor: number | null;
			}[]) {
				// A ledger transaction records all of its events with the same actor and instant.
				const key = `${event.expenseId}/${event.occurredAt}`;
				if (event.action === "created") creations.add(key);
				let correction = corrections.get(key);
				if (!correction) {
					correction = {
						actorUserId: event.actorUserId,
						expenseId: event.expenseId,
						occurredAt: event.occurredAt,
						previousDeleted: null,
						previousPayerId: null,
						previousShares: new Map(),
						previousTotalMinor: null,
					};
					corrections.set(key, correction);
				}
				if (
					event.action === "participant_added" ||
					event.action === "participant_removed" ||
					event.action === "share_updated"
				) {
					if (event.participantId && !correction.previousShares.has(event.participantId)) {
						correction.previousShares.set(event.participantId, event.shareMinor);
					}
				} else if (correction.previousTotalMinor === null) {
					correction.previousTotalMinor = event.totalMinor;
					correction.previousPayerId = event.payerId;
					correction.previousDeleted = event.deletedAt !== null;
				}
			}
			const expenses = new Map<string, CorrectedExpense>();
			for (const row of current.results as {
				deletedAt: string | null;
				id: string;
				name: string;
				participantId: string | null;
				payerId: string;
				payerName: string;
				shareMinor: number | null;
				totalMinor: number;
			}[]) {
				let expense = expenses.get(row.id);
				if (!expense) {
					expense = {
						corrections: [],
						deleted: row.deletedAt !== null,
						id: row.id,
						name: row.name,
						payerId: row.payerId,
						payerName: row.payerName,
						shares: new Map(),
						totalMinor: row.totalMinor,
					};
					expenses.set(row.id, expense);
				}
				if (row.participantId !== null && row.shareMinor !== null) {
					expense.shares.set(row.participantId, row.shareMinor);
				}
			}
			for (const [key, correction] of corrections) {
				if (!creations.has(key)) {
					expenses.get(correction.expenseId)?.corrections.push(correction);
				}
			}
			return [...expenses.values()].filter((expense) => expense.corrections.length);
		});
	}

	/** Outstanding balances of one person from before a given instant, by the other person. */
	async pendingReimbursements(participantId: string, before: string) {
		const names = await this.once("names", () =>
			readParticipantNames(this.database, this.householdId),
		);
		const rows = await this.database
			.prepare(
				`SELECT p.id, MAX(e.currency<>'CLP') AS unsupported,
				 EXISTS(SELECT 1 FROM pending_redirects d WHERE d.household_id=?1 AND d.payer_id=?2
				  AND p.id IN (d.creditor_id,d.recipient_id)) AS redirected,
				 SUM(CASE WHEN s.participant_id=?2 AND e.currency='CLP' THEN s.remaining_minor ELSE 0 END) AS owedMinor,
				 SUM(CASE WHEN s.paid_to_participant_id=?2 AND e.currency='CLP' THEN s.remaining_minor ELSE 0 END) AS dueMinor
				 FROM expense_shares s
				 JOIN expenses e ON e.id=s.expense_id AND e.household_id=?1 AND e.deleted_at IS NULL
				 JOIN participants p ON p.household_id=e.household_id AND p.id=CASE
				  WHEN s.participant_id=?2 THEN s.paid_to_participant_id ELSE s.participant_id END
				 WHERE s.status='pending' AND s.remaining_minor>0 AND (s.created_at<?3 OR e.currency<>'CLP')
				 AND (s.participant_id=?2 OR s.paid_to_participant_id=?2)
				 GROUP BY p.id HAVING MIN(s.created_at)<?3 ORDER BY redirected DESC,owedMinor DESC,dueMinor DESC,p.id`,
			)
			.bind(this.householdId, participantId, before)
			.all<{
				dueMinor: number;
				id: string;
				owedMinor: number;
				unsupported: number;
				redirected: number;
			}>();
		return rows.results.map((row) => ({
			...row,
			name: names.participants.get(row.id) ?? "Otra persona",
		}));
	}
}
