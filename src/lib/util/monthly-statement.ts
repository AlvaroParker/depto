import { z } from "zod";
import type { Transfer, TransferAllocation } from "@/lib/types/transfer";
import { santiagoDate } from "@/lib/util/calendar";

export const StatementMonth = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[012])$/);
export const santiagoDay = santiagoDate;

export interface StatementShare {
	expenseId: string;
	expenseDate: string;
	name: string;
	payerId: string;
	totalMinor: number;
	shareId: string;
	participantId: string;
	shareMinor: number;
	remainingMinor: number;
}

/** One of the caller's obligations in the agreement, as recorded at the time. */
export interface StatementOffset {
	settlementId: string;
	/** Null for a cycle with no transfer. */
	redirectRole: "payer" | "recipient" | "intermediary" | null;
	appliedAt: string;
	reversedAt: string | null;
	latestExpenseDate: string;
	shareId: string;
	expenseId: string;
	expenseName: string;
	debtorId: string;
	creditorId: string;
	amountMinor: number;
}

type Offset = Omit<StatementOffset, "latestExpenseDate"> & { effectiveOn: string };

export type StatementPayment = Omit<
	Transfer,
	"proofs" | "recordedByUserId" | "voidedByUserId" | "allocations"
> & {
	allocations: (Omit<TransferAllocation, "releasedByUserId" | "held"> & {
		expenseDate: string;
		deletedAt: string | null;
	})[];
};

export interface ExpenseChange {
	eventId: number;
	expenseId: string;
	name: string;
	action:
		| "expense_updated"
		| "deleted"
		| "restored"
		| "participant_added"
		| "participant_removed"
		| "share_updated";
	at: string;
	beforeMinor: number | null;
	afterMinor: number | null;
	/** A reduction in paid money that no transfer release explains. Informational only. */
	revertedMinor: number;
	beforeDate: string | null;
	afterDate: string | null;
	oldPayer: string | null;
	newPayer: string | null;
	participantId: string | null;
}

export interface StatementPerson {
	id: string;
	name: string;
	active: boolean;
}

function add(a: number, b: number) {
	const sum = a + b;
	if (!Number.isSafeInteger(b) || !Number.isSafeInteger(sum))
		throw new RangeError("Statement exceeds exact CLP precision");
	return sum;
}

// With no payment date there is no single defensible historical amount. Keep both
// bounds, even when today's share already shows that the money was received.
function balance(beforeUndatedMinor = 0, undatedMinor = 0) {
	return {
		amountMinor: undatedMinor ? null : beforeUndatedMinor,
		minimumMinor: beforeUndatedMinor - undatedMinor,
		beforeUndatedMinor,
		undatedMinor,
	};
}

type Balance = ReturnType<typeof balance>;

function combine(a: Balance, b: Balance) {
	return balance(
		add(a.beforeUndatedMinor, b.beforeUndatedMinor),
		add(a.undatedMinor, b.undatedMinor),
	);
}

function emptyDirection() {
	return {
		opening: balance(),
		incurredMinor: 0,
		appliedMinor: 0,
		offsetMinor: 0,
		redirectedMinor: 0,
		closing: balance(),
	};
}

type Direction = ReturnType<typeof emptyDirection>;

function accumulate(total: Direction, line: Direction) {
	total.opening = combine(total.opening, line.opening);
	total.incurredMinor = add(total.incurredMinor, line.incurredMinor);
	total.appliedMinor = add(total.appliedMinor, line.appliedMinor);
	total.offsetMinor = add(total.offsetMinor, line.offsetMinor);
	total.redirectedMinor = add(total.redirectedMinor, line.redirectedMinor);
	total.closing = combine(total.closing, line.closing);
}

interface Application {
	transferId: string;
	allocationId: number;
	amountMinor: number;
	paidOn: string | null;
	/** Exact date of the credit, when known. */
	effectiveOn: string | null;
	/** The debt was reduced by this day at the latest. Never a substitute for paidOn. */
	knownBy: string;
}

