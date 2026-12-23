const currencyFormatters = new Map<string, Intl.NumberFormat>();

export function formatMoney(amountMinor: number | bigint, currency = "CLP"): string {
	// Old expenses may hold a code that is not a currency, which Intl refuses to format.
	if (!/^[A-Z]{3}$/.test(currency)) return `${currency} ${amountMinor.toLocaleString("es-CL")}`;
	let formatter = currencyFormatters.get(currency);
	if (!formatter) {
		formatter = new Intl.NumberFormat("es-CL", {
			currency,
			maximumFractionDigits: 0,
			style: "currency",
		});
		currencyFormatters.set(currency, formatter);
	}
	return formatter.format(amountMinor);
}

const oneDecimal = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 1 });

export function formatFileSize(sizeBytes: number): string {
	if (sizeBytes < 1024) return `${sizeBytes} B`;
	const kilobytes = sizeBytes / 1024;
	return kilobytes < 1024
		? `${Math.round(kilobytes)} KB`
		: `${oneDecimal.format(kilobytes / 1024)} MB`;
}

export function expenseCountLabel(count: number): string {
	return `${count} ${count === 1 ? "gasto" : "gastos"}`;
}

export function formatExpenseDate(value: string): string {
	const [year, month, day] = value.split("-").map(Number);
	return new Intl.DateTimeFormat("es-CL", {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
		year: "numeric",
	}).format(new Date(Date.UTC(year, month - 1, day)));
}

/** A `YYYY-MM` month, such as "marzo de 2024". */
export function formatMonth(month: string): string {
	return new Intl.DateTimeFormat("es-CL", {
		month: "long",
		timeZone: "UTC",
		year: "numeric",
	}).format(new Date(`${month}-01T00:00:00Z`));
}

export function formatDateTime(value: string, timeStyle: "short" | "medium" = "short"): string {
	return new Intl.DateTimeFormat("es-CL", {
		dateStyle: "medium",
		timeStyle,
		// Workers run in UTC, so without a zone every hour shown to the household would be wrong.
		timeZone: "America/Santiago",
	}).format(new Date(value));
}

export function formatCount(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}
