import { afterEach, describe, expect, it, vi } from "vitest";
import * as bindingsModule from "@/lib/db/bindings";
import { findRecordedBulkPayment, previewBulkPayment } from "@/lib/db/bulk-payments";
import { findDebtBreakdown } from "@/lib/db/debt-breakdown";
import { expenseActorBatch } from "@/lib/db/expense-history";
import { paymentReview } from "@/lib/const/payment-proofs";
import { authorizeSharePaymentProofUpload, updateShareStatus } from "@/lib/db/expense-shares";
import { findExpenseById, updateExpense } from "@/lib/db/expenses";
import { getMonthlyStatement, UnsupportedStatementCurrency } from "@/lib/db/monthly-statement";
import { readFinancialExport, UnsupportedExportCurrency } from "@/lib/db/financial-export";
import { findReimbursementProof } from "@/lib/db/reimbursements";
import {
	findSimilarTransfers,
	findTransferDetail,
	findUnappliedMoney,
	listTransfers,
} from "@/lib/db/transfer-history";
import {
	applyTransfer,
	findTransfer,
	previewTransferApplication,
	releaseAllocation,
} from "@/lib/db/transfers";
import { resolveReviewedShare, setActorPaymentStatus } from "@/lib/services/reimbursements";
import type { MemberActor } from "@/lib/types/actor";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import {
	applyMigrations,
	createUnmigratedTestBindings,
	migrationFiles,
	type TestBindings,
} from "../fixtures/miniflare";

const CREATED = "2026-02-01T10:00:00.000Z";
const PAID = "2026-02-03T10:00:00.000Z";
const LATER = "2026-02-05T10:00:00.000Z";
const LEDGER = "0030_reimbursement_ledger.sql";
const confirmation = (count: number, total: number) => `v1.${count}.${total}.${"a".repeat(43)}`;
const COMPLETE_BULK = confirmation(2, 700);
const PARTIAL_BULK = confirmation(3, 900);
/** Workers before the peso-only checks could pay expenses in two currencies together. */
const MIXED_BULK = confirmation(2, 250);
const PARTIAL_MIXED_BULK = confirmation(2, 75);
const MIXED_REOPENED = confirmation(2, 3_050);
const MIXED_AT = "2026-02-03T11:00:00.000Z";
const ALVARO: MemberActor = {
	householdId: TEST_HOUSEHOLD_ID,
	participantId: "participant_alvaro",
	userId: "user_alvaro",
};

interface LegacyShare {
	bulkPaymentId?: string;
	currency?: string;
	debtor?: string;
	deletedAt?: string;
	/** Whoever created an expense could record shares that someone else had already paid. */
	markedBy?: string;
	paidAt?: string | null;
	partialMinor?: number;
	shareMinor: number;
}

/** Shares as Workers before the ledger left them. Everything is owed to Camila. */
const LEGACY: Record<string, LegacyShare> = {
	"bulk-a": { bulkPaymentId: COMPLETE_BULK, paidAt: PAID, shareMinor: 300 },
	"bulk-b": { bulkPaymentId: COMPLETE_BULK, paidAt: PAID, shareMinor: 400 },
	"bulk-left": { bulkPaymentId: PARTIAL_BULK, paidAt: PAID, shareMinor: 500 },
	"bulk-old": { bulkPaymentId: "6f1c7a2e", paidAt: PAID, shareMinor: 150 },
	/** What is left is as much as the complete payment of 700, but this one was for 1,200. */
	"bulk-proof": { bulkPaymentId: `${confirmation(2, 1_200)}.proof`, paidAt: PAID, shareMinor: 700 },
	deleted: { deletedAt: LATER, paidAt: PAID, shareMinor: 600 },
	"foreign-clp": { bulkPaymentId: MIXED_BULK, paidAt: PAID, shareMinor: 200 },
	"foreign-left": {
		bulkPaymentId: PARTIAL_MIXED_BULK,
		currency: "USD",
		paidAt: PAID,
		shareMinor: 50,
	},
	"foreign-usd": { bulkPaymentId: MIXED_BULK, currency: "USD", paidAt: PAID, shareMinor: 50 },
	former: { debtor: "participant_old", paidAt: PAID, shareMinor: 250 },
	initial: { markedBy: "user_camila", paidAt: CREATED, shareMinor: 800 },
	marked: { paidAt: PAID, shareMinor: 1_000 },
	mixed: { paidAt: PAID, partialMinor: 100, shareMinor: 500 },
	owed: { paidAt: PAID, shareMinor: 500 },
	reopened: { paidAt: PAID, shareMinor: 400 },
	"split-clp": { shareMinor: 3_000 },
	"split-usd": { currency: "USD", shareMinor: 50 },
};

