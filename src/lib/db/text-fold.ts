// SQLite's lower() and COLLATE NOCASE only fold A-Z, so "JAMÓN" would never match "jamón".
// D1 cannot register custom functions, so these helpers fold ASCII plus the Latin-1
// uppercase letters (À-Þ except ×) identically in SQL and in JS. Accents stay significant.

const LATIN1_UPPER = Array.from({ length: 0xde - 0xc0 + 1 }, (_, i) => 0xc0 + i)
	.filter((code) => code !== 0xd7)
	.map((code) => [String.fromCharCode(code), String.fromCharCode(code + 0x20)] as const);

/** SQL expression that case-folds `expression` the same way {@link foldText} does. */
export function foldSql(expression: string) {
	return LATIN1_UPPER.reduce(
		(sql, [upper, lower]) => `replace(${sql},'${upper}','${lower}')`,
		`lower(${expression})`,
	);
}

/** Case-folds text for comparison against {@link foldSql} output. */
export function foldText(text: string) {
	return text.replace(/[A-ZÀ-ÖØ-Þ]/g, (char) => char.toLowerCase());
}