function shareBalance(
	share: StatementShare,
	applications: Application[],
	offsets: Offset[],
	month: string,
) {
	const opening = share.expenseDate.slice(0, 7) < month;
	let before = opening ? share.shareMinor : 0;
	let appliedMinor = 0;
	let uncertainAtOpen = 0;
	let uncertainAtClose = 0;
	const uncertain: Application[] = [];
	let uncoveredMinor = add(share.shareMinor, -share.remainingMinor);
	for (const application of applications) {
		const { amountMinor, effectiveOn, knownBy } = application;
		uncoveredMinor = add(uncoveredMinor, -amountMinor);
		const byMonth = knownBy.slice(0, 7);
		if (byMonth < month) before = add(before, -amountMinor);
		else if (byMonth === month) appliedMinor = add(appliedMinor, amountMinor);
		// A recorded payment already happened. Only closes before the record
		// can be uncertain, including the opening of the month it was recorded.
		if (!effectiveOn && byMonth >= month) {
			uncertainAtOpen = add(uncertainAtOpen, amountMinor);
			if (byMonth > month) {
				uncertainAtClose = add(uncertainAtClose, amountMinor);
				uncertain.push(application);
			}
		}
	}
	// Count each debt reduction here. Only the endpoints have a transfer in cash flow.
	let offsetMinor = 0;
	let redirectedMinor = 0;
	for (const { amountMinor, effectiveOn, redirectRole } of offsets) {
		uncoveredMinor = add(uncoveredMinor, -amountMinor);
		const byMonth = effectiveOn.slice(0, 7);
		if (byMonth < month) before = add(before, -amountMinor);
		else if (byMonth === month) {
			if (redirectRole) redirectedMinor = add(redirectedMinor, amountMinor);
			else offsetMinor = add(offsetMinor, amountMinor);
		}
	}
	if (uncoveredMinor < 0) throw new Error("Allocations exceed share coverage");
	const incurredMinor = opening ? 0 : share.shareMinor;
	return {
		opening: balance(before, opening ? add(uncertainAtOpen, uncoveredMinor) : 0),
		incurredMinor,
		appliedMinor,
		offsetMinor,
		redirectedMinor,
		closing: balance(
			add(before, incurredMinor) - appliedMinor - offsetMinor - redirectedMinor,
			add(uncertainAtClose, uncoveredMinor),
		),
		uncoveredMinor,
		applications,
		uncertain,
		offsets: offsets.filter(({ effectiveOn }) => effectiveOn.slice(0, 7) <= month),
		laterOffsets: offsets.filter(({ effectiveOn }) => effectiveOn.slice(0, 7) > month),
		/** Took effect after the month closed, so they explain today's debt and not the closing one. */
		later: applications.filter(
			({ effectiveOn }) => effectiveOn !== null && effectiveOn.slice(0, 7) > month,
		),
		share,
	};
}

type Line = ReturnType<typeof shareBalance>;

/** Where one direction's numbers come from. It reads the same lines as the balances, so
 * `applied` adds up to `appliedMinor` and `undated` to the width of the closing range. */
function explainDirection(lines: Line[], cash: StatementPayment[], month: string) {
	const paid = { thisMonthMinor: 0, earlierMinor: 0, laterMinor: 0, undatedMinor: 0 };
	const applied = lines.flatMap(({ applications, share }) =>
		applications
			.filter(({ knownBy }) => knownBy.startsWith(month))
			.map((application) => ({ ...application, share })),
	);
	for (const { amountMinor, paidOn } of applied) {
		const paidMonth = paidOn?.slice(0, 7);
		const key = !paidMonth
			? "undatedMinor"
			: paidMonth === month
				? "thisMonthMinor"
				: paidMonth < month
					? "earlierMinor"
					: "laterMinor";
		paid[key] = add(paid[key], amountMinor);
	}
	// Money can move in one month and lower a debt in another, or none at all.
	const total = (key: "appliedMinor" | "heldMinor" | "unappliedMinor" | "redirectedMinor") =>
		cash.reduce((sum, payment) => add(sum, payment[key] ?? 0), 0);
	// The ledger includes linked direct payments in appliedMinor without allocating them.
	const redirectCashMinor = total("redirectedMinor");
	const cashElsewhere = {
		otherMonthsMinor: add(total("appliedMinor") - redirectCashMinor, -paid.thisMonthMinor),
		retiredMinor: cash.reduce(
			(sum, p) => add(sum, p.amountMinor - p.appliedMinor - p.unappliedMinor - p.heldMinor),
			0,
		),
		heldMinor: total("heldMinor"),
		unappliedMinor: total("unappliedMinor"),
	};
	const agreements = lines.flatMap(({ offsets }) =>
		offsets.filter((o) => o.effectiveOn.startsWith(month)),
	);
	return {
		offsets: agreements.filter((o) => !o.redirectRole),
		redirects: agreements.filter((o) => o.redirectRole),
		redirectCashMinor,
		/** Each payment that lowered a debt this month. */
		applied,
		/** The same amounts, by when their money moved. */
		paid,
		/** Together with paid.thisMonthMinor and redirectCashMinor this accounts for
		 * every transfer in this direction this month. */
		cashElsewhere,
		/** Expenses with an amount that may have been paid before or after the close. */
		undated: lines.filter(({ closing }) => closing.undatedMinor > 0),
	};
}

