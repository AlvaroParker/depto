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
	const internal =
		gtin.length === 8 ? /^[02]/.test(gtin) : /^(02|04|2\d)/.test(gtin.padStart(14, "0").slice(1));
	return internal ? "Va en «Código de la tienda»: es interno." : null;
}
