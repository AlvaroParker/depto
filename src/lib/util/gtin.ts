/**
 * Why these digits cannot identify a product everywhere, or `null` when they can.
 *
 * Scales and shops print their own codes with the same bars. GS1 reserves the prefixes 02, 04 and 20
 * to 29 for them, and a deli label even carries its weight or price inside, so two shops may use the
 * same number for different things.
 */
export function gtinProblem(gtin: string): string | null {
	if (!/^(\d{8}|\d{12,14})$/.test(gtin)) return "Revisa los dígitos: son 8, 12, 13 o 14.";
	const sum = [...gtin]
		.reverse()
		.slice(1)
		.reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 3 : 1), 0);
	if ((10 - (sum % 10)) % 10 !== Number(gtin.at(-1))) return "Un dígito no calza. Revísalo.";
	// Compare the same representation used by the history. Padding a shop's eight-digit
	// code with zeroes cannot make it a global identifier. This also rules out all zeroes.
	const padded = gtin.padStart(14, "0");
	const internal = /^000000[02]/.test(padded) || /^(02|04|2\d)/.test(padded.slice(1));
	return internal ? "Va en «Código de la tienda»: es interno." : null;
}
