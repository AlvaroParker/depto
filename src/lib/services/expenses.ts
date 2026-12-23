import "server-only";

import { isRedirectReviewRequired, REDIRECT_REVIEW_REQUIRED } from "@/lib/const/redirect-review";
import { findExpenseKindById } from "@/lib/db/expense-kinds";
import { isExpenseActorForbidden } from "@/lib/db/expense-history";
import type { ExpenseIdempotencyInput } from "@/lib/db/expense-idempotency";
import {
	createExpense,
	createExpenseIdempotently,
	type ExpenseCreationExtras,
	findExpenseById,
	listExpenses,
	ZeroPaidShareError,
} from "@/lib/db/expenses";
import { getBindings } from "@/lib/db/bindings";
import { findExpenseNotificationRecipients } from "@/lib/db/participants";
import { type ExpenseEmailConfig, sendExpenseCreatedEmails } from "@/lib/email/expense-created";
import type { ExpenseCreateInput, ExpenseDetail } from "@/lib/types/expense";
import type { ExpenseQuery } from "@/lib/types/expense";
import type { MemberActor } from "@/lib/types/actor";
import { paidWithoutAmountError } from "@/lib/util/expense-shares";

function paymentFailure(cause: unknown, input: ExpenseCreateInput, actor: ExpenseCreator) {
	if (isRedirectReviewRequired(cause)) {
		// With several initial marks the refusal does not say whose payment was blocked.
		const paid = input.initialPaidParticipantIds;
		return {
			kind: "invalid_payment" as const,
			message:
				paid?.length === 1 && paid[0] === actor.participantId
					? REDIRECT_REVIEW_REQUIRED.message
					: "No pudimos marcar todas las partes como pagadas. Déjalas pendientes para que cada persona revise y registre su pago.",
		};
	}
	return cause instanceof ZeroPaidShareError
		? { kind: "invalid_payment" as const, message: paidWithoutAmountError(cause.participantName) }
		: { kind: "storage_error" as const };
}

export type CreateExpenseServiceResult =
	| { kind: "created"; expense: ExpenseDetail; notification: "sent" | "skipped" | "failed" }
	| { kind: "forbidden" }
	| { kind: "invalid_kind" }
	| ReturnType<typeof paymentFailure>;

export type CreateIdempotentExpenseServiceResult =
	| { kind: "created"; expense: ExpenseDetail; notification: "sent" | "skipped" | "failed" }
	| { kind: "replayed"; expense: ExpenseDetail }
	| { kind: "deleted" }
	| { kind: "conflict" }
	| { kind: "in_progress" }
	| { kind: "invalid_kind" }
	| (ReturnType<typeof paymentFailure> & { cause?: unknown });

export interface ExpenseServiceDependencies {
	database?: D1Database;
	email?: ExpenseEmailConfig & { fetcher?: typeof fetch };
}

/** The creator of an expense, acting through a membership of the household it is recorded in. */
interface ExpenseCreator {
	displayName: string;
	householdId: string;
	participantId?: string;
	userId: string;
}

async function sendCreationNotification(
	expense: ExpenseDetail,
	actor: ExpenseCreator,
	input: ExpenseCreateInput,
	dependencies: ExpenseServiceDependencies,
): Promise<"sent" | "skipped" | "failed"> {
	if (input.sendEmailNotifications === false) return "skipped";
	const recipients = await findExpenseNotificationRecipients(
		actor.householdId,
		expense.id,
		dependencies.database,
	);
	if (recipients.err) return "failed";
	const defaultBindings = dependencies.email ? null : getBindings();
	const email =
		dependencies.email ??
		({
			apiKey: defaultBindings?.RESEND_API_KEY,
			appBaseUrl: defaultBindings?.APP_BASE_URL || "https://depto.parker.ci",
			from: defaultBindings?.RESEND_FROM_EMAIL || "La cuenta <info@depto.parker.ci>",
		} satisfies ExpenseEmailConfig);
	const delivery = await sendExpenseCreatedEmails(
		actor.householdId,
		expense,
		recipients.val,
		actor.displayName,
		email,
		email.fetcher,
	);
	return delivery.kind === "failed" ? "failed" : delivery.kind === "skipped" ? "skipped" : "sent";
}

export async function createExpenseForActor(
	input: ExpenseCreateInput,
	actor: ExpenseCreator,
	dependencies: ExpenseServiceDependencies = {},
): Promise<CreateExpenseServiceResult> {
	const kind = await findExpenseKindById(actor.householdId, input.kindId, dependencies.database);
	if (kind.err) return { kind: "storage_error" };
	if (!kind.val) return { kind: "invalid_kind" };
	const created = await createExpense(
		actor.householdId,
		input,
		actor.userId,
		dependencies.database,
	);
	if (created.err)
		return isExpenseActorForbidden(created.val.cause)
			? { kind: "forbidden" }
			: paymentFailure(created.val.cause, input, actor);
	return {
		expense: created.val,
		kind: "created",
		notification: await sendCreationNotification(created.val, actor, input, dependencies),
	};
}

export async function createIdempotentExpenseForActor(
	input: ExpenseCreateInput,
	actor: ExpenseCreator,
	idempotency: Omit<ExpenseIdempotencyInput, "householdId" | "userId">,
	dependencies: ExpenseServiceDependencies = {},
	extras: ExpenseCreationExtras = {},
): Promise<CreateIdempotentExpenseServiceResult> {
	const kind = await findExpenseKindById(actor.householdId, input.kindId, dependencies.database);
	if (kind.err) return { kind: "storage_error" };
	if (!kind.val) return { kind: "invalid_kind" };
	const created = await createExpenseIdempotently(
		input,
		actor.userId,
		{ ...idempotency, householdId: actor.householdId, userId: actor.userId },
		dependencies.database,
		new Date(),
		extras,
	);
	if (created.err) {
		const failure = paymentFailure(created.val.cause, input, actor);
		return failure.kind === "storage_error" ? { ...failure, cause: created.val.cause } : failure;
	}
	if (created.val.kind !== "created") return created.val;
	return {
		expense: created.val.expense,
		kind: "created",
		notification: await sendCreationNotification(created.val.expense, actor, input, dependencies),
	};
}

export function listExpensesForActor(query: Partial<ExpenseQuery>, actor: MemberActor) {
	return listExpenses(query, {
		currentParticipantId: actor.participantId,
		householdId: actor.householdId,
	});
}

export function getExpenseForActor(
	id: string,
	actor: Pick<MemberActor, "householdId" | "participantId">,
) {
	return findExpenseById(actor.householdId, id, undefined, actor.participantId);
}
