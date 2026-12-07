/** Names the household a page was rendered for, so a stale tab never writes to another one. */
export const HOUSEHOLD_HEADER = "x-depto-household";

export const HOUSEHOLD_META_NAME = "depto-household";

export function householdRequestHeaders(): Record<string, string> {
	if (typeof document === "undefined") return {};
	const householdId = document
		.querySelector<HTMLMetaElement>(`meta[name="${HOUSEHOLD_META_NAME}"]`)
		?.getAttribute("content");
	return householdId ? { [HOUSEHOLD_HEADER]: householdId } : {};
}
