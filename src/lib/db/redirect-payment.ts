import "server-only";

import { z } from "zod";
import { sha256Base64Url } from "@/lib/oauth/crypto";
import type { MemberActor } from "@/lib/types/actor";
import { TransferDateSchema } from "@/lib/types/reimbursement";
import { createId } from "@/lib/util/ids";
import { getDatabase } from "./bindings";
import { ledgerActorBatch, isExpenseActorForbidden } from "./expense-history";
import { actorParticipantIdSql } from "./membership-sql";
import { HAS_FOREIGN_ALLOCATION } from "./payment-currency";
import { safeDbCall } from "./safe-db-call";
import type { AgreementResult } from "./settlement-actions";
import { unappliedAmountSql } from "./transfer-warnings";

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const RedirectDecision = z.discriminatedUnion("resolution", [
	z.strictObject({ token, resolution: z.literal("not_sent") }),
	z.strictObject({ token, resolution: z.literal("recorded"), transferId: z.string().min(1) }),
	z.strictObject({
		token,
		resolution: z.enum(["applied", "unapplied"]),
		paidOn: TransferDateSchema,
	}),
]);
type Decision = z.infer<typeof RedirectDecision>;
type Match = { id: string; paidOn: string | null; recordedAt: string; canLink: number };

// Read and write use the same candidates. Include payments without a movement date
// and all dates, since the sender may be coming back to a payment from an earlier day.
const matches = `(SELECT json_group_array(json_object(
	'id',id,'paidOn',paid_on,'recordedAt',created_at,'canLink',can_link))
	FROM (
		SELECT r.id,r.paid_on,r.created_at,
			r.user_id=?3 AND r.evidence='recorded'
				AND NOT r.original_currency_uncertain AS can_link
		FROM reimbursements r
		WHERE r.household_id=?1 AND r.debtor_id=?2 AND r.creditor_id=d.recipient_id
		  AND r.amount_minor=l.amount_minor AND r.voided_at IS NULL AND NOT ${HAS_FOREIGN_ALLOCATION}
		ORDER BY r.created_at DESC,r.id
	))`;
const unused = unappliedAmountSql("?1", "?2", "d.recipient_id");
const authorized = (actor: MemberActor) => `FROM redirect_status d
	JOIN settlements s ON s.id=d.settlement_id
	JOIN settlement_lines l ON l.settlement_id=s.id AND l.step=1
	WHERE s.household_id=?1 AND d.payer_id=?2 AND d.payer_id=(${actorParticipantIdSql(actor, "?1", "?3")})
	AND s.id=?4 AND d.last_signature_at IS NOT NULL`;
const context = (actor: MemberActor, id: string) => [
	actor.householdId,
	actor.participantId,
	actor.userId,
	id,
];

/** Never expose the payer's other transfers to a cosigner. */
export async function getRedirectReview(actor: MemberActor, id: string, db = getDatabase()) {
	const row = await db
		.prepare(
			`SELECT s.request_hash AS terms,d.last_signature_at AS approvedAt,
		(SELECT reason FROM settlement_blockers WHERE settlement_id=s.id LIMIT 1) AS blocker,
		${matches} AS matches,${unused} AS unappliedMinor ${authorized(actor)} AND d.resolution IS NULL`,
		)
		.bind(...context(actor, id))
		.first<{
			terms: string;
			approvedAt: string;
			blocker: string | null;
			matches: string;
			unappliedMinor: number;
		}>();
	if (!row) return null;
	return {
		token: await sha256Base64Url(JSON.stringify([id, actor.participantId, row])),
		blocker: row.blocker,
		matches: JSON.parse(row.matches) as Match[],
		unappliedMinor: row.unappliedMinor,
	};
}
export type RedirectReview = NonNullable<Awaited<ReturnType<typeof getRedirectReview>>>;

// One answer per agreement, even after a lost response or a subsequent reversal.
async function previous(actor: MemberActor, id: string, input: Decision, db: D1Database) {
	const row = await db
		.prepare(
			`SELECT d.resolution,d.reimbursement_id AS transferId,
		(SELECT paid_on FROM reimbursements WHERE id=d.reimbursement_id) AS paidOn
		${authorized(actor)} AND d.resolution IS NOT NULL`,
		)
		.bind(...context(actor, id))
		.first<{ resolution: string; transferId: string | null; paidOn: string | null }>();
	if (!row) return null;
	if (
		row.resolution !== input.resolution ||
		("paidOn" in input && row.paidOn !== input.paidOn) ||
		("transferId" in input && row.transferId !== input.transferId)
	)
		return { kind: "changed" } as const;
	return { kind: "saved", id, replayed: true } as const;
}

/** Approval never moves money. Only the sender can record a distinct transfer or
 * acknowledge a previous one. An outdated agreement can no longer reduce any debt. */
export function resolveRedirect(
	actor: MemberActor,
	id: string,
	input: Decision,
	db = getDatabase(),
): Promise<AgreementResult> {
	return safeDbCall(async () => {
		const review = await getRedirectReview(actor, id, db);
		if (!review) return (await previous(actor, id, input, db)) ?? ({ kind: "not_found" } as const);
		if (input.token !== review.token) return { kind: "changed" } as const;
		const at = new Date().toISOString();
		const statements: D1PreparedStatement[] = [];
		let transferId: string | null = null;
		if ("paidOn" in input) {
			if (actor.former && input.resolution !== "unapplied") return { kind: "changed" } as const;
			if (input.resolution !== (review.blocker ? "unapplied" : "applied"))
				return { kind: "changed" } as const;
			transferId = createId();
			// Check again while holding the write transaction. The resolution trigger
			// rejects a missing transfer and rolls the whole batch back on a stale debt.
			statements.push(
				db
					.prepare(
						`INSERT INTO reimbursements
				(id,household_id,user_id,debtor_id,creditor_id,idempotency_key,request_hash,
				 amount_minor,created_at,paid_on)
				SELECT ?5,?1,?3,?2,d.recipient_id,' redirect:'||s.id,?6,l.amount_minor,?7,?8
				${authorized(actor)} AND d.resolution IS NULL AND ${matches}=?9 AND ${unused}=?10`,
					)
					.bind(
						...context(actor, id),
						transferId,
						input.token,
						at,
						input.paidOn,
						JSON.stringify(review.matches),
						review.unappliedMinor,
					),
			);
		} else if (input.resolution === "recorded") {
			if (!review.matches.some((m) => m.id === input.transferId && m.canLink))
				return { kind: "changed" } as const;
			transferId = input.transferId;
		}
		statements.push(
			db
				.prepare(
					`UPDATE settlement_redirects SET resolution=?, reimbursement_id=?, resolved_at=?
			WHERE settlement_id=?`,
				)
				.bind(input.resolution, transferId, at, id),
		);
		try {
			await ledgerActorBatch(db, actor, at, statements);
			return { kind: "saved", id, replayed: false } as const;
		} catch (error) {
			if (isExpenseActorForbidden(error)) return { kind: "forbidden" } as const;
			const replay = await previous(actor, id, input, db);
			if (replay) return replay;
			if (/settlement_(changed|invalid)/.test(String(error))) return { kind: "changed" } as const;
			throw error;
		}
	});
}
