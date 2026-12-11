import "server-only";

import type { Result } from "ts-results";
import { getDatabase } from "@/lib/db/bindings";
import { activeAdminSql, activeMembershipSql } from "@/lib/db/membership-sql";
import { type DbError, safeDbCall } from "@/lib/db/safe-db-call";
import type { MemberActor } from "@/lib/types/actor";
import type {
	BankAccountType,
	BankTransferDetails,
	ParticipantBankAccount,
	ParticipantBankAccountInput,
} from "@/lib/types/bank-account";

interface BankAccountRow {
	account_number: string;
	account_type: BankAccountType;
	bank_name: string;
	created_at: string;
	participant_id: string;
	rut: string;
	updated_at: string;
}

interface BankTransferDetailsRow extends BankAccountRow {
	email: string | null;
	name: string;
}

export type UpsertBankAccountOutcome =
	{ kind: "not_found" } | { bankAccount: ParticipantBankAccount; kind: "updated" };

export type DeleteBankAccountOutcome =
	{ kind: "deleted" } | { kind: "not_found" } | { kind: "no_account" };

// Current members share their account email. Former members' later email changes stay private,
// so only an address stored on the participant itself is shown for them.
const TRANSFER_DETAILS_SELECT = `
	SELECT a.participant_id, a.rut, a.account_type, a.account_number, a.bank_name, a.created_at,
	       a.updated_at, p.name, CASE WHEN p.active = 1 THEN u.email ELSE p.email END AS email
	FROM participant_bank_accounts a
	JOIN participants p ON p.id = a.participant_id
	LEFT JOIN app_users u ON u.id = p.user_id
	WHERE p.household_id = ?`;

function mapBankAccount(row: BankAccountRow): ParticipantBankAccount {
	return {
		accountNumber: row.account_number,
		accountType: row.account_type,
		bankName: row.bank_name,
		createdAt: row.created_at,
		participantId: row.participant_id,
		rut: row.rut,
		updatedAt: row.updated_at,
	};
}

function mapTransferDetails(row: BankTransferDetailsRow): BankTransferDetails {
	return {
		accountNumber: row.account_number,
		accountType: row.account_type,
		bankName: row.bank_name,
		email: row.email,
		name: row.name,
		participantId: row.participant_id,
		rut: row.rut,
	};
}

const MANAGEABLE_PARTICIPANT = `
	SELECT p.id FROM participants p
	WHERE p.household_id = ?1 AND p.id = ?3
	  AND ${activeMembershipSql("p")} AND ${activeAdminSql("?1", "?2")}`;

export async function findParticipantBankAccount(
	householdId: string,
	participantId: string,
	database: D1Database = getDatabase(),
): Promise<Result<ParticipantBankAccount | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(
				`SELECT a.participant_id, a.rut, a.account_type, a.account_number, a.bank_name,
				        a.created_at, a.updated_at
				 FROM participant_bank_accounts a
				 JOIN participants p ON p.id = a.participant_id
				 WHERE p.household_id = ? AND a.participant_id = ?`,
			)
			.bind(householdId, participantId)
			.first<BankAccountRow>();
		return row ? mapBankAccount(row) : null;
	});
}

export async function findBankTransferDetails(
	householdId: string,
	participantId: string,
	database: D1Database = getDatabase(),
): Promise<Result<BankTransferDetails | null, DbError>> {
	return safeDbCall(async () => {
		const row = await database
			.prepare(`${TRANSFER_DETAILS_SELECT} AND a.participant_id = ?`)
			.bind(householdId, participantId)
			.first<BankTransferDetailsRow>();
		return row ? mapTransferDetails(row) : null;
	});
}

export async function findBankTransferDetailsByParticipantIds(
	householdId: string,
	participantIds: string[],
	database: D1Database = getDatabase(),
): Promise<Result<Record<string, BankTransferDetails>, DbError>> {
	return safeDbCall(async () => {
		const uniqueIds = [...new Set(participantIds)];
		if (!uniqueIds.length) return {};
		const placeholders = uniqueIds.map(() => "?").join(", ");
		const result = await database
			.prepare(`${TRANSFER_DETAILS_SELECT} AND a.participant_id IN (${placeholders})`)
			.bind(householdId, ...uniqueIds)
			.all<BankTransferDetailsRow>();
		return Object.fromEntries(
			result.results.map((row) => [row.participant_id, mapTransferDetails(row)]),
		);
	});
}

export async function upsertParticipantBankAccount(
	actor: MemberActor,
	participantId: string,
	input: ParticipantBankAccountInput,
	database: D1Database = getDatabase(),
	now: Date = new Date(),
): Promise<Result<UpsertBankAccountOutcome, DbError>> {
	return safeDbCall(async () => {
		const saved = await database
			.prepare(
				`INSERT INTO participant_bank_accounts
				 (participant_id, rut, account_type, account_number, bank_name, created_at, updated_at)
				 SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?8 WHERE EXISTS (${MANAGEABLE_PARTICIPANT})
				 ON CONFLICT(participant_id) DO UPDATE SET
				   rut = excluded.rut,
				   account_type = excluded.account_type,
				   account_number = excluded.account_number,
				   bank_name = excluded.bank_name,
				   updated_at = excluded.updated_at
				 RETURNING *`,
			)
			.bind(
				actor.householdId,
				actor.userId,
				participantId,
				input.rut,
				input.accountType,
				input.accountNumber,
				input.bankName,
				now.toISOString(),
			)
			.first<BankAccountRow>();
		if (!saved) return { kind: "not_found" };
		return { bankAccount: mapBankAccount(saved), kind: "updated" };
	});
}

export async function deleteParticipantBankAccount(
	actor: MemberActor,
	participantId: string,
	database: D1Database = getDatabase(),
): Promise<Result<DeleteBankAccountOutcome, DbError>> {
	return safeDbCall(async () => {
		const params = [actor.householdId, actor.userId, participantId];
		const deleted = await database
			.prepare(
				`DELETE FROM participant_bank_accounts WHERE participant_id IN (${MANAGEABLE_PARTICIPANT})`,
			)
			.bind(...params)
			.run();
		if (deleted.meta.changes) return { kind: "deleted" };
		const participant = await database
			.prepare(MANAGEABLE_PARTICIPANT)
			.bind(...params)
			.first();
		return participant ? { kind: "no_account" } : { kind: "not_found" };
	});
}
