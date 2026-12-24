import "server-only";
import { getDatabase } from "./bindings";
import { previousApplicationJoin } from "./bill-observations";
import { dueRuleSql, expectedDueDate } from "./expected-expenses";
import { activeMembershipSql, activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { foldSql, foldText } from "./text-fold";
import { billDepartures, proposeBillSplit } from "@/lib/bill-split";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import { SplitPresetInputSchema } from "@/lib/split-presets";
import type { MemberActor } from "@/lib/types/actor";
import type { BillObservationReview } from "@/lib/types/bill-observations";
import type {
	BillCandidates,
	BillChange,
	BillCharge,
	BillDeparture,
	BillDraft,
	BillExpense,
	BillInbox,
	BillRule,
	BillSnapshot,
	BillTarget,
	HouseholdBillQuery,
	HouseholdBillReference,
	MonthlyBill,
} from "@/lib/types/household-bills";
import { santiagoDate } from "@/lib/types/household-bills";
import type { ReceiptMetadata } from "@/lib/types/receipt";
import { createId } from "@/lib/util/ids";

type RuleRow = Omit<BillRule, "participantIds" | "enabled"> & {
	enabled: number;
	due: number;
	allocation: string | null;
	providerName?: string;
	customerReference?: string;
	paymentUrl?: string;
	providerUpdatedAt: string | null;
};

interface SavedRow {
	ruleId: string;
	snapshot: string;
	revision: string;
	actualAmountMinor: number | null;
	paidOn: string | null;
	dueDate: string | null;
	expenseId: string | null;
	expenseVersion: number | null;
	expenseEventId: number | null;
	draftId: string | null;
	draftVisibility: BillDraft["visibility"] | null;
	draftAuthorId: string;
	draftAuthor: string;
	chargeId: string | null;
	chargeState: BillCharge["state"] | null;
	chargeMinor: number | null;
	chargePending: number;
	departureId: string;
	departingId: string;
	invoiceName: string | null;
	invoiceType: ReceiptMetadata["contentType"];
	invoiceSize: number;
	version: number | null;
	name: string;
	expenseDate: string;
	amountMinor: number;
	currency: string;
	payer: string;
	payerId: string;
	changed: number;
	reimbursedMinor: number;
	settledMinor: number;
	remainingMinor: number;
}

const expenseFields = `e.name,e.expense_date AS expenseDate,e.amount_minor AS amountMinor,e.currency,
 p.name AS payer,p.id AS payerId,e.version`;

// Payments and proofs raise the version of an expense too. Only these entries correct what it says.
const correctedSql = `EXISTS (SELECT 1 FROM expense_history h
 WHERE h.expense_id=e.id AND h.id>b.expense_event_id AND (
 h.action IN ('expense_updated','restored','participant_added','participant_removed','item_updated')
 OR (h.action='share_updated' AND json_extract(h.before_json,'$.shareAmountMinor')
  IS NOT json_extract(h.after_json,'$.shareAmountMinor'))))`;

// The version of the saved division that a rule uses by default, checked again in the first write.
const divisionSql = `SELECT v.id||':'||v.version FROM split_presets v
 WHERE v.household_id=?1 AND json_extract(v.definition,'$.defaults.ruleKey')=?3`;

async function loadMonth(householdId: string, month: string, db: D1Database) {
	const [year, index] = month.split("-").map(Number);
	const [roster, configured, saved, defaults, leaving] = await db.batch([
		db
			.prepare(
				`SELECT p.id,p.name,p.slug,p.sort_order AS sortOrder,(${activeMembershipSql("p")}) AS active
 FROM participants p WHERE p.household_id=? ORDER BY p.sort_order`,
			)
			.bind(householdId),
		db
			.prepare(
				`SELECT r.rule_key AS id,r.label,r.enabled,r.start_month AS startMonth,r.end_month AS endMonth,
 r.interval_months AS intervalMonths,r.due_day AS dueDay,r.expected_amount_minor AS expectedAmountMinor,
 r.kind_id AS kindId,r.merchant_name AS merchantName,r.expense_name AS expenseName,r.payer_id AS paidByParticipantId,
 r.updated_at AS updatedAt,r.provider_id AS providerId,r.responsible_id AS responsibleId,r.allocation_json AS allocation,
 COALESCE(i.provider_name,i.title,r.merchant_name) AS providerName,i.customer_reference AS customerReference,
 i.payment_url AS paymentUrl,i.updated_at AS providerUpdatedAt,(${dueRuleSql}) AS due
 FROM expense_expectations r LEFT JOIN household_information_items i
 ON i.id=r.provider_id AND i.household_id=r.household_id AND i.archived_at IS NULL
 WHERE r.household_id=?3 ORDER BY r.label,r.rule_key`,
			)
			.bind(month, year * 12 + index, householdId),
		db
			.prepare(
				`SELECT b.rule_key AS ruleId,b.snapshot,b.revision,b.actual_minor AS actualAmountMinor,b.due_date AS dueDate,
 b.paid_on AS paidOn,b.expense_id AS expenseId,b.expense_version AS expenseVersion,
 b.expense_event_id AS expenseEventId,b.draft_id AS draftId,b.charge_id AS chargeId,
 b.invoice_name AS invoiceName,b.invoice_type AS invoiceType,b.invoice_size AS invoiceSize,
 ${expenseFields},${correctedSql} AS changed,
 (SELECT total(s.reimbursed_minor) FROM expense_shares s WHERE s.expense_id=e.id) AS reimbursedMinor,
 (SELECT total(x.settled_minor) FROM expense_shares s JOIN expense_share_settlements x ON x.share_id=s.id
  WHERE s.expense_id=e.id) AS settledMinor,
 (SELECT total(s.remaining_minor) FROM expense_shares s WHERE s.expense_id=e.id) AS remainingMinor,
 d.visibility AS draftVisibility,a.id AS draftAuthorId,a.name AS draftAuthor,
 c.total_minor AS chargeMinor,c.departure_id AS departureId,l.participant_id AS departingId,
 CASE WHEN c.id IS NULL THEN NULL
  WHEN l.cancelled_at IS NOT NULL OR c.departure_version<>l.version THEN 'outdated'
  WHEN c.total_minor IS NULL THEN 'expected' ELSE 'proposed' END AS chargeState,
 (SELECT count(*) FROM departure_charge_parts s WHERE s.charge_id=c.id AND s.agreed_at IS NULL) AS chargePending
 FROM household_bills b LEFT JOIN expenses e ON e.id=b.expense_id AND e.household_id=b.household_id AND e.deleted_at IS NULL
 LEFT JOIN participants p ON p.household_id=b.household_id AND p.id=e.paid_by_participant_id
 LEFT JOIN expense_drafts d ON d.id=b.draft_id AND d.household_id=b.household_id AND d.status='open'
 LEFT JOIN participants a ON a.household_id=d.household_id AND a.user_id=d.created_by_user_id
 LEFT JOIN departure_charges c ON c.id=b.charge_id AND c.closed_at IS NULL AND c.applied_at IS NULL
 LEFT JOIN departures l ON l.id=c.departure_id
 WHERE b.household_id=? AND b.period=?`,
			)
			.bind(householdId, month),
		db
			.prepare(
				`SELECT id,version,definition FROM split_presets
 WHERE household_id=? AND json_extract(definition,'$.defaults.ruleKey') IS NOT NULL`,
			)
			.bind(householdId),
		db
			.prepare(
				`SELECT d.id,d.participant_id AS participantId,d.departure_on AS departureOn,
 p.joined_at IS NOT d.member_since AS returned
 FROM departures d JOIN participants p ON p.id=d.participant_id
 WHERE d.household_id=? AND d.cancelled_at IS NULL ORDER BY d.departure_on DESC,d.id`,
			)
			.bind(householdId),
	]);
	const participants = (
		roster.results as {
			id: string;
			name: string;
			slug: string;
			sortOrder: number;
			active: number;
		}[]
	).map((p) => ({ ...p, active: Boolean(p.active) }));
	const currentIds = participants.filter((p) => p.active).map((p) => p.id);
	const position = new Map(participants.map((p, i) => [p.id, i]));
	const divisions = new Map(
		(defaults.results as { id: string; version: number; definition: string }[]).map((row) => {
			const preset = SplitPresetInputSchema.parse(JSON.parse(row.definition));
			const division: BillSnapshot["division"] = {
				presetId: row.id,
				version: row.version,
				name: preset.name,
				method: preset.method,
				members: preset.members.sort(
					(a, b) => position.get(a.participantId)! - position.get(b.participantId)!,
				),
			};
			return [preset.defaults.ruleKey!, division];
		}),
	);
	const departures = (leaving.results as (BillDeparture & { returned: number })[]).map(
		({ returned, ...departure }) => ({ departure, returned: Boolean(returned) }),
	);
	const standing = departures.map(({ departure }) => departure);
	const gone = departures.filter((d) => !d.returned).map(({ departure }) => departure);
	const rules: BillRule[] = [];
	const bills: MonthlyBill[] = [];
	const existing = new Map((saved.results as SavedRow[]).map((row) => [row.ruleId, row]));
	const rows = configured.results as RuleRow[];
	for (const row of rows) {
		const {
			due,
			allocation,
			providerName,
			customerReference,
			paymentUrl,
			providerUpdatedAt,
			enabled,
			...fields
		} = row;
		const rule: BillRule = {
			...fields,
			responsibleId: allocation ? fields.responsibleId : fields.paidByParticipantId,
			enabled: Boolean(enabled),
			participantIds: allocation ? JSON.parse(allocation) : currentIds,
		};
		// D1 returns SQL NULL for optional configuration fields.
		const optional = Object.fromEntries(
			Object.entries(rule).filter(([, value]) => value !== null),
		) as BillRule;
		rules.push(optional);
		const b = existing.get(rule.id);
		if (!due && !b) continue;
		const { kindId, merchantName, expenseName, paidByParticipantId } = optional;
		const snapshot: BillSnapshot = b
			? JSON.parse(b.snapshot)
			: {
					label: rule.label,
					providerId: optional.providerId,
					providerName: providerName ?? undefined,
					customerReference: customerReference ?? undefined,
					paymentUrl: paymentUrl ?? undefined,
					responsibleId: optional.responsibleId,
					expectedAmountMinor: rule.expectedAmountMinor ?? null,
					allocation: { splitMode: "equal", participantIds: rule.participantIds },
					hasExplicitAllocation: allocation !== null,
					...(divisions.has(rule.id) ? { division: divisions.get(rule.id) } : {}),
					criteria: { kindId, merchantName, expenseName, paidByParticipantId },
				};
		const dueDate = b ? b.dueDate : expectedDueDate(month, rule.dueDay ?? null);
		const actualAmountMinor = b?.actualAmountMinor ?? null;
		bills.push({
			...snapshot,
			month,
			ruleId: rule.id,
			dueDate,
			proposal: proposeBillSplit({ ...snapshot, actualAmountMinor, month }, participants, gone),
			departures: billDepartures(standing, month, rule.intervalMonths),
			draft:
				b?.draftId && b.draftVisibility
					? {
							id: b.draftId,
							createdBy: { id: b.draftAuthorId, name: b.draftAuthor },
							visibility: b.draftVisibility,
						}
					: null,
			charge:
				b?.chargeId && b.chargeState
					? {
							id: b.chargeId,
							departureId: b.departureId,
							departingId: b.departingId,
							state: b.chargeState,
							totalMinor: b.chargeMinor,
							pendingCount: b.chargePending,
						}
					: null,
			revision:
				b?.revision ??
				(await sha256Base64Url(
					JSON.stringify([
						householdId,
						month,
						rule.id,
						rule.updatedAt,
						providerUpdatedAt,
						snapshot,
						dueDate,
					]),
				)),
			actualAmountMinor,
			paidOn: b?.paidOn ?? null,
			invoice: b?.invoiceName
				? { filename: b.invoiceName, contentType: b.invoiceType, sizeBytes: b.invoiceSize }
				: null,
			expense:
				b?.expenseId && b.version
					? {
							id: b.expenseId,
							name: b.name,
							expenseDate: b.expenseDate,
							amountMinor: b.amountMinor,
							currency: b.currency,
							payer: b.payer,
							payerId: b.payerId,
							version: b.version,
							changed: Boolean(b.changed),
							remainingMinor: b.remainingMinor,
							reimbursedMinor: b.reimbursedMinor,
							settledMinor: b.settledMinor,
						}
					: null,
			deletedExpenseId: b?.expenseId && !b.version ? b.expenseId : null,
		});
	}
	bills.sort((a, b) => {
		if (a.dueDate === b.dueDate) return a.label.localeCompare(b.label, "es-CL");
		if (!a.dueDate) return 1;
		if (!b.dueDate) return -1;
		return a.dueDate.localeCompare(b.dueDate);
	});
	const inbox: BillInbox = {
		month,
		bills,
		rules,
		divisions: Object.fromEntries([...divisions].map(([id, division]) => [id, division!.name])),
		participants: participants.map(({ id, name, active }) => ({ id, name, active })),
	};
	return { inbox, rows, existing, participants, gone };
}

/** Compute the forecast and invoice with the same saved division and roster as the inbox. */
export async function budgetBills(householdId: string, month: string, db: D1Database) {
	const { inbox, participants, gone } = await loadMonth(householdId, month, db);
	return inbox.bills.map((bill) => ({
		...bill,
		expectedProposal:
			bill.actualAmountMinor === null
				? bill.proposal
				: proposeBillSplit({ ...bill, actualAmountMinor: null }, participants, gone),
	}));
}

/** Household-scoped read model. Callers must authorize the household before reading. */
export function listHouseholdBills(householdId: string, month: string, db = getDatabase()) {
	return safeDbCall(async () => (await loadMonth(householdId, month, db)).inbox);
}

/**
 * Bills of one month for a connected application, always in the household of its grant. Leaves out
 * customer numbers, payment links, files, people, splits, provider payments and linked expenses.
 */
export function listBillReferences(
	actor: MemberActor,
	input: HouseholdBillQuery,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const month = input.month ?? santiagoDate().slice(0, 7);
		const [household, { inbox }] = await Promise.all([
			db
				.prepare(
					`SELECT id,name FROM households WHERE id=?1 AND ?3 IN (${activeParticipantIdSql("?1", "?2")})`,
				)
				.bind(actor.householdId, actor.userId, actor.participantId)
				.first<{ id: string; name: string }>(),
			loadMonth(actor.householdId, month, db),
		]);
		if (!household) return null;
		const start = (input.page - 1) * input.pageSize;
		return {
			household,
			month,
			bills: inbox.bills
				.slice(start, start + input.pageSize)
				.map((bill): HouseholdBillReference => ({
					ruleId: bill.ruleId,
					label: bill.label,
					providerName: bill.providerName ?? null,
					dueDate: bill.dueDate,
					expectedAmountMinor: bill.expectedAmountMinor,
					actualAmountMinor: bill.actualAmountMinor,
					status: bill.actualAmountMinor === null ? "expected" : "received",
				})),
			page: input.page,
			pageSize: input.pageSize,
			total: inbox.bills.length,
		};
	});
}

