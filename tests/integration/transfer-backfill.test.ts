import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findRecordedBulkPayment } from "@/lib/db/bulk-payments";
import { updateShareStatus } from "@/lib/db/expense-shares";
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
const BACKFILL = "0031_backfill_legacy_transfers.sql";
const confirmation = (count: number, total: number) => `v1.${count}.${total}.${"a".repeat(43)}`;
const COMPLETE_BULK = confirmation(2, 700);
const PARTIAL_BULK = confirmation(3, 900);

interface LegacyShare {
	bulkPaymentId?: string;
	debtor?: string;
	deletedAt?: string;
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
	deleted: { deletedAt: LATER, paidAt: PAID, shareMinor: 600 },
	former: { debtor: "participant_old", paidAt: PAID, shareMinor: 250 },
	initial: { paidAt: CREATED, shareMinor: 800 },
	marked: { paidAt: PAID, shareMinor: 1_000 },
	mixed: { paidAt: PAID, partialMinor: 100, shareMinor: 500 },
	owed: { paidAt: null, shareMinor: 900 },
	recorded: { paidAt: null, shareMinor: 70 },
};

describe("backfill of payments made before the transfer ledger", () => {
	let bindings: TestBindings;
	let database: D1Database;

	const rows = async (sql: string) => (await database.prepare(sql).all()).results;

	beforeEach(async () => {
		bindings = await createUnmigratedTestBindings();
		database = bindings.database;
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
		for (const [id, share] of Object.entries(LEGACY)) await insertLegacyShare(id, share);
		await database.batch([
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
					 VALUES ('share-marked', 'payment-proofs/marked.png', 'pago.png', 'image/png', 3, 'user_alvaro', ?)`,
				)
				.bind(LATER),
		]);
		await applyMigrations(database, [LEDGER]);
		// Paid between both releases, so the ledger already has its transfer.
		(
			await updateShareStatus(
				TEST_HOUSEHOLD_ID,
				"share-recorded",
				"paid",
				{ id: "user_alvaro", participantId: "participant_alvaro" },
				database,
			)
		).unwrap();
	});

	afterEach(() => bindings.dispose());

	async function insertLegacyShare(id: string, share: LegacyShare) {
		const paidAt = share.paidAt ?? null;
		await database.batch([
			database
				.prepare(
					`INSERT INTO expenses (id, household_id, name, amount_minor, currency, expense_date, kind_id, split_mode, paid_by_participant_id, created_by_user_id, created_at, updated_at, deleted_at)
					 VALUES (?, ?, ?, ?, 'CLP', '2026-02-01', 'kind-other', 'custom', 'participant_camila', 'user_camila', ?, ?, ?)`,
				)
				.bind(
					id,
					TEST_HOUSEHOLD_ID,
					id,
					share.shareMinor,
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
					paidAt ? "user_alvaro" : null,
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
		recorded: await rows("SELECT * FROM reimbursements WHERE evidence = 'recorded' ORDER BY id"),
		shares: await rows("SELECT * FROM expense_shares ORDER BY id"),
	});

	const rebuilt = () =>
		rows(
			`SELECT r.source, r.evidence, r.amount_minor AS amount, r.created_at AS at, r.paid_on AS paidOn,
			        r.debtor_id AS debtor, group_concat(a.expense_id) AS expenses
			 FROM reimbursements r JOIN reimbursement_allocations a ON a.reimbursement_id = r.id
			 WHERE r.evidence <> 'recorded' GROUP BY r.id ORDER BY expenses`,
		);

	it("gives every paid share its transfer once, without changing anything people see", async () => {
		const before = await visibleState();
		await applyMigrations(database, [BACKFILL]);
		expect(await visibleState()).toEqual(before);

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
		const expected = [
			transfer("bulk-a,bulk-b", 700, "bulk"),
			transfer("bulk-left", 500, "bulk", unverified),
			transfer("bulk-old", 150, "bulk", unverified),
			transfer("deleted", 600, "mark"),
			transfer("former", 250, "mark", { debtor: "participant_old" }),
			transfer("initial", 800, "initial", { at: CREATED }),
			transfer("marked", 1_000, "mark"),
			// Only what the mark added. The exact transfer had already paid the rest.
			transfer("mixed", 400, "mark"),
		];
		expect(await rebuilt()).toEqual(expected);
		expect(await rows("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")).toEqual(
			[],
		);
		expect(
			await rows(
				`SELECT a.expense_id FROM reimbursement_proofs p
				 JOIN reimbursement_allocations a ON a.reimbursement_id = p.reimbursement_id`,
			),
		).toEqual([{ expense_id: "marked" }]);

		await applyMigrations(database, [BACKFILL]);
		expect(await rebuilt()).toEqual(expected);
		expect(await visibleState()).toEqual(before);
	});

	it("still recognizes an older bulk payment after all of it is reopened", async () => {
		await applyMigrations(database, [BACKFILL]);
		const alvaro = { id: "user_alvaro", participantId: "participant_alvaro" };
		for (const share of ["share-bulk-a", "share-bulk-b"])
			(await updateShareStatus(TEST_HOUSEHOLD_ID, share, "pending", alvaro, database)).unwrap();
		const found = await findRecordedBulkPayment(
			{ householdId: TEST_HOUSEHOLD_ID, participantId: alvaro.participantId, userId: alvaro.id },
			"participant_camila",
			COMPLETE_BULK,
			database,
		);
		expect(found.unwrap()).toMatchObject({
			amountPaidMinor: 700,
			paidExpenseCount: 2,
			replayed: true,
			unappliedMinor: 700,
		});
	});
});
