import { splitAmount } from "@/lib/util/split-amount";

const names = new Intl.ListFormat("es-CL", { type: "conjunction" });
export const joinNames = (people: string[]) =>
	names.format([...people].sort((a, b) => a.localeCompare(b, "es-CL")));

const DAY_MS = 86_400_000;

function dayNumber(day: string): number {
	return Date.parse(`${day}T00:00:00Z`) / DAY_MS;
}

/** Days from one calendar day to another, counting both. Zero or less when `end` comes first. */
export function inclusiveDays(start: string, end: string): number {
	return dayNumber(end) - dayNumber(start) + 1;
}

/** A year and one day, so that a yearly bill can end on the date it started. */
const MAX_BILL_DAYS = 367;

/** Why a bill cannot cover these days, if it cannot. */
export function billPeriodProblem(start: string, end: string): string | undefined {
	const days = inclusiveDays(start, end);
	if (days < 1) return "El periodo no puede terminar antes de empezar.";
	if (days > MAX_BILL_DAYS) return `Son ${days} días. El periodo no puede superar un año.`;
}

export interface ChargePartAmount {
	amountMinor: number;
	participantId: string;
}

export interface BillProration {
	daysPresent: number;
	daysTotal: number;
	/** The person who leaves first, then everyone else in the order given. They add up to the total. */
	parts: ChargePartAmount[];
	peopleCount: number;
}

/**
 * Splits a bill between the person who leaves and the people who stay.
 *
 * The person who leaves pays an equal share only for the days they lived there, up to and including
 * their last day. That share rounds half up to whole pesos, and the others split the rest equally.
 * Returns null if they had already left when the period began, so there is nothing to prorate.
 */
export function prorateBill(input: {
	departingId: string;
	departureOn: string;
	/** Everyone else who used the service. */
	othersIds: string[];
	periodEnd: string;
	periodStart: string;
	totalMinor: number;
}): BillProration | null {
	const { departingId, departureOn, othersIds, periodEnd, periodStart, totalMinor } = input;
	const daysTotal = inclusiveDays(periodStart, periodEnd);
	const daysPresent = Math.min(inclusiveDays(periodStart, departureOn), daysTotal);
	if (daysPresent < 1 || othersIds.length === 0) return null;
	const peopleCount = othersIds.length + 1;
	const divisor = BigInt(peopleCount * daysTotal);
	const departingMinor = Number(
		(2n * BigInt(totalMinor) * BigInt(daysPresent) + divisor) / (2n * divisor),
	);
	const restMinor = totalMinor - departingMinor;
	const others = restMinor > 0 ? splitAmount(restMinor, othersIds.length) : othersIds.map(() => 0);
	return {
		daysPresent,
		daysTotal,
		parts: [
			{ amountMinor: departingMinor, participantId: departingId },
			...othersIds.map((participantId, index) => ({ amountMinor: others[index], participantId })),
		],
		peopleCount,
	};
}

/** Adds whoever paid, with nothing to pay, when the bill was not theirs to share. */
export function withCreditor(parts: ChargePartAmount[], creditorId: string): ChargePartAmount[] {
	return parts.some(({ participantId }) => participantId === creditorId)
		? parts
		: [...parts, { amountMinor: 0, participantId: creditorId }];
}

/** What each person would owe whoever paid. It leaves out what that person used themselves. */
export function reimbursement(
	parts: ChargePartAmount[],
	creditorId: string,
): { debts: ChargePartAmount[]; totalMinor: number } {
	const debts = parts.filter(
		({ amountMinor, participantId }) => participantId !== creditorId && amountMinor > 0,
	);
	return { debts, totalMinor: debts.reduce((sum, { amountMinor }) => sum + amountMinor, 0) };
}