export function listBillCandidates(
	householdId: string,
	target: Pick<BillTarget, "month" | "ruleId">,
	expenseMonth: string,
	page: number,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const { inbox } = await loadMonth(householdId, target.month, db);
		const bill = inbox.bills.find((b) => b.ruleId === target.ruleId);
		if (!bill) return null;
		const { kindId, merchantName, expenseName, paidByParticipantId } = bill.criteria;
		const rows = await db
			.prepare(
				`SELECT e.id,${expenseFields},
 ((?3 IS NULL OR e.kind_id=?3) AND (?4 IS NULL OR e.paid_by_participant_id=?4)
 AND (?5 IS NULL OR ${foldSql("e.merchant_name")}=?5)
 AND (?6 IS NULL OR ${foldSql("e.name")}=?6)) IS TRUE AS suggested,
 (b.rule_key IS NOT NULL) AS linked
 FROM expenses e JOIN participants p ON p.id=e.paid_by_participant_id AND p.household_id=e.household_id
 LEFT JOIN household_bills b ON b.household_id=e.household_id AND b.expense_id=e.id
 WHERE e.household_id=?1 AND e.deleted_at IS NULL AND e.expense_date BETWEEN ?2||'-01' AND ?2||'-31'
 ORDER BY linked,suggested DESC,e.expense_date DESC,e.id LIMIT 21 OFFSET ?7`,
			)
			.bind(
				householdId,
				expenseMonth,
				kindId ?? null,
				paidByParticipantId ?? null,
				merchantName ? foldText(merchantName) : null,
				expenseName ? foldText(expenseName) : null,
				(page - 1) * 20,
			)
			.all<BillExpense & { suggested: number; linked: number }>();
		return {
			expenses: rows.results
				.slice(0, 20)
				.map((e) => ({ ...e, suggested: Boolean(e.suggested), linked: Boolean(e.linked) })),
			more: rows.results.length > 20,
		} satisfies BillCandidates;
	});
}

