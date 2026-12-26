import { santiagoDate } from "@/lib/types/household-bills";

const hourFormat = new Intl.DateTimeFormat("en-GB", {
	hour: "2-digit",
	hourCycle: "h23",
	timeZone: "America/Santiago",
});

export function santiagoHour(now: Date): number {
	return Number(hourFormat.format(now));
}

/** Calendar arithmetic on a date without a time, so daylight saving never shifts it. */
export function addDays(date: string, days: number): string {
	const value = new Date(`${date}T00:00:00Z`);
	value.setUTCDate(value.getUTCDate() + days);
	return value.toISOString().slice(0, 10);
}

export function addMonths(month: string, months: number): string {
	const value = new Date(`${month}-01T00:00:00Z`);
	value.setUTCMonth(value.getUTCMonth() + months);
	return value.toISOString().slice(0, 7);
}

/** The Monday on or before a calendar date. */
export function weekStart(date: string): string {
	return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
}

/** The first instant of a Santiago calendar day. Chile is three or four hours behind UTC. */
export function santiagoDayStart(date: string): string {
	const summer = new Date(`${date}T03:00:00.000Z`);
	return (santiagoDate(summer) === date ? summer : new Date(`${date}T04:00:00.000Z`)).toISOString();
}
