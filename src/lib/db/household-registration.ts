import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import {
	prepareDefaultKinds,
	prepareMembershipUpsert,
	prepareOrphanAccountCleanup,
} from "@/lib/db/households";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import { findAccountConflict, prepareAccountInsert, type AccountConflict } from "@/lib/db/users";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { NewHouseholdInput } from "@/lib/types/user";
import { createId } from "@/lib/util/ids";

const usableInvitationSql = (tokenHashParam: string, nowParam: string) =>
	`token_hash = ${tokenHashParam} AND used_at IS NULL AND revoked_at IS NULL
	 AND expires_at > ${nowParam}`;

async function readUsableInvitation(
	database: D1Database,
	tokenHash: string,
	timestamp: string,
): Promise<{ expiresAt: string } | null> {
	const row = await database
		.prepare(
			`SELECT expires_at FROM household_creation_invitations WHERE ${usableInvitationSql("?1", "?2")}`,
		)
		.bind(tokenHash, timestamp)
		.first<{ expires_at: string }>();
	return row ? { expiresAt: row.expires_at } : null;
}

/** Returns null for any link that cannot be used, without saying why. */
export async function findUsableCreationInvitation(
	token: string,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<{ expiresAt: string } | null, DbError>> {
	return safeDbCall(async () =>
		readUsableInvitation(database, await sha256Base64Url(token), now.toISOString()),
	);
}

type HouseholdRegistrationOutcome =
	| { householdId: string; kind: "created" }
	| { kind: "invalid_invitation" }
	| { kind: AccountConflict };

/**
 * Creates an account, its household, its admin membership, and the default categories in one
 * transaction. With a token, the same transaction uses up the link, so two people sharing it
 * cannot both succeed. Without one, the caller must have checked that registration is public.
 */
export async function registerHousehold(
	input: NewHouseholdInput,
	token: string | null,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<HouseholdRegistrationOutcome, DbError>> {
	return safeDbCall(async () => {
		const timestamp = now.toISOString();
		const tokenHash = token === null ? null : await sha256Base64Url(token);
		// Validate the link first so an invalid one reveals nothing about existing accounts.
		if (tokenHash && !(await readUsableInvitation(database, tokenHash, timestamp))) {
			return { kind: "invalid_invitation" };
		}
		const conflict = await findAccountConflict(input, database);
		if (conflict) return { kind: conflict };

		const account = await prepareAccountInsert(input, database, now);
		const householdId = createId();
		const householdInsert = `INSERT INTO households (id, name, created_by_user_id, created_at, updated_at)
			SELECT ?1, ?2, ?3, ?4, ?4`;
		const householdValues = [householdId, input.householdName.trim(), account.id, timestamp];
		const statements = [
			account.insert,
			// The link is checked again here: it may have been used or revoked since the first check.
			tokenHash
				? database
						.prepare(
							`${householdInsert} WHERE EXISTS (
							   SELECT 1 FROM household_creation_invitations WHERE ${usableInvitationSql("?5", "?4")}
							 )`,
						)
						.bind(...householdValues, tokenHash)
				: database.prepare(householdInsert).bind(...householdValues),
			prepareMembershipUpsert(
				database,
				{ householdId, name: account.displayName, role: "admin", userId: account.id },
				timestamp,
			),
			...prepareDefaultKinds(database, householdId, timestamp),
			...(tokenHash
				? [
						database
							.prepare(
								`UPDATE household_creation_invitations
								 SET used_at = ?2, created_household_id = ?3
								 WHERE ${usableInvitationSql("?1", "?2")}
								   AND EXISTS (SELECT 1 FROM households WHERE id = ?3)`,
							)
							.bind(tokenHash, timestamp, householdId),
					]
				: []),
			prepareOrphanAccountCleanup(database, account.id),
		];
		let results: D1Result[];
		try {
			results = await database.batch(statements);
		} catch (cause) {
			const raced = await findAccountConflict(input, database);
			if (raced) return { kind: raced };
			throw cause;
		}
		return results[1].meta.changes === 1
			? { householdId, kind: "created" }
			: { kind: "invalid_invitation" };
	});
}