describe("backfill of payments made before the transfer ledger", () => {
	let bindings: TestBindings;
	let database: D1Database;
	let before: Awaited<ReturnType<typeof visibleState>>;

	const rows = async (sql: string) => (await database.prepare(sql).all()).results;

	async function upgrade({
		foreignAllocations = true,
		repeatedPayment = false,
		reopenMixed = false,
	} = {}) {
		bindings = await createUnmigratedTestBindings();
		database = bindings.database;
		vi.spyOn(bindingsModule, "getDatabase").mockReturnValue(database);
		const files = await migrationFiles();
		await applyMigrations(
			database,
			files.filter((file) => file < LEDGER),
		);
		await insertTestHousehold(database, TEST_HOUSEHOLD_ID, "Casa", "");
		await database.batch(
			["alvaro", "camila", "old"].map((slug, index) =>
				database
					.prepare(
						`INSERT INTO participants (id, name, slug, sort_order, active, created_at, updated_at, household_id)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.bind(
						`participant_${slug}`,
						slug,
						slug,
						index + 1,
						slug === "old" ? 0 : 1,
						CREATED,
						CREATED,
						TEST_HOUSEHOLD_ID,
					),
			),
		);
		for (const name of ["alvaro", "camila"])
			await insertTestUser(database, {
				displayName: name,
				id: `user_${name}`,
				participantId: `participant_${name}`,
			});
		for (const [id, share] of Object.entries(LEGACY)) {
			// Keep the reopened USD share in history even in a CLP-only ledger.
			if (!foreignAllocations && id.startsWith("foreign-")) continue;
			await insertLegacyShare(id, share);
		}
		await database.batch([
			// Only the share history still ties the reopened foreign expense to this bulk payment.
			database
				.prepare(
					`INSERT INTO expense_history_actor (singleton, user_id, occurred_at, participant_id)
					 VALUES (1, 'user_alvaro', ?, 'participant_alvaro')`,
				)
				.bind(MIXED_AT),
			database
				.prepare(
					`UPDATE expense_shares SET status = 'paid', paid_at = ?, updated_at = ?,
					 marked_by_user_id = 'user_alvaro', bulk_payment_id = ?, bulk_paid_minor = share_amount_minor
					 WHERE expense_id IN ('split-clp', 'split-usd')`,
				)
				.bind(MIXED_AT, MIXED_AT, MIXED_REOPENED),
			database.prepare("DELETE FROM expense_history_actor WHERE singleton = 1"),
			database
				.prepare(
					`UPDATE expense_shares SET status = 'pending', paid_at = NULL, updated_at = ?,
					 marked_by_user_id = NULL, bulk_payment_id = NULL, bulk_paid_minor = NULL
					 WHERE expense_id = 'split-usd'`,
				)
				.bind(LATER),
			database.prepare("UPDATE expenses SET deleted_at = ? WHERE id = 'split-usd'").bind(LATER),
			// Both corrections left the original manual payment only in expense history.
			database.prepare("DELETE FROM expense_shares WHERE id = 'share-owed'"),
			database
				.prepare("UPDATE expenses SET amount_minor = 900, updated_at = ? WHERE id = 'owed'")
				.bind(LATER),
			database
				.prepare(
					`INSERT INTO expense_shares
					 (id, expense_id, participant_id, share_amount_minor, status, paid_to_participant_id,
					  created_at, updated_at)
					 VALUES ('corrected-owed', 'owed', 'participant_alvaro', 900, 'pending',
					         'participant_camila', ?, ?)`,
				)
				.bind(LATER, LATER),
			database
				.prepare(
					`UPDATE expense_shares SET status = 'pending', paid_at = NULL,
					 marked_by_user_id = NULL, updated_at = ? WHERE id = 'share-reopened'`,
				)
				.bind(LATER),
			database
				.prepare(
					`INSERT INTO reimbursements (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor, remaining_minor, created_at, household_id)
					 VALUES ('exact', 'user_alvaro', 'participant_alvaro', 'participant_camila', 'client-key', 'h', 100, 100, 400, ?, ?)`,
				)
				.bind(CREATED, TEST_HOUSEHOLD_ID),
			database.prepare(
				`INSERT INTO reimbursement_allocations (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor)
				 VALUES ('exact', 'mixed', 'share-mixed', 100, 400)`,
			),
			database
				.prepare(
					`INSERT INTO expense_share_payment_proofs (share_id, object_key, filename, content_type, size_bytes, uploaded_by_user_id, uploaded_at)
					 VALUES ('share-marked', 'payment-proofs/first.png', 'primero.png', 'image/png', 3, 'user_alvaro', ?)`,
				)
				.bind(PAID),
			database
				.prepare(
					`UPDATE expense_share_payment_proofs SET object_key = 'payment-proofs/marked.png',
					 filename = 'pago.png', uploaded_at = ? WHERE share_id = 'share-marked'`,
				)
				.bind(LATER),
		]);
		if (repeatedPayment) {
			// The old app could not reapply the 500 after reopening the share. A later
			// mark can mean the same bank transfer, even when both records survive.
			await insertLegacyShare("again", { paidAt: "2026-03-01T02:30:00.000Z", shareMinor: 500 });
			await database.batch([
				database
					.prepare(
						`INSERT INTO reimbursements (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor, applied_minor, remaining_minor, created_at, household_id)
					 VALUES ('first', 'user_alvaro', 'participant_alvaro', 'participant_camila', 'first-key', 'h', 500, 500, 0, ?, ?)`,
					)
					.bind(PAID, TEST_HOUSEHOLD_ID),
				database
					.prepare(
						`INSERT INTO reimbursement_allocations (reimbursement_id, expense_id, share_id, amount_minor, remaining_minor, reversed_at, reversed_by_user_id)
					 VALUES ('first', 'again', 'share-again', 500, 0, ?, 'user_alvaro')`,
					)
					.bind(LATER),
			]);
		}
		if (reopenMixed) {
			// On 0029 the first 100 was an exact transfer. Only the 400 mark was undone.
			const at = "2026-03-01T03:00:00.000Z";
			await expenseActorBatch(database, TEST_HOUSEHOLD_ID, ALVARO.userId, at, [
				database
					.prepare(
						`UPDATE expense_shares SET status = 'pending', paid_at = NULL, marked_by_user_id = NULL,
					 updated_at = ? WHERE id = 'share-mixed'`,
					)
					.bind(at),
			]);
		}
		before = await visibleState();
		await applyMigrations(database, [
			LEDGER,
			"0031_payment_decisions.sql",
			"0032_debt_offsets.sql",
			"0033_settlement_redirects.sql",
			"0034_household_departures.sql",
		]);
	}

	afterEach(() => {
		vi.restoreAllMocks();
		return bindings.dispose();
	});

	async function insertLegacyShare(id: string, share: LegacyShare) {
		const paidAt = share.paidAt ?? null;
		await database.batch([
			database
				.prepare(
					`INSERT INTO expenses (id, household_id, name, amount_minor, currency, expense_date, kind_id, split_mode, paid_by_participant_id, created_by_user_id, created_at, updated_at, deleted_at)
					 VALUES (?, ?, ?, ?, ?, '2026-02-01', 'kind-other', 'custom', 'participant_camila', 'user_camila', ?, ?, ?)`,
				)
				.bind(
					id,
					TEST_HOUSEHOLD_ID,
					id,
					share.shareMinor,
					share.currency ?? "CLP",
					CREATED,
					CREATED,
					share.deletedAt ?? null,
				),
			database
				.prepare(
					`INSERT INTO expense_shares (id, expense_id, participant_id, share_amount_minor, status, paid_to_participant_id, paid_at, marked_by_user_id, created_at, updated_at, bulk_payment_id, bulk_paid_minor, partial_paid_minor)
					 VALUES (?, ?, ?, ?, ?, 'participant_camila', ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					`share-${id}`,
					id,
					share.debtor ?? "participant_alvaro",
					share.shareMinor,
					paidAt ? "paid" : "pending",
					paidAt,
					paidAt ? (share.markedBy ?? "user_alvaro") : null,
					CREATED,
					paidAt ?? CREATED,
					share.bulkPaymentId ?? null,
					share.bulkPaymentId ? share.shareMinor : null,
					share.partialMinor ?? 0,
				),
		]);
	}

	const visibleState = async () => ({
		expenses: await rows("SELECT * FROM expenses ORDER BY id"),
		history: await rows("SELECT * FROM expense_history ORDER BY id"),
		proofs: await rows("SELECT * FROM expense_share_payment_proofs"),
		shares: await rows("SELECT * FROM expense_shares ORDER BY id"),
	});

	const setStatus = async (share: string, status: "paid" | "pending", at: string) => {
		const actor = { id: ALVARO.userId, participantId: ALVARO.participantId };
		const access = (
			await authorizeSharePaymentProofUpload(TEST_HOUSEHOLD_ID, share, actor, database)
		).unwrap();
		const reviewed = access.kind === "allowed" ? access.target.share : undefined;
		return (
			await updateShareStatus(
				TEST_HOUSEHOLD_ID,
				share,
				status,
				actor,
				database,
				new Date(at),
				reviewed?.remainingMinor,
				reviewed ? paymentReview(reviewed) : undefined,
			)
		).unwrap();
	};

	const paymentHistory = (expenseId: string) =>
		rows(
			`SELECT action, actor_user_id AS actor, occurred_at AS at,
			        json_extract(after_json, '$.amountMinor') AS amount,
			        json_extract(after_json, '$.reimbursementId') AS transfer
			 FROM expense_history WHERE expense_id = '${expenseId}' AND action LIKE 'reimbursement%'
			 ORDER BY id`,
		);

	const rebuilt = () =>
		rows(
			`SELECT r.source, r.evidence, r.amount_minor AS amount, r.created_at AS at, r.paid_on AS paidOn,
			        r.debtor_id AS debtor, group_concat(a.expense_id) AS expenses
			 FROM reimbursements r JOIN reimbursement_allocations a ON a.reimbursement_id = r.id
			 WHERE r.evidence <> 'recorded' GROUP BY r.id ORDER BY expenses`,
		);

	it.each([
		["owed", undefined, 900],
		["reopened", "share-reopened", 400],
	] as const)(
		"requires a fresh decision after a pre-ledger correction to %s",
		async (id, oldShareId, amount) => {
			await upgrade();
			// A replaced share needs its current ID. A reopened share still has the old ID.
			expect(
				(await setActorPaymentStatus(id, "paid", ALVARO, undefined, oldShareId)).unwrap().kind,
			).toBe("changed");
			const { shares } = (await findExpenseById(TEST_HOUSEHOLD_ID, id, database)).unwrap()!;
			const share = shares[0];
			expect(share.remainingMinor).toBe(amount);
			expect(
				(
					await setActorPaymentStatus(id, "paid", ALVARO, amount, share.id, paymentReview(share))
				).unwrap().kind,
			).toBe("updated");
			expect(
				await rows(`SELECT amount_minor FROM reimbursement_allocations WHERE expense_id = '${id}'`),
			).toEqual([{ amount_minor: amount }]);
		},
	);

	it("keeps a proof replaced before the ledger safe from an old upload retry", async () => {
		await upgrade();
		const {
			shares: [share],
		} = (await findExpenseById(TEST_HOUSEHOLD_ID, "marked", database)).unwrap()!;
		expect((await resolveReviewedShare("marked", ALVARO, share.id)).unwrap().kind).toBe("changed");
		expect(
			(await resolveReviewedShare("marked", ALVARO, share.id, paymentReview(share))).unwrap().kind,
		).toBe("current");
	});

	it("gives every paid share its transfer, without changing anything people see", async () => {
		await upgrade();
		expect(await visibleState()).toEqual(before);
		expect(await rows("SELECT id FROM reimbursements WHERE evidence = 'recorded'")).toEqual([
			{ id: "exact" },
		]);

		const transfer = (
			expenses: string,
			amount: number,
			source: string,
			overrides: Record<string, unknown> = {},
		) => ({
			amount,
			at: PAID,
			debtor: "participant_alvaro",
			evidence: "reconstructed",
			expenses,
			paidOn: null,
			source,
			...overrides,
		});
		const unverified = { evidence: "reconstructed_unverified" };
		expect(await rebuilt()).toEqual([
			transfer("bulk-a,bulk-b", 700, "bulk"),
			transfer("bulk-left", 500, "bulk", unverified),
			transfer("bulk-old", 150, "bulk", unverified),
			transfer("bulk-proof", 700, "bulk", unverified),
			transfer("deleted", 600, "mark"),
			transfer("foreign-clp,foreign-usd", 250, "bulk"),
			transfer("foreign-left", 50, "bulk", unverified),
			transfer("former", 250, "mark", { debtor: "participant_old" }),
			transfer("initial", 800, "initial", { at: CREATED }),
			transfer("marked", 1_000, "mark"),
			// Only what the mark added. The exact transfer had already paid the rest.
			transfer("mixed", 400, "mark"),
			transfer("split-clp", 3_000, "bulk", { ...unverified, at: MIXED_AT }),
		]);
		expect(await rows("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")).toEqual(
			[],
		);
		expect(
			await rows(
				`SELECT a.expense_id FROM reimbursement_proofs p
				 JOIN reimbursement_allocations a ON a.reimbursement_id = p.reimbursement_id`,
			),
		).toEqual([{ expense_id: "marked" }]);
		expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
	});

	it("records each later application of an older payment in the history, like a new one", async () => {
		await upgrade();
		const days = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"];
		const at = days.map((day) => `${day}T10:00:00.000Z`);
		// Camila recorded one of these payments. Álvaro is who reopens and applies both.
		for (const [expense, amount] of [
			["initial", 800],
			["bulk-left", 500],
		] as const) {
			const [original] = await rows(
				`SELECT r.* FROM reimbursements r JOIN reimbursement_allocations a
				 ON a.reimbursement_id = r.id WHERE a.expense_id = '${expense}'`,
			);
			expect(await paymentHistory(expense)).toEqual([]);
			await setStatus(`share-${expense}`, "pending", at[0]);
			await setStatus(`share-${expense}`, "paid", at[1]);
			await setStatus(`share-${expense}`, "pending", at[2]);
			await setStatus(`share-${expense}`, "paid", at[3]);
			const event = (action: string, time: string) => ({
				action: `reimbursement_${action}`,
				actor: ALVARO.userId,
				amount,
				at: time,
				transfer: original.id,
			});
			expect(await paymentHistory(expense)).toEqual([
				event("reversed", at[0]),
				event("recorded", at[1]),
				event("reversed", at[2]),
				event("recorded", at[3]),
			]);
			// Still the same payment, with the date and the person it was first recorded with.
			expect(await rows(`SELECT * FROM reimbursements WHERE id = '${original.id}'`)).toEqual([
				original,
			]);
		}
	});

	it("records an older payment applied to another expense, next to a new payment", async () => {
		await upgrade();
		const [{ id }] = await rows(
			`SELECT reimbursement_id AS id FROM reimbursement_allocations WHERE expense_id = 'marked'`,
		);
		const transferId = String(id);
		const transfer = (await findTransfer(TEST_HOUSEHOLD_ID, transferId, database)).unwrap()!;
		const allocationId = transfer.allocations[0].id;
		(
			await releaseAllocation(ALVARO, { allocationId, remainingMinor: 0, transferId }, database)
		).unwrap();
		await setStatus("share-mixed", "pending", LATER);

		const input = { expenseIds: ["mixed", "owed"], transferId };
		const preview = (await previewTransferApplication(ALVARO, input, database)).unwrap();
		if (preview.kind !== "preview") throw new Error("Expected a preview.");
		const confirmed = { ...input, confirmationToken: preview.confirmationToken! };
		for (const replayed of [false, true])
			expect((await applyTransfer(ALVARO, confirmed, database)).unwrap()).toMatchObject({
				kind: "done",
				replayed,
			});
		await setStatus("corrected-owed", "paid", "2026-03-01T10:00:00.000Z");

		// Moving the transfer does not move the proof originally attached to the share.
		const proof = async (expense: string) =>
			(await findReimbursementProof(ALVARO, expense, transferId, database)).unwrap();
		expect(await proof("marked")).toMatchObject({ filename: "pago.png" });
		expect(await proof("mixed")).toBeNull();
		const proofAttached = async (expense: string) =>
			(await findExpenseById(TEST_HOUSEHOLD_ID, expense, database))
				.unwrap()!
				.reimbursements!.find(({ id }) => id === transferId)?.proofAttached;
		expect([await proofAttached("marked"), await proofAttached("mixed")]).toEqual([true, false]);
		await database
			.prepare("UPDATE participants SET active = 0 WHERE id = ?")
			.bind(ALVARO.participantId)
			.run();
		expect(await proof("marked")).toBeNull();

		const recorded = async (expense: string) =>
			(await paymentHistory(expense)).filter(({ action }) => action === "reimbursement_recorded");
		expect(await recorded("mixed")).toMatchObject([
			// The exact payment was already in the history before the upgrade.
			{ amount: 100, transfer: "exact" },
			{ actor: ALVARO.userId, amount: 400, transfer: transferId },
		]);
		const owed = await recorded("owed");
		expect(owed).toMatchObject([
			{ actor: ALVARO.userId, amount: 600, transfer: transferId },
			{ actor: ALVARO.userId, amount: 300 },
		]);
		expect(
			await rows(`SELECT evidence FROM reimbursements WHERE id = '${owed[1].transfer}'`),
		).toEqual([{ evidence: "recorded" }]);
		expect(await rows("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")).toEqual(
			[],
		);
	});

	it("never treats an older payment in two currencies as pesos to use elsewhere", async () => {
		await upgrade();
		const statement = await getMonthlyStatement(ALVARO, "2026-02", database);
		expect(statement.err && statement.val.cause).toBeInstanceOf(UnsupportedStatementCurrency);
		const [{ id }] = await rows(
			`SELECT reimbursement_id AS id FROM reimbursement_allocations WHERE expense_id = 'foreign-usd'`,
		);
		const transferId = String(id);
		const original = (await findTransfer(TEST_HOUSEHOLD_ID, transferId, database)).unwrap()!;
		const unsupported = { kind: "unsupported_currency" };
		// The 250 add up two currencies. A retry still finds the payment, but says so.
		const retry = async () =>
			(await findRecordedBulkPayment(ALVARO, "participant_camila", MIXED_BULK, database)).unwrap();
		const recorded = {
			amountPaidMinor: 250,
			paidExpenseCount: 2,
			replayed: true,
			unsupportedCurrency: true,
		};
		expect(await retry()).toMatchObject({ ...recorded, unappliedMinor: 0 });

		expect(await setStatus("share-foreign-usd", "pending", LATER)).toEqual(unsupported);
		const relabeled = await updateExpense(
			TEST_HOUSEHOLD_ID,
			"foreign-usd",
			{
				amountMinor: 50,
				currency: "CLP",
				expenseDate: "2026-02-01",
				kindId: "kind-other",
				name: "foreign-usd",
				paidByParticipantId: "participant_camila",
				participantIds: ["participant_alvaro"],
				resetPaidReimbursements: true,
			},
			{ householdRole: "admin", source: "session", userId: "user_camila" },
			database,
		);
		expect(relabeled.unwrap()).toEqual(unsupported);
		expect((await findTransfer(TEST_HOUSEHOLD_ID, transferId, database)).unwrap()).toEqual(
			original,
		);

		// The peso share can be reopened. What it frees is not offered for any other expense.
		await setStatus("share-foreign-clp", "pending", LATER);
		const released = (await findTransfer(TEST_HOUSEHOLD_ID, transferId, database)).unwrap()!;
		expect(released).toMatchObject({ unappliedMinor: 200, unsupportedCurrency: true });
		expect((await findUnappliedMoney(ALVARO, database)).unwrap()).toEqual({});
		expect(await retry()).toMatchObject({ ...recorded, unappliedMinor: 200 });
		const pending = await previewBulkPayment(
			TEST_HOUSEHOLD_ID,
			ALVARO.participantId,
			"participant_camila",
			database,
		);
		expect(pending.unwrap()).toMatchObject({ totalAmountMinor: 1_500, unapplied: null });
		const breakdown = await findDebtBreakdown(
			{
				callerParticipantId: ALVARO.participantId,
				counterpartyId: "participant_camila",
				direction: "owed_by_caller",
				householdId: TEST_HOUSEHOLD_ID,
				page: 1,
				pageSize: 25,
			},
			database,
		);
		expect(breakdown.unwrap()).toMatchObject({ totalAmountMinor: 1_500, unappliedMinor: 0 });
		expect((await previewTransferApplication(ALVARO, { transferId }, database)).unwrap()).toEqual(
			unsupported,
		);

		// Paying that same share again is still the same payment.
		await setStatus("share-foreign-clp", "paid", "2026-03-01T10:00:00.000Z");
		expect((await findTransfer(TEST_HOUSEHOLD_ID, transferId, database)).unwrap()).toMatchObject({
			appliedMinor: 250,
			unappliedMinor: 0,
		});
	});

	it("reports documented pesos separately from historical confirmations and undated movements", async () => {
		await upgrade({ foreignAllocations: false, repeatedPayment: true });
		const read = async (month: string) =>
			(await getMonthlyStatement(ALVARO, month, database)).unwrap()!;
		const february = await read("2026-02");
		const march = await read("2026-03");
		expect(february.cash).toEqual([]);
		// Even the last undated mark (02:30 UTC on March 1) was made before the Santiago close.
		// Only the corrected share of 900 and the reopened share of 400 are still due.
		expect(february.owed.closing.amountMinor).toBe(1_300);
		expect(
			february.counterparties.flatMap((p) => p.lines).every((line) => line.uncoveredMinor === 0),
		).toBe(true);
		expect(march.owed.opening).toEqual(february.owed.closing);
		expect(march.counterparties.flatMap((p) => p.lines)).toHaveLength(2);
		expect(march.undated).toEqual([]);
		expect(march.sent).toMatchObject({ datedMinor: 0, undatedMinor: 0, unappliedMinor: 500 });
		const records = (expense: string) =>
			february.undated.filter((payment) =>
				payment.allocations.some((a) => a.expenseId === expense),
			);
		expect(records("again")).toHaveLength(2);
		expect(march.reserved.find((payment) => payment.id === "first")?.allocations[0]).toMatchObject({
			releaseReason: null,
			releasedAt: LATER,
		});
		expect(records("bulk-a")[0]).toMatchObject({ amountMinor: 700, appliedMinor: 700 });
		expect(records("bulk-a")[0].allocations).toHaveLength(2);
		expect(records("bulk-left")[0]).toMatchObject({
			amountMinor: 500,
			originalAmountMinor: 900,
			appliedMinor: 500,
			unappliedMinor: 0,
		});
		expect(records("bulk-old")[0]).toMatchObject({ originalAmountMinor: null });
		expect(records("split-clp")[0]).toMatchObject({
			amountMinor: 3000,
			originalAmountMinor: null,
			appliedMinor: 3000,
		});
		expect(JSON.stringify(february)).not.toMatch(
			/idempotencyKey|bulkPaymentId|proofs|client-key|first-key|v1\./,
		);
	});

	it("reports a pre-ledger reopening only to its parties, without turning it into money", async () => {
		await upgrade({ foreignAllocations: false, reopenMixed: true });
		const read = async (slug: string) =>
			(
				await getMonthlyStatement(
					{
						householdId: TEST_HOUSEHOLD_ID,
						participantId: "participant_" + slug,
						userId: "user_" + slug,
					},
					"2026-03",
					database,
				)
			).unwrap()!;
		for (const slug of ["alvaro", "camila"]) {
			const march = await read(slug);
			expect(march.changes).toMatchObject([
				{ expenseId: "mixed", participantId: ALVARO.participantId, revertedMinor: 400 },
			]);
			expect(march.adjustments).toEqual([]);
			expect(march.cash).toEqual([]);
			expect(march.undated).toEqual([]);
			expect(march.reserved.some((p) => p.allocations.some((a) => a.expenseId === "mixed"))).toBe(
				false,
			);
			expect(
				march.counterparties.flatMap((p) => p.lines).find((l) => l.share.expenseId === "mixed")
					?.closing.amountMinor,
			).toBe(400);
		}
		await insertTestUser(database, { id: "user_sofia", participantId: "participant_sofia" });
		expect((await read("sofia")).changes).toEqual([]);
	});

	it("dates a new application of reconstructed money without inventing a cash movement", async () => {
		await upgrade({ foreignAllocations: false });
		const share = "share-bulk-left";
		const reopened = "2026-03-03T12:00:00.000Z";
		const reapplied = "2026-04-04T12:00:00.000Z";
		expect((await setStatus(share, "pending", reopened)).kind).toBe("updated");
		expect((await setStatus(share, "paid", reapplied)).kind).toBe("updated");
		const march = (await getMonthlyStatement(ALVARO, "2026-03", database)).unwrap()!;
		expect(march.changes).toEqual([]);
		expect(march.adjustments).toHaveLength(1);
		const april = (await getMonthlyStatement(ALVARO, "2026-04", database)).unwrap()!;
		expect(april).toMatchObject({
			cash: [],
			owed: { appliedMinor: 500 },
			adjustments: [
				{
					paidOn: null,
					evidence: "reconstructed_unverified",
					allocations: [{ releasedAt: reopened }, { appliedAt: reapplied }],
				},
			],
		});
	});

	it("still recognizes an older bulk payment after all of it is reopened", async () => {
		await upgrade();
		for (const share of ["share-bulk-a", "share-bulk-b"]) await setStatus(share, "pending", LATER);
		const found = await findRecordedBulkPayment(
			ALVARO,
			"participant_camila",
			COMPLETE_BULK,
			database,
		);
		expect(found.unwrap()).not.toHaveProperty("unsupportedCurrency");
		expect(found.unwrap()).toMatchObject({
			amountPaidMinor: 700,
			appliedMinor: 0,
			evidence: "reconstructed",
			paidExpenseCount: 2,
			recordedMinor: 700,
			replayed: true,
			unappliedMinor: 700,
		});
	});

	it("tells what was confirmed apart from what is still known of an older bulk payment", async () => {
		await upgrade();
		const mixed = await findRecordedBulkPayment(
			ALVARO,
			"participant_camila",
			MIXED_REOPENED,
			database,
		);
		expect(mixed.unwrap()).toMatchObject({
			amountPaidMinor: 3_050,
			unsupportedCurrency: true,
			recordedMinor: 3_000,
			appliedMinor: 3_000,
			unappliedMinor: 0,
		});
		const retry = async () =>
			(
				await findRecordedBulkPayment(ALVARO, "participant_camila", PARTIAL_BULK, database)
			).unwrap();
		// 400 of the 900 left no trace, so they are neither applied nor unapplied.
		const known = {
			amountPaidMinor: 900,
			evidence: "reconstructed_unverified",
			paidExpenseCount: 3,
			recordedMinor: 500,
		};
		expect(await retry()).toMatchObject({
			...known,
			appliedMinor: 500,
			heldMinor: 0,
			unappliedMinor: 0,
		});
		await setStatus("share-bulk-left", "pending", LATER);
		expect(await retry()).toMatchObject({ ...known, appliedMinor: 0, unappliedMinor: 500 });

		// Knowing the original never makes the 400 available.
		const money = (await findUnappliedMoney(ALVARO, database)).unwrap().participant_camila;
		expect(money).toEqual({ amountMinor: 500, transferIds: [expect.any(String)] });
		const detail = await findTransferDetail(ALVARO, money.transferIds[0], database);
		expect(detail.unwrap()).toMatchObject({
			amountMinor: 500,
			originalAmountMinor: 900,
			unappliedMinor: 500,
		});
	});

	it("exports the confirmed total without adding undocumented money to the ledger", async () => {
		await upgrade();
		const mixed = await readFinancialExport(ALVARO, "personal", database);
		expect(mixed.err && mixed.val.cause).toBeInstanceOf(UnsupportedExportCurrency);

		// Use a peso-only copy of the fixture for the two export scopes.
		await database.batch([
			database.prepare("UPDATE expenses SET currency = 'CLP' WHERE currency = 'USD'"),
			database
				.prepare("UPDATE participants SET role = 'admin' WHERE id = ?")
				.bind(ALVARO.participantId),
		]);
		const exported = async (scope: "personal" | "household") => {
			const snapshot = (await readFinancialExport(ALVARO, scope, database)).unwrap()!;
			expect(JSON.stringify(snapshot)).not.toContain(PARTIAL_BULK);
			return snapshot.data.transferencias;
		};
		const personal = await exported("personal");
		const partial = personal.find((row) => row.monto_clp === 500)!;
		expect(partial).toMatchObject({
			monto_original_clp: 900,
			aplicado_clp: 500,
			retenido_clp: 0,
			sin_aplicar_clp: 0,
		});
		expect(personal.find((row) => row.monto_clp === 150)).toMatchObject({
			monto_original_clp: null,
		});
		expect(personal.find((row) => row.id === "exact")).toMatchObject({ monto_original_clp: 100 });
		expect(personal.find((row) => row.monto_clp === 3_000)).toMatchObject({
			monto_original_clp: null,
		});

		await setStatus("share-bulk-left", "pending", LATER);
		const household = await exported("household");
		expect(household.find((row) => row.id === partial.id)).toMatchObject({
			monto_clp: 500,
			monto_original_clp: 900,
			aplicado_clp: 0,
			retenido_clp: 0,
			sin_aplicar_clp: 500,
		});
	});

	const similarTo = async (amountMinor: number, paidOn: string) =>
		(
			await findSimilarTransfers(
				ALVARO,
				{ amountMinor, paidOn, paidToParticipantId: "participant_camila" },
				database,
			)
		).unwrap();

	it("shows and compares what an older bulk payment was confirmed for, not what is left", async () => {
		await upgrade();
		const { transfers } = (
			await listTransfers(ALVARO, { filter: "all", page: 1 }, database)
		).unwrap();
		const byExpense = new Map(
			transfers.flatMap((transfer) =>
				transfer.expenseNames.map((name) => [name, transfer] as const),
			),
		);
		const id = (expense: string) => byExpense.get(expense)!.id;
		// Undefined when the amount already is the original. Null when nobody can tell it in pesos.
		for (const [expense, amountMinor, originalAmountMinor] of [
			["bulk-a", 700, undefined],
			["bulk-left", 500, 900],
			["bulk-old", 150, null],
			["bulk-proof", 700, 1_200],
			["foreign-left", 50, null],
			["split-clp", 3_000, null],
			["marked", 1_000, undefined],
		] as const) {
			const summary = byExpense.get(expense)!;
			const detail = (await findTransferDetail(ALVARO, summary.id, database)).unwrap()!;
			for (const shown of [summary, detail]) {
				expect([expense, shown.amountMinor, shown.originalAmountMinor]).toEqual([
					expense,
					amountMinor,
					originalAmountMinor,
				]);
				// The key holds the confirmation itself, so it stays on the server.
				expect(shown).not.toHaveProperty("idempotencyKey");
			}
		}

		const day = "2026-02-03";
		const warnings: [number, string[]][] = [
			[900, ["bulk-left"]],
			[500, []],
			[1_200, ["bulk-proof"]],
			[700, ["bulk-a"]],
			// Its original amount is unknown, so what is left is the only hint.
			[150, ["bulk-old"]],
			[75, []],
			[50, []],
			[3_050, []],
		];
		for (const [amountMinor, expected] of warnings)
			expect([amountMinor, (await similarTo(amountMinor, day)).similar]).toEqual([
				amountMinor,
				expected.map((expense) => ({ id: id(expense), paidOn: null, recordedAt: PAID })),
			]);
		expect((await similarTo(900, "2026-02-04")).similar).toEqual([]);
		expect((await similarTo(3_000, day)).similar).toEqual([
			{ id: id("split-clp"), paidOn: null, recordedAt: MIXED_AT },
		]);
	});

	it("finds a similar payment behind many newer ones without a date", async () => {
		await upgrade();
		const [{ id: older }] = await rows(
			`SELECT reimbursement_id AS id FROM reimbursement_allocations WHERE expense_id = 'bulk-left'`,
		);
		await database
			.prepare(
				`WITH RECURSIVE numbers (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM numbers WHERE n < 51)
				 INSERT INTO reimbursements
				   (id, user_id, debtor_id, creditor_id, idempotency_key, request_hash, amount_minor,
				    created_at, household_id, paid_on)
				 SELECT 'newer-' || n, 'user_alvaro', 'participant_alvaro', 'participant_camila',
				        'newer-' || n, '', 900,
				        CASE n WHEN 0 THEN '2026-03-10T10:00:00.000Z' ELSE '2026-06-01T10:00:00.000Z' END,
				        ?, CASE n WHEN 0 THEN '2026-03-10' END
				 FROM numbers`,
			)
			.bind(TEST_HOUSEHOLD_ID)
			.run();
		const dated = await similarTo(900, "2026-03-10");
		expect(dated.similar.map(({ id }) => id)).toEqual(["newer-0"]);
		expect((await similarTo(900, "2026-02-03")).similar.map(({ id }) => id)).toEqual([older]);
	});
});
