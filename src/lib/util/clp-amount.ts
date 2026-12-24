/**
 * Reads an amount typed in whole pesos, with or without dots between thousands. Returns null for
 * anything else: dropping the comma from "1.500,50" would turn it into a hundred times the money.
 */
export function parseClpAmount(value: string): number | null {
	const typed = value.trim().replace(/^\$\s*/, "");
	if (!/^(\d+|\d{1,3}(\.\d{3})+)$/.test(typed)) return null;
	const amount = Number(typed.replaceAll(".", ""));
	return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}
