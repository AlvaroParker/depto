/**
 * A membership grants access only while it is active, its household is open, and its account is
 * enabled. Every access check (web, REST, MCP, Telegram) uses this predicate on a `participants`
 * alias so the rule cannot drift between entry points.
 */
export function activeMembershipSql(alias: string): string {
	return `${alias}.active = 1
		AND EXISTS (SELECT 1 FROM households mh WHERE mh.id = ${alias}.household_id AND mh.archived_at IS NULL)
		AND EXISTS (SELECT 1 FROM app_users mu WHERE mu.id = ${alias}.user_id AND mu.disabled_at IS NULL)`;
}

/** True when the account bound to the two parameters is an active admin of the household. */
export function activeAdminSql(householdParam: string, userParam: string): string {
	return `EXISTS (
		SELECT 1 FROM participants actor
		WHERE actor.household_id = ${householdParam} AND actor.user_id = ${userParam}
		  AND actor.role = 'admin' AND ${activeMembershipSql("actor")}
	)`;
}
