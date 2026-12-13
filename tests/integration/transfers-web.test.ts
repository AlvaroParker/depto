import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	database: null as D1Database | null,
	receipts: null as R2Bucket | null,
	userId: "",
}));

vi.mock("@/lib/db/bindings", () => ({
	getBindings: () => ({ DB: state.database, RECEIPTS: state.receipts }),
	getDatabase: () => state.database!,
}));
vi.mock("@/auth", () => ({
	auth: async () => ({
		user: { displayName: state.userId, id: state.userId, username: state.userId },
	}),
}));

import { POST as release } from "@/app/api/transfers/[id]/allocations/[allocationId]/release/route";
import { POST as previewApplication } from "@/app/api/transfers/[id]/application/preview/route";
import { POST as applyMoney } from "@/app/api/transfers/[id]/application/route";
import { GET as readProof } from "@/app/api/transfers/[id]/proofs/[proofId]/route";
import { POST as addProof } from "@/app/api/transfers/[id]/proofs/route";
import { POST as voidRoute } from "@/app/api/transfers/[id]/void/route";
import { POST as preview } from "@/app/api/transfers/preview/route";
import { POST as record } from "@/app/api/transfers/route";
import { UNSUPPORTED_PAYMENT_CURRENCY } from "@/lib/const/currencies";
import { getDashboardSummary } from "@/lib/db/dashboard";
import { createExpense, softDeleteExpense, updateExpense } from "@/lib/db/expenses";
import { findTransferDetail, listTransfers } from "@/lib/db/transfer-history";
import { reviewActorTransfer } from "@/lib/services/transfers";
import type { TransferReview } from "@/lib/types/transfer";
import { TEST_HOUSEHOLD_ID } from "../fixtures/constants";
import { PNG_BYTES } from "../fixtures/files";
import { insertTestHousehold, insertTestUser } from "../fixtures/households";
import { createTestBindings, interceptNextBatch, type TestBindings } from "../fixtures/miniflare";

const ORIGIN = "https://expenses.example";
const ALVARO = "participant_alvaro";
const CAMILA = "participant_camila";
const TRINIDAD = "participant_trinidad";
const OTHER_PNG = Uint8Array.from([...PNG_BYTES, 0]);