/** A committed file replacement also changes the revision in the previous download URL. */
export function billHasInvoice(objectKey: string, db = getDatabase()) {
	return safeDbCall(() =>
		db.prepare("SELECT 1 FROM household_bills WHERE invoice_key=?").bind(objectKey).first(),
	);
}

export function findBillInvoice(householdId: string, target: BillTarget, db = getDatabase()) {
	return safeDbCall(() =>
		db
			.prepare(
				`SELECT invoice_key AS objectKey,invoice_name AS filename,invoice_type AS contentType,invoice_size AS sizeBytes
 FROM household_bills WHERE household_id=? AND period=? AND rule_key=? AND revision=? AND invoice_key IS NOT NULL`,
			)
			.bind(householdId, target.month, target.ruleId, target.revision)
			.first<ReceiptMetadata>(),
	);
}

type Change =
	| BillChange
	| Extract<BillObservationReview, { action: "apply" }>
	| (BillTarget & { action: "file"; file: ReceiptMetadata })
	| (BillTarget & { action: "removeFile" })
	| (BillTarget & { action: "draft"; draftId: string })
	| (BillTarget & { action: "charge"; chargeId: string });

/** Where the expense comes from after the change. At most one of the three is in progress. */
function nextRoute(change: Change, bill: MonthlyBill, prior: SavedRow | undefined) {
	const none = { chargeId: null, draftId: null, expenseId: null, expenseVersion: null };
	switch (change.action) {
		case "link":
			// Someone is still preparing the expense, or agreeing on it.
			if (bill.draft || bill.charge) return null;
			if (prior?.expenseId && prior.expenseId !== change.expenseId) return null;
			return { ...none, expenseId: change.expenseId, expenseVersion: change.version };
		case "unlink":
			// A proposal is withdrawn by the people in it, never from the bill.
			return bill.charge || !(prior?.expenseId || bill.draft) ? null : none;
		case "draft":
			return prior?.expenseId || bill.draft || bill.charge
				? null
				: { ...none, draftId: change.draftId };
		case "charge":
			return prior?.expenseId || bill.draft ? null : { ...none, chargeId: change.chargeId };
		default:
			return {
				chargeId: prior?.chargeId ?? null,
				draftId: prior?.draftId ?? null,
				expenseId: prior?.expenseId ?? null,
				expenseVersion: prior?.expenseVersion ?? null,
			};
	}
}

