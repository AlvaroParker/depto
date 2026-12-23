import { expect, it } from "vitest";
import { BillObservationInput, BillObservationReview } from "@/lib/types/bill-observations";

const notice = { providerName: " Agua ", amountMinor: 0, idempotencyKey: "bill-42" };

it("accepts zero CLP and a due date outside the optional billing period", () => {
	expect(
		BillObservationInput.parse({ ...notice, month: "2024-01", dueDate: "2024-02-29" }),
	).toMatchObject({ version: 1, providerName: "Agua", amountMinor: 0 });
});

it.each([
	{ amountMinor: 0.5 },
	{ amountMinor: -1 },
	{ month: "2025-00" },
	{ dueDate: "2025-02-29" },
	{ version: 0 },
	{ idempotencyKey: " " },
	{ providerName: "a\nb" },
	{ grantId: "other" },
])("rejects invalid or caller-controlled fields %o", (fields) => {
	expect(BillObservationInput.safeParse({ ...notice, ...fields }).success).toBe(false);
});

it("requires explicit review of the current bill without any client-supplied invoice values", () => {
	const review = {
		action: "apply",
		observationId: crypto.randomUUID(),
		month: "2026-09",
		ruleId: "agua",
		revision: "rev",
	};
	expect(BillObservationReview.safeParse(review).success).toBe(false);
	expect(
		BillObservationReview.safeParse({ ...review, replaceInvoice: true, amountMinor: 30 }).success,
	).toBe(false);
});