describe("transfers on the web", () => {
	let bindings: TestBindings;
	let database: D1Database;

	beforeEach(async () => {
		bindings = await createTestBindings();
		database = bindings.database;
		state.database = database;
		state.receipts = bindings.receipts;
		state.userId = "user_alvaro";
		for (const [id, displayName, participantId, role] of [
			["user_alvaro", "Alvaro", ALVARO, "member"],
			["user_camila", "Camila", CAMILA, "member"],
			["user_trinidad", "Trinidad", TRINIDAD, "admin"],
		] as const)
			await insertTestUser(database, { displayName, id, participantId, role });
	});

	afterEach(async () => {
		const mismatched = await database
			.prepare("SELECT * FROM expense_share_coverage WHERE uncovered_minor <> 0")
			.all();
		expect(mismatched.results).toEqual([]);
		await bindings.dispose();
	});

	const fields = (name: string, amountMinor: number, expenseDate: string) => ({
		amountMinor,
		currency: "CLP" as const,
		expenseDate,
		kindId: "kind-other",
		name,
		paidByParticipantId: CAMILA,
		participantIds: [ALVARO, CAMILA],
	});

	/** An expense Camila paid, where Alvaro owes half. */
	const owe = async (name: string, shareMinor: number, date = "2026-07-12") =>
		(
			await createExpense(
				TEST_HOUSEHOLD_ID,
				fields(name, shareMinor * 2, date),
				"user_camila",
				database,
			)
		).unwrap().id;

	const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
		new Request(ORIGIN + path, { body: JSON.stringify(body), headers, method: "POST" });
	const params = <T>(value: T) => ({ params: Promise.resolve(value) });

	const review = async (input: object): Promise<TransferReview> => {
		const response = await preview(
			json("/api/transfers/preview", {
				paidOn: "2026-07-13",
				paidToParticipantId: CAMILA,
				...input,
			}),
		);
		expect(response.status).toBe(200);
		return (await response.json()) as TransferReview;
	};

	const submission = (transfer: object, proof?: File) => {
		const body = new FormData();
		body.set(
			"transfer",
			JSON.stringify({
				idempotencyKey: "form",
				paidOn: "2026-07-13",
				paidToParticipantId: CAMILA,
				...transfer,
			}),
		);
		if (proof) body.set("proof", proof);
		return new Request(`${ORIGIN}/api/transfers`, { body, method: "POST" });
	};
	const png = (bytes: Uint8Array = PNG_BYTES, name = "transferencia.png") =>
		new File([bytes as Uint8Array<ArrayBuffer>], name, { type: "image/png" });

	const send = async (transfer: object, proof?: File) => {
		const response = await record(submission(transfer, proof));
		return { body: (await response.json()) as Record<string, never>, status: response.status };
	};
	const storedFiles = async () => (await bindings.receipts.list()).objects.length;
	const alvaro = { householdId: TEST_HOUSEHOLD_ID, participantId: ALVARO };
	const detail = async (id: string) => (await findTransferDetail(alvaro, id)).unwrap()!;
	const financialState = async () => ({
		files: (await bindings.receipts.list()).objects.map(({ key }) => key),
		rows: (
			await database.batch(
				[
					"reimbursements",
					"reimbursement_allocations",
					"reimbursement_proofs",
					"expense_share_payment_proofs",
					"expense_shares",
					"expense_history",
				].map((table) => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`)),
			)
		).map(({ results }) => results),
	});

	const expectUnsupported = async (response: Response) => {
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual(UNSUPPORTED_PAYMENT_CURRENCY);
	};

	function changeCurrencyOnUpload(expenseId: string) {
		state.receipts = {
			delete: bindings.receipts.delete.bind(bindings.receipts),
			put: async (key: string, value: ArrayBuffer) => {
				const stored = await bindings.receipts.put(key, value);
				await database
					.prepare("UPDATE expenses SET currency='USD' WHERE id=?")
					.bind(expenseId)
					.run();
				return stored;
			},
		} as unknown as R2Bucket;
	}

	const releaseFirst = async (id: string) => {
		const allocationId = String((await detail(id)).allocations[0].id);
		const released = await release(
			json(`/api/transfers/${id}/allocations/${allocationId}/release`, {}),
			params({ id, allocationId }),
		);
		expect(released.status).toBe(200);
	};

	const voidAll = async (id: string) =>
		voidRoute(
			json(`/api/transfers/${id}/void`, {
				activeAllocationIds: (await detail(id)).allocations
					.filter(({ releasedAt }) => !releasedAt)
					.map((allocation) => allocation.id),
			}),
			params({ id }),
		);

	it("uses one balance for the total and allocations when an older expense arrives during review", async () => {
		await owe("Luz", 3_000);
		state.database = interceptNextBatch(database, async (commit) => {
			const snapshot = await commit();
			await owe("Agua", 5_000, "2026-06-01");
			return snapshot;
		});

		const result = (
			await reviewActorTransfer(
				{ ...alvaro, userId: state.userId },
				{ amountMinor: 4_000, paidToParticipantId: CAMILA },
			)
		).unwrap();
		// The old balance cannot cover this transfer. Only the new balance can leave $4,000.
		if (result.kind === "review") {
			expect(result.review.remainingDebtMinor).toBe(4_000);
			expect(result.review.lines).toMatchObject([{ name: "Agua", amountMinor: 4_000 }]);
		} else {
			expect(result).toEqual({ availableMinor: 3_000, kind: "insufficient_balance" });
		}
	});

	it("keeps namesake recipients distinct from review through history and corrections", async () => {
		await database
			.prepare("UPDATE participants SET name = 'Camila' WHERE id = ?")
			.bind(TRINIDAD)
			.run();
		await owe("Luz", 3_000);
		const { confirmationToken, paidToParticipant } = await review({ amountMinor: 1_000 });
		expect(paidToParticipant.name).toBe("Camila (1)");
		const { body } = await send({ amountMinor: 1_000, confirmationToken });
		const { id } = body.payment as { id: string };
		const { transfers } = (await listTransfers(alvaro, { filter: "sent", page: 1 })).unwrap();
		expect(transfers[0].counterparty.name).toBe(paidToParticipant.name);
		const saved = await detail(id);
		expect(saved.creditor.name).toBe(paidToParticipant.name);
		expect(saved.userNames.user_camila).toBe(paidToParticipant.name);
	});

	it("records the expense shown first even when both expense timestamps tie", async () => {
		const ids = [await owe("Luz", 3_000), await owe("Agua", 3_000)].sort();
		await database
			.prepare("UPDATE expenses SET created_at = ? WHERE id IN (?, ?)")
			.bind("2026-07-12T12:00:00.000Z", ...ids)
			.run();
		const { confirmationToken, lines } = await review({ amountMinor: 1_000 });
		expect(lines).toMatchObject([{ expenseId: ids[0], amountMinor: 1_000 }]);
		expect((await send({ amountMinor: 1_000, confirmationToken })).status).toBe(201);
	});

	it("records the reviewed lines once, whatever is retried with the same key", async () => {
		const older = await owe("Luz", 3_000, "2026-06-01");
		await owe("Agua", 5_000, "2026-07-01");
		const { confirmationToken, lines, remainingDebtMinor } = await review({ amountMinor: 4_000 });
		expect(lines).toMatchObject([
			{ amountMinor: 3_000, expenseId: older, remainingMinor: 0 },
			{ amountMinor: 1_000, name: "Agua", remainingMinor: 4_000 },
		]);
		expect(remainingDebtMinor).toBe(4_000);

		const transfer = { amountMinor: 4_000, confirmationToken };
		const attempts = await Promise.all([send(transfer, png()), send(transfer, png())]);
		expect(attempts.map(({ status }) => status).sort()).toEqual([200, 201]);
		const id = (attempts[0].body.payment as { id: string }).id;
		expect(await storedFiles()).toBe(1);

		// Another file, no file, or another amount is not the same transfer, so it is not reported as one.
		for (const [changed, proof] of [
			[transfer, png(OTHER_PNG)],
			[transfer, undefined],
			[{ ...transfer, amountMinor: 5_000 }, png()],
		] as const) {
			expect(await send(changed, proof)).toMatchObject({
				body: { code: "TRANSFER_CONFLICT", transferId: id },
				status: 409,
			});
		}
		expect(await storedFiles()).toBe(1);

		// A very late retry tells what became of the transfer. Its proof is still the original.
		expect((await voidAll(id)).status).toBe(200);
		expect(await send(transfer, png())).toMatchObject({
			body: { payment: { id, proofAttached: true, voidedAt: expect.any(String) }, replayed: true },
			status: 200,
		});
		expect((await detail(id)).proofs).toHaveLength(1);
		expect((await listTransfers(alvaro, { filter: "all", page: 1 })).unwrap().total).toBe(1);
	});

	it.each(["outgoing", "incoming"])(
		"refuses unselected %s foreign debt even after upload and still replays the original payment",
		async (direction) => {
			const selected = await owe("Luz", 3_000);
			const other = (
				await createExpense(
					TEST_HOUSEHOLD_ID,
					{
						...fields("Agua", 8_000, "2026-07-12"),
						paidByParticipantId: direction === "incoming" ? ALVARO : CAMILA,
					},
					"user_camila",
					database,
				)
			).unwrap();
			const input = { amountMinor: 1_000, expenseIds: [selected], paidToParticipantId: CAMILA };
			const first = { ...input, confirmationToken: (await review(input)).confirmationToken };
			expect((await send(first, png())).status).toBe(201);
			const next = {
				...input,
				confirmationToken: (await review(input)).confirmationToken,
				idempotencyKey: "next",
			};
			const before = await financialState();
			changeCurrencyOnUpload(other.id);
			await expectUnsupported(await record(submission(next, png(OTHER_PNG))));
			await expectUnsupported(await preview(json("/api/transfers/preview", input)));
			await expectUnsupported(await record(submission(next)));
			expect(await send(first, png())).toMatchObject({ body: { replayed: true }, status: 200 });
			expect(await financialState()).toEqual(before);
			const dashboard = await getDashboardSummary({
				currentParticipantId: ALVARO,
				householdId: TEST_HOUSEHOLD_ID,
			});
			expect(dashboard.unwrap()).toMatchObject({
				amountDueToMeMinor: 0,
				amountOwedMinor: 2_000,
				debtsByParticipant: [
					{ amountOwedMinor: 2_000, amountDueToMeMinor: 0, unsupportedCurrency: true },
				],
				expectedSpendMinor: 3_000,
				spentSoFarMinor: 1_000,
			});
			state.userId = "user_trinidad";
			(
				await createExpense(
					TEST_HOUSEHOLD_ID,
					{ ...fields("Gas", 4_000, "2026-07-12"), participantIds: [TRINIDAD, CAMILA] },
					"user_camila",
					database,
				)
			).unwrap();
			const { confirmationToken } = await review({ amountMinor: 2_000 });
			expect((await send({ amountMinor: 2_000, confirmationToken })).status).toBe(201);
		},
	);

	it("rechecks the pair in the application transaction and preserves committed retries", async () => {
		const source = await owe("Luz", 3_000);
		const { confirmationToken } = await review({ amountMinor: 3_000 });
		const { body } = await send({ amountMinor: 3_000, confirmationToken }, png());
		const { id } = body.payment as { id: string };
		await releaseFirst(id);
		const path = `/api/transfers/${id}/application`;
		(
			await createExpense(
				TEST_HOUSEHOLD_ID,
				{ ...fields("Agua", 8_000, "2026-07-12"), paidByParticipantId: ALVARO },
				"user_alvaro",
				database,
			)
		).unwrap();
		const selection = { expenseIds: [source] };
		const preview = () => previewApplication(json(`${path}/preview`, selection), params({ id }));
		const response = await preview();
		expect(response.status).toBe(200);
		const { confirmationToken: token } = (await response.json()) as { confirmationToken: string };
		const apply = () =>
			applyMoney(json(path, { ...selection, confirmationToken: token }), params({ id }));
		const before = await financialState();
		// The reciprocal debt changes after all reads, just as the D1 write batch starts.
		await database
			.prepare(
				`CREATE TRIGGER change_currency AFTER INSERT ON expense_history_actor BEGIN
			   UPDATE expenses SET currency='USD' WHERE name='Agua';
			 END`,
			)
			.run();
		await expectUnsupported(await apply());
		await expectUnsupported(await preview());
		await expectUnsupported(await apply());
		expect(await financialState()).toEqual(before);
		await database.prepare("DROP TRIGGER change_currency").run();
		await database.prepare("UPDATE expenses SET currency='CLP' WHERE name='Agua'").run();
		expect(await (await apply()).json()).toMatchObject({ replayed: false });
		await database.prepare("UPDATE expenses SET currency='USD' WHERE name='Agua'").run();
		const committed = await financialState();
		expect(await (await apply()).json()).toMatchObject({ replayed: true });
		expect(await financialState()).toEqual(committed);
	});

	it("keeps a released foreign transfer in history but out of a new CLP review", async () => {
		const source = await owe("Luz", 3_000);
		const { confirmationToken } = await review({ amountMinor: 3_000 });
		const { body } = await send({ amountMinor: 3_000, confirmationToken }, png());
		const { id } = body.payment as { id: string };
		await releaseFirst(id);
		(await softDeleteExpense(TEST_HOUSEHOLD_ID, source, "user_camila", database)).unwrap();
		await database.prepare("UPDATE expenses SET currency='USD' WHERE id=?").bind(source).run();
		await owe("Agua", 4_000);
		expect(await review({ amountMinor: 3_000 })).toMatchObject({
			remainingDebtMinor: 1_000,
			similar: [],
			unapplied: null,
		});
		expect(
			(await listTransfers(alvaro, { filter: "all", page: 1 })).unwrap().transfers,
		).toMatchObject([{ id, hasProof: true, unsupportedCurrency: true }]);
		expect((await detail(id)).unsupportedCurrency).toBe(true);
		const before = await financialState();
		await expectUnsupported(
			await previewApplication(
				json(`/api/transfers/${id}/application/preview`, {}),
				params({ id }),
			),
		);
		await expectUnsupported(await voidAll(id));
		expect(await financialState()).toEqual(before);
	});

	it("keeps a mixed transfer and all paid shares intact on release or void", async () => {
		const first = await owe("Luz", 3_000);
		await owe("Agua", 2_000);
		const { confirmationToken } = await review({ amountMinor: 5_000 });
		const { body } = await send({ amountMinor: 5_000, confirmationToken }, png());
		const { id } = body.payment as { id: string };
		const before = await financialState();
		changeCurrencyOnUpload(first);
		const form = new FormData();
		form.set("proof", png(OTHER_PNG));
		await expectUnsupported(
			await addProof(
				new Request(`${ORIGIN}/api/transfers/${id}/proofs`, { body: form, method: "POST" }),
				params({ id }),
			),
		);
		const allocation = (await detail(id)).allocations.find(({ expenseId }) => expenseId === first)!;
		const allocationId = String(allocation.id);
		await expectUnsupported(
			await release(
				json(`/api/transfers/${id}/allocations/${allocationId}/release`, {}),
				params({ id, allocationId }),
			),
		);
		await expectUnsupported(await voidAll(id));
		expect(await financialState()).toEqual(before);
	});

	it("stores nothing and returns the new review when the debt changed", async () => {
		const id = await owe("Luz", 3_000);
		const stale = await review({ amountMinor: 3_000 });
		const rename = (name: string) =>
			updateExpense(
				TEST_HOUSEHOLD_ID,
				id,
				{ ...fields(name, 6_000, "2026-07-12"), resetPaidReimbursements: false },
				{ householdRole: "member", source: "session", userId: "user_camila" },
				database,
			);
		(await rename("Luz de julio")).unwrap();
		const refused = await send(
			{ amountMinor: 3_000, confirmationToken: stale.confirmationToken },
			png(),
		);
		expect(refused).toMatchObject({
			body: { code: "TRANSFER_CHANGED", review: { lines: [{ name: "Luz de julio" }] } },
			status: 409,
		});

		// The same change after the file was uploaded, right before the payment is written.
		const current = await review({ amountMinor: 3_000 });
		state.receipts = {
			delete: bindings.receipts.delete.bind(bindings.receipts),
			put: async (key: string, value: ArrayBuffer) => {
				const stored = await bindings.receipts.put(key, value);
				(await rename("Luz corregida")).unwrap();
				return stored;
			},
		} as unknown as R2Bucket;
		expect(
			await send({ amountMinor: 3_000, confirmationToken: current.confirmationToken }, png()),
		).toMatchObject({ body: { code: "TRANSFER_CHANGED" }, status: 409 });
		expect(await storedFiles()).toBe(0);
		expect((await listTransfers(alvaro, { filter: "all", page: 1 })).unwrap().total).toBe(0);
	});

	it("keeps the proof readable when a transfer commits after its response was lost", async () => {
		await owe("Luz", 3_000);
		const { confirmationToken } = await review({ amountMinor: 2_000 });
		const transfer = { amountMinor: 2_000, confirmationToken };
		let finishPayment!: () => Promise<D1Result[]>;
		state.receipts = {
			delete: bindings.receipts.delete.bind(bindings.receipts),
			put: async (key: string, value: ArrayBuffer) => {
				const stored = await bindings.receipts.put(key, value);
				state.database = interceptNextBatch(database, async (commit) => {
					finishPayment = commit;
					throw new Error("D1 response lost");
				});
				return stored;
			},
		} as unknown as R2Bucket;
		expect((await send(transfer, png())).status).toBe(503);
		await finishPayment();
		state.database = database;
		state.receipts = bindings.receipts;
		const retry = await send(transfer, png());
		expect(retry).toMatchObject({ body: { replayed: true }, status: 200 });
		const { id } = retry.body.payment as { id: string };
		const proofId = String((await detail(id)).proofs[0].id);
		const response = await readProof(
			new Request(`${ORIGIN}/api/transfers/${id}/proofs/${proofId}`),
			params({ id, proofId }),
		);
		expect(response.status).toBe(200);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_BYTES);
	});

	it("explains amounts and selections that cannot be paid", async () => {
		const luz = await owe("Luz", 3_000);
		const agua = await owe("Agua", 5_000);
		const refused = async (input: object) => {
			const response = await preview(
				json("/api/transfers/preview", { paidToParticipantId: CAMILA, ...input }),
			);
			return { body: await response.json(), status: response.status };
		};
		expect(await refused({ amountMinor: 8_001 })).toMatchObject({
			body: { availableMinor: 8_000, code: "INSUFFICIENT_BALANCE" },
			status: 422,
		});
		expect(await refused({ amountMinor: 3_001, expenseIds: [luz] })).toMatchObject({
			body: { availableMinor: 3_000 },
			status: 422,
		});
		(await softDeleteExpense(TEST_HOUSEHOLD_ID, agua, "user_camila", database)).unwrap();
		expect(await refused({ amountMinor: 1_000, expenseIds: [agua, luz] })).toMatchObject({
			body: { code: "SELECTION_UNAVAILABLE" },
			status: 422,
		});
		expect(await refused({ amountMinor: 1_000, paidToParticipantId: ALVARO })).toMatchObject({
			status: 400,
		});
	});

	it("refuses a future day in Chile and a file that is not the image it claims", async () => {
		await owe("Luz", 3_000);
		vi.useFakeTimers({ now: new Date("2026-07-14T02:30:00.000Z"), toFake: ["Date"] });
		try {
			const { confirmationToken } = await review({ amountMinor: 1_000 });
			const transfer = { amountMinor: 1_000, confirmationToken };
			// Already the 14th in UTC, still the 13th in Santiago.
			expect(await send({ ...transfer, paidOn: "2026-07-14" })).toMatchObject({
				body: { errors: { paidOn: [expect.stringContaining("futura")] } },
				status: 400,
			});
			expect(await send(transfer, png(Uint8Array.from([1, 2, 3])))).toMatchObject({ status: 400 });
			expect(await storedFiles()).toBe(0);
			expect(await send(transfer)).toMatchObject({ status: 201 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("warns about money already sent before recording more", async () => {
		const id = await owe("Luz", 3_000);
		await owe("Agua", 5_000);
		const first = await review({ amountMinor: 3_000, expenseIds: [id] });
		const { body } = await send({
			amountMinor: 3_000,
			confirmationToken: first.confirmationToken,
			expenseIds: [id],
		});
		const transferId = (body.payment as { id: string }).id;
		expect(first).toMatchObject({ similar: [], unapplied: null });

		const [allocation] = (await detail(transferId)).allocations;
		const path = `/api/transfers/${transferId}/allocations/${allocation.id}/release`;
		const releasing = () =>
			release(json(path, {}), params({ allocationId: String(allocation.id), id: transferId }));
		state.userId = "user_camila";
		expect((await releasing()).status).toBe(404);
		state.userId = "user_alvaro";
		expect((await releasing()).status).toBe(200);

		expect(await review({ amountMinor: 3_000 })).toMatchObject({
			similar: [{ id: transferId, paidOn: "2026-07-13" }],
			unapplied: { amountMinor: 3_000, transferIds: [transferId] },
		});
		expect((await review({ amountMinor: 3_000, paidOn: "2026-07-12" })).similar).toEqual([]);
		const open = async (participantId: string) =>
			(await listTransfers({ ...alvaro, participantId }, { filter: "open", page: 1 })).unwrap()
				.total;
		expect(await open(ALVARO)).toBe(1);
		expect(await open(CAMILA)).toBe(0);

		const stale = await applyMoney(
			json(`/api/transfers/${transferId}/application`, { confirmationToken: "t1.other" }),
			params({ id: transferId }),
		);
		expect(stale.status).toBe(409);
	});

	it("shows a transfer and its proofs only to the two people it concerns", async () => {
		const expense = await owe("Luz", 3_000);
		const { confirmationToken } = await review({ amountMinor: 3_000 });
		const { body } = await send({ amountMinor: 3_000, confirmationToken }, png());
		const { id } = body.payment as { id: string };
		const proofId = String((await detail(id)).proofs[0].id);
		const read = async (userId: string) => {
			state.userId = userId;
			return (
				await readProof(
					new Request(`${ORIGIN}/api/transfers/${id}/proofs/${proofId}`),
					params({ id, proofId }),
				)
			).status;
		};
		expect(await read("user_trinidad")).toBe(404);
		expect((await findTransferDetail({ ...alvaro, participantId: TRINIDAD }, id)).unwrap()).toBe(
			null,
		);
		expect((await findTransferDetail({ ...alvaro, householdId: "other" }, id)).unwrap()).toBe(null);

		// The file outlives the expense, and the recipient keeps their name after leaving.
		(await softDeleteExpense(TEST_HOUSEHOLD_ID, expense, "user_camila", database)).unwrap();
		expect(await read("user_camila")).toBe(200);
		await database.prepare("UPDATE participants SET active = 0 WHERE id = ?").bind(CAMILA).run();
		expect(await read("user_camila")).toBe(403);
		expect((await listTransfers(alvaro, { filter: "open", page: 1 })).unwrap()).toMatchObject({
			total: 1,
			transfers: [
				{
					counterparty: { member: false, name: "Camila (ya no está en la casa)" },
					direction: "sent",
					expenseNames: ["Luz"],
					hasProof: true,
					heldMinor: 3_000,
				},
			],
		});
	});

	it("adds a proof later, once per file, and never to a voided transfer", async () => {
		await owe("Luz", 3_000);
		const { confirmationToken } = await review({ amountMinor: 1_000 });
		const { body } = await send({ amountMinor: 1_000, confirmationToken });
		const { id } = body.payment as { id: string };
		const attach = async (bytes?: Uint8Array) => {
			const form = new FormData();
			form.set("proof", png(bytes));
			return (
				await addProof(
					new Request(`${ORIGIN}/api/transfers/${id}/proofs`, { body: form, method: "POST" }),
					params({ id }),
				)
			).status;
		};
		expect(await Promise.all([attach(), attach()])).toEqual([204, 204]);
		expect(await attach(OTHER_PNG)).toBe(204);
		expect((await detail(id)).proofs).toHaveLength(2);
		expect(await storedFiles()).toBe(2);
		state.userId = "user_camila";
		expect(await attach()).toBe(404);
		state.userId = "user_alvaro";
		expect((await voidAll(id)).status).toBe(200);
		expect(await attach(Uint8Array.from([...PNG_BYTES, 1]))).toBe(409);
		expect((await detail(id)).proofs).toHaveLength(2);
	});

	it("acts only for the signed-in member of the household the page was showing", async () => {
		await owe("Luz", 3_000);
		await insertTestHousehold(database, "household-other", "Otra casa", "other-");
		await database
			.prepare(
				`INSERT INTO participants
				   (id, name, slug, sort_order, active, created_at, updated_at, household_id, user_id,
				    role, joined_at)
				 VALUES ('other_alvaro', 'Alvaro', 'other', 9, 1, 'x', 'x', 'household-other',
				         'user_alvaro', 'admin', 'x')`,
			)
			.run();
		const input = { amountMinor: 1_000, paidToParticipantId: CAMILA };
		const inHousehold = (household: string) =>
			preview(json("/api/transfers/preview", input, { "x-depto-household": household }));
		expect((await inHousehold(TEST_HOUSEHOLD_ID)).status).toBe(200);
		expect((await inHousehold("household-other")).status).toBe(404);
		const bearer = { authorization: `Bearer ${"a".repeat(43)}` };
		expect((await preview(json("/api/transfers/preview", input, bearer))).status).toBe(401);
	});
});