/** Compare-and-swap. A stale tab or retry can never overwrite a newer action. */
export function changeHouseholdBill(actor: MemberActor, change: Change, db = getDatabase()) {
	return safeDbCall(async () => {
		const statements = await prepareBillChange(actor, change, db);
		if (!statements) return false;
		const results = await db.batch(statements);
		return results.every(({ meta }) => meta.changes === 1);
	});
}

/** The writes of `changeHouseholdBill`, for a batch that has to happen with them. */
export async function prepareBillChange(
	actor: MemberActor,
	change: Change,
	db: D1Database,
): Promise<D1PreparedStatement[] | null> {
	const { householdId, userId } = actor;
	const { month, ruleId, revision } = change;
	const { inbox, rows, existing } = await loadMonth(householdId, month, db);
	const bill = inbox.bills.find((b) => b.ruleId === ruleId);
	const rule = rows.find((r) => r.id === ruleId);
	if (!bill || !rule || bill.revision !== revision) return null;
	const prior = existing.get(ruleId);
	const review = change.action === "apply" ? change : null;
	if (review && review.replaceInvoice !== (bill.actualAmountMinor !== null)) return null;
	if (change.action === "file" && bill.actualAmountMinor === null) return null;
	if (change.action === "removeFile" && !bill.invoice) return null;
	if (change.action === "payment" && !change.paidOn && !bill.paidOn) return null;
	const route = nextRoute(change, bill, prior);
	if (!route) return null;
	const file = change.action === "file" ? change.file : null;
	const changeFile = change.action === "file" || change.action === "removeFile";
	const snapshot: BillSnapshot = {
		label: bill.label,
		providerId: bill.providerId,
		providerName: bill.providerName,
		customerReference: bill.customerReference,
		paymentUrl: bill.paymentUrl,
		responsibleId: bill.responsibleId,
		expectedAmountMinor: bill.expectedAmountMinor,
		allocation: bill.allocation,
		hasExplicitAllocation: bill.hasExplicitAllocation,
		division: bill.division,
		criteria: bill.criteria,
	};
	const nextRevision = createId();
	const now = new Date().toISOString();
	const reviewJoin = review
		? `JOIN pending_bill_observations o ON o.household_id=r.household_id AND o.id=?27
 ${previousApplicationJoin}`
		: "";
	// Changing the target must acknowledge the actual prior association, independently of
	// replacing an invoice already at the destination. The previous bill stays untouched.
	const reviewGuard = review
		? `AND (previous.id IS NULL OR (previous.period=?2 AND previous.rule_key=?3)
 OR (previous.period=?29 AND previous.rule_key=?30))`
		: "";
	// Take the immutable values from the pending notice, never from the browser.
	const write = db
		.prepare(
			`INSERT INTO household_bills
 (household_id,period,rule_key,snapshot,revision,actual_minor,due_date,paid_on,expense_id,expense_version,
 invoice_key,invoice_name,invoice_type,invoice_size,updated_by,updated_at,draft_id,charge_id,expense_event_id,amount_changed_at)
 SELECT ?1,?2,?3,?4,?5,${review ? "o.amount_minor,COALESCE(o.due_date,?7)" : "?6,?7"},?8,?9,?10,?11,?12,?13,?14,?15,?16,?23,?24,
 CASE WHEN ?20 THEN (SELECT COALESCE(MAX(h.id),0) FROM expense_history h WHERE h.expense_id=?9) ELSE ?25 END,
 ${review || change.action === "invoice" ? "?16" : "NULL"}
 FROM expense_expectations r LEFT JOIN household_information_items i
 ON i.id=r.provider_id AND i.household_id=r.household_id AND i.archived_at IS NULL
 ${reviewJoin}
 WHERE r.household_id=?1 AND r.rule_key=?3
 ${reviewGuard}
 AND ?28 IN (${activeParticipantIdSql("?1", "?15")})
 AND (?17 OR (r.updated_at=?18 AND i.updated_at IS ?19 AND (${divisionSql}) IS ?26))
 AND (?20=0 OR EXISTS(SELECT 1 FROM expenses WHERE household_id=?1 AND id=?9 AND deleted_at IS NULL
  AND version=?10 AND currency='CLP'))
 AND NOT EXISTS(SELECT 1 FROM household_bills WHERE household_id=?1 AND expense_id=?9 AND (period<>?2 OR rule_key<>?3))
 ON CONFLICT(household_id,period,rule_key) DO UPDATE SET
 amount_changed_at=CASE WHEN household_bills.actual_minor IS NOT excluded.actual_minor
  THEN excluded.updated_at ELSE household_bills.amount_changed_at END,
 revision=excluded.revision,actual_minor=excluded.actual_minor,due_date=excluded.due_date,paid_on=excluded.paid_on,
 expense_id=excluded.expense_id,expense_version=excluded.expense_version,
 draft_id=excluded.draft_id,charge_id=excluded.charge_id,expense_event_id=excluded.expense_event_id,
 invoice_key=CASE WHEN ?21 THEN excluded.invoice_key ELSE invoice_key END,
 invoice_name=CASE WHEN ?21 THEN excluded.invoice_name ELSE invoice_name END,
 invoice_type=CASE WHEN ?21 THEN excluded.invoice_type ELSE invoice_type END,
 invoice_size=CASE WHEN ?21 THEN excluded.invoice_size ELSE invoice_size END,
 updated_by=excluded.updated_by,updated_at=excluded.updated_at
 WHERE household_bills.revision=?22`,
		)
		.bind(
			householdId,
			month,
			ruleId,
			JSON.stringify(snapshot),
			nextRevision,
			change.action === "invoice" ? change.actualAmountMinor : bill.actualAmountMinor,
			change.action === "invoice" ? change.dueDate : bill.dueDate,
			change.action === "payment" ? change.paidOn : bill.paidOn,
			route.expenseId,
			route.expenseVersion,
			file?.objectKey ?? null,
			file?.filename ?? null,
			file?.contentType ?? null,
			file?.sizeBytes ?? null,
			userId,
			now,
			Number(Boolean(prior)),
			rule.updatedAt,
			rule.providerUpdatedAt,
			Number(change.action === "link"),
			Number(changeFile),
			revision,
			route.draftId,
			route.chargeId,
			route.expenseId ? (prior?.expenseEventId ?? null) : null,
			bill.division ? `${bill.division.presetId}:${bill.division.version}` : null,
			review?.observationId ?? null,
			actor.participantId,
			...(review
				? [review.acknowledgePrevious?.month ?? null, review.acknowledgePrevious?.ruleId ?? null]
				: []),
		);
	if (!review) return [write];
	// D1 batches are atomic. Only the winner of both checks can produce this revision.
	return [
		write,
		db
			.prepare(
				`UPDATE bill_observations SET reviewed_by=?1,reviewed_at=?2,
 period=?3,rule_key=?4,bill_revision=?5
 WHERE household_id=?6 AND id=?7 AND EXISTS (
 SELECT 1 FROM household_bills WHERE household_id=?6 AND period=?3 AND rule_key=?4 AND revision=?5)`,
			)
			.bind(userId, now, month, ruleId, nextRevision, householdId, review.observationId),
	];
}
