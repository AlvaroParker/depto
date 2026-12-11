/** A stale tab must not submit as another account, even in the same household. */
export const ACCOUNT_HEADER = "x-depto-account";
export const ACCOUNT_META_NAME = "depto-account";
export const HOUSEHOLD_HEADER = "x-depto-household";
export const HOUSEHOLD_META_NAME = "depto-household";

export function householdRequestHeaders(): Record<string, string> {
	if (typeof document === "undefined") return {};
	const accountId = document.querySelector<HTMLMetaElement>(
		`meta[name="${ACCOUNT_META_NAME}"]`,
	)?.content;
	const householdId = document.querySelector<HTMLMetaElement>(
		`meta[name="${HOUSEHOLD_META_NAME}"]`,
	)?.content;
	const headers: Record<string, string> = {};
	if (accountId) headers[ACCOUNT_HEADER] = accountId;
	if (householdId) headers[HOUSEHOLD_HEADER] = householdId;
	return headers;
}
