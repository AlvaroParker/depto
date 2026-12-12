import "server-only";
import { z } from "zod";
import { type PresetCatalog, type PresetRule, SplitPresetInputSchema } from "@/lib/split-presets";
import type { MemberActor } from "@/lib/types/actor";
import { createId } from "@/lib/util/ids";
import { getDatabase } from "./bindings";
import { activeAdminSql, activeMembershipSql, activeParticipantIdSql } from "./membership-sql";
import { safeDbCall } from "./safe-db-call";
import { foldText } from "./text-fold";

const target = { id: z.uuid(), version: z.int().positive() };
export const PresetChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("create"), input: SplitPresetInputSchema }),
	z.strictObject({ action: z.literal("update"), ...target, input: SplitPresetInputSchema }),
	z.strictObject({ action: z.literal("delete"), ...target }),
]);
export const PreviewSchema = z.strictObject({ ...target, amountMinor: z.int().positive() });

export function readPresetCatalog({ householdId, userId }: MemberActor, db = getDatabase()) {
	return safeDbCall(async (): Promise<PresetCatalog> => {
		const authorized = `EXISTS (${activeParticipantIdSql("?1", "?2")})`;
		const [presets, people, rules] = (await db.batch([
			db
				.prepare(
					`SELECT id, version, definition FROM split_presets
				WHERE household_id=?1 AND ${authorized} ORDER BY name_key`,
				)
				.bind(householdId, userId),
			db
				.prepare(
					`SELECT p.id, p.name, p.slug, p.sort_order AS sortOrder, (${activeMembershipSql("p")}) AS active
				FROM participants p WHERE p.household_id=?1 AND ${authorized}
				AND ((${activeMembershipSql("p")}) OR EXISTS (
					SELECT 1 FROM split_presets s, json_each(s.definition, '$.members') m
					WHERE s.household_id=?1 AND json_extract(m.value, '$.participantId')=p.id
				)) ORDER BY p.sort_order, p.id`,
				)
				.bind(householdId, userId),
			db
				.prepare(
					`SELECT rule_key AS ruleKey, label, start_month AS startMonth,
				end_month AS endMonth, interval_months AS intervalMonths, kind_id AS kindId,
				merchant_name AS merchantName, expense_name AS expenseName, payer_id AS payerId
				FROM expense_expectations WHERE household_id=?1 AND enabled=1 AND ${authorized}
				ORDER BY label,rule_key`,
				)
				.bind(householdId, userId),
		])) as [
			D1Result<{ definition: string; id: string; version: number }>,
			D1Result<{ id: string; name: string; slug: string; sortOrder: number; active: number }>,
			D1Result<PresetRule>,
		];
		return {
			presets: presets.results.map((row) => ({
				...SplitPresetInputSchema.parse(JSON.parse(row.definition)),
				id: row.id,
				version: row.version,
			})),
			people: people.results.map((row) => ({ ...row, active: Boolean(row.active) })),
			rules: rules.results,
		};
	});
}

/** All authorization, roster/default checks and version comparison happen in the write. */
export function changeSplitPreset(
	{ householdId, userId }: MemberActor,
	change: z.infer<typeof PresetChangeSchema>,
	db = getDatabase(),
) {
	return safeDbCall(async () => {
		const admin = activeAdminSql("?1", "?2");
		const command = PresetChangeSchema.parse(change);
		if (command.action === "delete") {
			return db
				.prepare(
					`DELETE FROM split_presets WHERE household_id=?1 AND ${admin}
				AND id=?3 AND version=?4 RETURNING id, version`,
				)
				.bind(householdId, userId, command.id, command.version)
				.first<{ id: string; version: number }>();
		}
		const { input } = command;
		const valid = `${admin}
			AND NOT EXISTS (SELECT 1 FROM json_each(?3,'$.members') m
				WHERE NOT EXISTS (SELECT 1 FROM participants p
					WHERE p.id=json_extract(m.value, '$.participantId') AND p.household_id=?1
					AND ${activeMembershipSql("p")}))
			AND (?4 IS NULL OR EXISTS (SELECT 1 FROM expense_kinds WHERE household_id=?1 AND id=?4))
			AND (?5 IS NULL OR EXISTS (SELECT 1 FROM expense_expectations WHERE household_id=?1 AND rule_key=?5 AND enabled=1))`;
		// OR IGNORE leaves both the old definition and any competing default intact on a conflict.
		const sql =
			command.action === "create"
				? `INSERT OR IGNORE INTO split_presets (id, household_id, definition, name_key, merchant_key)
				SELECT ?8,?1,?3,?6,?7 WHERE ${valid}`
				: `UPDATE OR IGNORE split_presets SET definition=?3,name_key=?6,merchant_key=?7,version=version+1
				WHERE household_id=?1 AND id=?8 AND version=?9 AND ${valid}`;
		return db
			.prepare(sql + " RETURNING id, version")
			.bind(
				householdId,
				userId,
				JSON.stringify(input),
				input.defaults.kindId ?? null,
				input.defaults.ruleKey ?? null,
				foldText(input.name),
				input.defaults.merchantName ? foldText(input.defaults.merchantName) : null,
				...(command.action === "create" ? [createId()] : [command.id, command.version]),
			)
			.first<{ id: string; version: number }>();
	});
}
