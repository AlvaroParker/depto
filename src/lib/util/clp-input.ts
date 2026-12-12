export const CLP_INPUT_ERROR = "Usa pesos enteros, sin decimales. Por ejemplo, 39990 o 39.990.";

/** Incomplete drafts and empty share fields have no amount yet. Never discard punctuation
 * until the complete input has been checked as whole Chilean pesos. */
export function parseClpAmount(input: string): number | null {
	const text = input.trim();
	if (text === "") return 0;
	const pesos = text.replace(/^\$[ \u00a0\u202f]*/, "").replace(/[\u00a0\u202f]/g, " ");
	if (!/^(?:\d+|\d{1,3}(?:\.\d{3})+|\d{1,3}(?: \d{3})+)$/.test(pesos)) return null;
	const amount = Number(pesos.replace(/[. ]/g, ""));
	return Number.isSafeInteger(amount) ? amount : null;
}
