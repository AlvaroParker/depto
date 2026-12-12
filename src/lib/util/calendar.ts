const santiagoDay = new Intl.DateTimeFormat("en-CA", {
	day: "2-digit",
	month: "2-digit",
	timeZone: "America/Santiago",
	year: "numeric",
});

/** The calendar day in Chile at a moment, as YYYY-MM-DD. Workers and phones may be elsewhere. */
export function santiagoDate(moment: Date | string = new Date()): string {
	return santiagoDay.format(typeof moment === "string" ? new Date(moment) : moment);
}

export function addDays(date: string, days: number): string {
	const [year, month, day] = date.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
