import type { Result } from "ts-results";
import { apiRequest, type ApiResult } from "@/lib/api/client";
import type { ExpenseCreateInput, ExpenseDetail } from "@/lib/types/expense";
import type {
	AcknowledgedDuplicate,
	CorrectionConflictApiError,
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseDeletionReview,
	PossibleDuplicateApiError,
} from "@/lib/types/expense-review";

function expenseUrl(id: string, suffix = ""): string {
	return `/api/expenses/${encodeURIComponent(id)}${suffix}`;
}

/** Repeating the request with the same key and content returns the expense already created. */
export function createReviewedExpense(
	input: ExpenseCreateInput,
	review: { acknowledgedDuplicates: AcknowledgedDuplicate[]; idempotencyKey: string },
): Promise<Result<ExpenseDetail, PossibleDuplicateApiError>> {
	return apiRequest("/api/expenses", {
		body: JSON.stringify({ ...input, ...review }),
		method: "POST",
	});
}

export function reviewCorrection(
	id: string,
	changes: ExpenseCorrection,
	openedVersion: number | undefined,
): Promise<Result<ExpenseCorrectionReview, CorrectionConflictApiError>> {
	return apiRequest(expenseUrl(id, "/review"), {
		body: JSON.stringify({ action: "correct", changes, openedVersion }),
		method: "POST",
	});
}

export function reviewDeletion(id: string): Promise<ApiResult<ExpenseDeletionReview>> {
	return apiRequest(expenseUrl(id, "/review"), {
		body: JSON.stringify({ action: "delete" }),
		method: "POST",
	});
}

export function saveCorrection(
	id: string,
	{ input, version }: Pick<ExpenseCorrectionReview, "input" | "version">,
): Promise<ApiResult<ExpenseDetail>> {
	return apiRequest(expenseUrl(id), {
		body: JSON.stringify({ ...input, expectedVersion: version }),
		method: "PATCH",
	});
}

export function deleteExpenseVersion(
	id: string,
	version: number,
	payments?: "credit" | "cancel",
): Promise<ApiResult<null>> {
	const query = new URLSearchParams({ version: String(version) });
	if (payments) query.set("payments", payments);
	return apiRequest(expenseUrl(id, `?${query}`), { method: "DELETE" });
}
