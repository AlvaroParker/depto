/**
 * A membership grants access only while it is active, its household is open, and its account is
 * enabled. Every access check (web, REST, MCP) uses this predicate on a `participants`
 * alias so the rule cannot drift between entry points.
 */
export function activeMembershipSql(alias: string): string {
	return `${alias}.active = 1
		AND EXISTS (SELECT 1 FROM households mh WHERE mh.id = ${alias}.household_id AND mh.archived_at IS NULL)
		AND EXISTS (SELECT 1 FROM app_users mu WHERE mu.id = ${alias}.user_id AND mu.disabled_at IS NULL)`;
}

/** Resolves a single authorized participant inside a write statement. */
export function activeParticipantIdSql(
	householdParam: string,
	userParam: string,
	requireAdmin = false,
): string {
	return `SELECT actor.id FROM participants actor
		WHERE actor.household_id = ${householdParam} AND actor.user_id = ${userParam}
		  AND ${activeMembershipSql("actor")}
		  ${requireAdmin ? "AND actor.role = 'admin'" : ""}`;
}

/**
 * Resolves a participant whose access to the household ended, because they left or because it
 * closed. It is the exact opposite of an active membership for an enabled account, so nobody can
 * act through both at once. It never grants household access: only the few operations that settle
 * the person's own remaining obligations use it.
 */
function formerParticipantIdSql(householdParam: string, userParam: string): string {
	return `SELECT actor.id FROM participants actor
		WHERE actor.household_id = ${householdParam} AND actor.user_id = ${userParam}
		  AND ${formerMembershipSql("actor")}`;
}

export function formerMembershipSql(alias: string): string {
	return `EXISTS (SELECT 1 FROM app_users fu WHERE fu.id = ${alias}.user_id AND fu.disabled_at IS NULL)
		AND (${alias}.active = 0
		  OR EXISTS (SELECT 1 FROM households fh WHERE fh.id = ${alias}.household_id AND fh.archived_at IS NOT NULL))`;
}

/** Resolves the participant that the actor is allowed to act as: a current or a former member. */
export function actorParticipantIdSql(
	actor: { former?: true },
	householdParam: string,
	userParam: string,
): string {
	return actor.former
		? formerParticipantIdSql(householdParam, userParam)
		: activeParticipantIdSql(householdParam, userParam);
}

export function activeAdminSql(householdParam: string, userParam: string): string {
	return `EXISTS (${activeParticipantIdSql(householdParam, userParam, true)})`;
}