function paymentTotals() {
	return {
		datedMinor: 0,
		datedAmountIncomplete: false,
		undatedMinor: 0,
		undatedAmountIncomplete: false,
		heldMinor: 0,
		unappliedMinor: 0,
	};
}

/** Restate live obligations using today's split and allocations. Never replay expense
 * history as a second ledger, or use the recording timestamp as a bank date. */
export function calculateMonthlyStatement(input: {
	month: string;
	householdId: string;
	participantId: string;
	people: StatementPerson[];
	shares: StatementShare[];
	payments: StatementPayment[];
	offsets: StatementOffset[];
	/** Changes recorded in this Santiago month, filtered before currency validation. */
	changes: ExpenseChange[];
}) {
	const { month, householdId, participantId, people } = input;
	const sent = paymentTotals();
	const received = paymentTotals();
	const cash: StatementPayment[] = [];
	const undated: StatementPayment[] = [];
	const adjustments: StatementPayment[] = [];
	const reserved: StatementPayment[] = [];
	const applications = new Map<string, Application[]>();
	const during = (at: string | null) => at !== null && santiagoDay(at).startsWith(month);
	for (const payment of input.payments) {
		if (
			during(payment.voidedAt) ||
			payment.allocations.some((a) => during(a.releasedAt) || during(a.appliedAt))
		)
			adjustments.push(payment);
		if (payment.voidedAt) continue;
		const totals = payment.debtorId === participantId ? sent : received;
		// Use the Santiago recording month for the register only. Undated allocations
		// still affect every applicable range, regardless of when they were entered.
		if (!payment.paidOn && during(payment.recordedAt)) {
			undated.push(payment);
			totals.undatedMinor = add(totals.undatedMinor, payment.amountMinor);
			totals.undatedAmountIncomplete ||= payment.evidence === "reconstructed_unverified";
		} else if (payment.paidOn?.startsWith(month)) {
			cash.push(payment);
			totals.datedMinor = add(totals.datedMinor, payment.amountMinor);
			totals.datedAmountIncomplete ||= payment.evidence === "reconstructed_unverified";
		}
		if (payment.heldMinor || payment.unappliedMinor) {
			reserved.push(payment);
			totals.heldMinor = add(totals.heldMinor, payment.heldMinor);
			totals.unappliedMinor = add(totals.unappliedMinor, payment.unappliedMinor);
		}
		for (const a of payment.allocations) {
			if (a.releasedAt || a.deletedAt) continue;
			// A prepayment cannot extinguish an obligation before it exists. Reapplying
			// released money changes the debt on that day without a second cash movement.
			const day = a.appliedAt ? santiagoDay(a.appliedAt) : payment.paidOn;
			const latest = day ?? santiagoDay(payment.recordedAt);
			const list = applications.get(a.shareId) ?? [];
			list.push({
				transferId: payment.id,
				allocationId: a.id,
				amountMinor: a.amountMinor,
				paidOn: payment.paidOn,
				effectiveOn: day && day < a.expenseDate ? a.expenseDate : day,
				knownBy: latest < a.expenseDate ? a.expenseDate : latest,
			});
			applications.set(a.shareId, list);
		}
	}

	// Give every obligation one day, even if the last expense is between two other people.
	// As with released allocations, a reversal only leaves an entry in the change history.
	const offsets = input.offsets.map(({ latestExpenseDate, ...line }) => {
		const day = santiagoDay(line.appliedAt);
		return { ...line, effectiveOn: day < latestExpenseDate ? latestExpenseDate : day };
	});
	const activeOffsets = Map.groupBy(
		offsets.filter((line) => !line.reversedAt),
		(line) => line.shareId,
	);
	const purchases = new Map<
		string,
		Pick<StatementShare, "expenseId" | "expenseDate" | "name" | "payerId" | "totalMinor"> & {
			consumptionMinor: number;
		}
	>();
	const owed = emptyDirection();
	const due = emptyDirection();
	const counterparties = new Map<
		string,
		{
			participantId: string;
			owed: Direction;
			due: Direction;
			lines: Line[];
		}
	>();
	let consumptionMinor = 0;
	let paidUpfrontMinor = 0;
	for (const share of input.shares) {
		const { expenseId, expenseDate, name, payerId, totalMinor } = share;
		if (expenseDate.slice(0, 7) > month) continue;
		const payer = payerId === participantId;
		if (expenseDate.startsWith(month)) {
			if (!purchases.has(expenseId)) {
				purchases.set(expenseId, {
					expenseId,
					expenseDate,
					name,
					payerId,
					totalMinor,
					consumptionMinor: 0,
				});
				if (payer) paidUpfrontMinor = add(paidUpfrontMinor, totalMinor);
			}
			if (share.participantId === participantId) {
				purchases.get(expenseId)!.consumptionMinor = share.shareMinor;
				consumptionMinor = add(consumptionMinor, share.shareMinor);
			}
		}
		if (share.participantId === payerId || !share.shareMinor) continue;
		const line = shareBalance(
			share,
			applications.get(share.shareId) ?? [],
			activeOffsets.get(share.shareId) ?? [],
			month,
		);
		if (!line.opening.beforeUndatedMinor && !line.incurredMinor) continue;
		const otherId = payer ? share.participantId : payerId;
		const other = counterparties.get(otherId) ?? {
			participantId: otherId,
			owed: emptyDirection(),
			due: emptyDirection(),
			lines: [],
		};
		accumulate(payer ? due : owed, line);
		accumulate(payer ? other.due : other.owed, line);
		other.lines.push(line);
		counterparties.set(otherId, other);
	}
	const lines = [...counterparties.values()].flatMap((other) => other.lines);
	const explain = (mine: boolean) =>
		explainDirection(
			lines.filter(({ share }) => (share.participantId === participantId) === mine),
			cash.filter(({ debtorId }) => (debtorId === participantId) === mine),
			month,
		);
	return {
		householdId,
		participantId,
		month,
		people,
		currency: "CLP" as const,
		basis: "current_restated" as const,
		consumptionMinor,
		paidUpfrontMinor,
		purchases: [...purchases.values()],
		owed,
		due,
		/** The arithmetic behind `owed` and `due`. The two directions are never combined. */
		explanation: { owed: explain(true), due: explain(false) },
		counterparties: [...counterparties.values()],
		sent,
		received,
		cash,
		undated,
		adjustments,
		offsetChanges: offsets.filter(
			({ appliedAt, reversedAt }) => during(appliedAt) || during(reversedAt),
		),
		reserved,
		changes: input.changes,
	};
}

export type MonthlyStatement = ReturnType<typeof calculateMonthlyStatement>;

type StatementAllocation = StatementPayment["allocations"][number];

export type PaymentEvent = { at: string } & (
	| { kind: "applied" | "reapplied" | "released"; allocation: StatementAllocation }
	| { kind: "voided" }
);

const eventOrder = { applied: 0, released: 1, reapplied: 2, voided: 3 };

/** One payment's changes, oldest first. These are the moments they were recorded in Depto, not
 * the days the money moved. */
export function paymentEvents(payment: StatementPayment): PaymentEvent[] {
	const events = payment.allocations.flatMap((allocation): PaymentEvent[] => [
		allocation.appliedAt
			? { allocation, at: allocation.appliedAt, kind: "reapplied" }
			: { allocation, at: payment.recordedAt, kind: "applied" },
		...(allocation.releasedAt
			? [{ allocation, at: allocation.releasedAt, kind: "released" as const }]
			: []),
	]);
	if (payment.voidedAt) events.push({ at: payment.voidedAt, kind: "voided" });
	return events.sort(
		(a, b) => Date.parse(a.at) - Date.parse(b.at) || eventOrder[a.kind] - eventOrder[b.kind],
	);
}
