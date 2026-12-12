"use client";

import { startTransition, useRef, useState } from "react";
import {
	FieldChanges,
	ImpactList,
	purchaseDescription,
	ReviewActions,
	StaleNotice,
} from "@/components/expenses/review/review-parts";
import { Dialog } from "@/components/ui/dialog";
import { reviewCorrection, saveCorrection } from "@/lib/api/expense-review";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import type { ExpenseCorrection, ExpenseCorrectionReview } from "@/lib/types/expense-review";
import {
	correctionChanges,
	describeFieldChanges,
	describeOutsideChanges,
	expenseFacts,
	type FactChange,
} from "@/lib/util/expense-review";

export type CorrectionStep =
	{ error: ApiError; kind: "failed" } | { kind: "reviewing" } | { kind: "saved" };

/** Renaming an expense or fixing its date moves no money, so only the rest asks for a review. */
function changesMoney({ after, before, people }: ExpenseCorrectionReview): boolean {
	return (
		people.length > 0 ||
		after.amountMinor !== before.amountMinor ||
		after.payerName !== before.payerName ||
		after.splitLabel !== before.splitLabel
	);
}

/**
 * Saves a correction against the version the person has seen. When money moves, or when someone else
 * changed the expense in the meantime, it stops and shows the current figures first.
 */
export function useCorrectionReview(expense: ExpenseDetail | undefined) {
	const changes = useRef<ExpenseCorrection>({ details: {} });
	const [review, setReview] = useState<ExpenseCorrectionReview | null>(null);
	const [outside, setOutside] = useState<FactChange[] | null>(null);
	const [error, setError] = useState("");

	async function save(id: string, next: ExpenseCorrectionReview): Promise<CorrectionStep> {
		const result = await saveCorrection(id, next);
		if (result.ok) return { kind: "saved" };
		return result.val.code === "VERSION_CONFLICT"
			? check(id)
			: { error: result.val, kind: "failed" };
	}

	async function check(id: string): Promise<CorrectionStep> {
		const result = await reviewCorrection(id, changes.current);
		if (result.err) return { error: result.val, kind: "failed" };
		const next = result.val;
		// Also the case when an earlier save went through but its answer was lost.
		if (next.unchanged) return { kind: "saved" };
		// Dismissing a review does not accept the values shown in it.
		const stale = next.version !== expense?.version;
		if (!stale && !changesMoney(next)) return save(id, next);
		// Open with the completed preview so Escape and the decisions work from the first frame.
		startTransition(() => {
			setOutside(
				stale && expense ? describeOutsideChanges(expenseFacts(expense), next.before) : null,
			);
			setError("");
			setReview(next);
		});
		return { kind: "reviewing" };
	}

	return {
		close() {
			setReview(null);
			setError("");
		},
		async confirm(): Promise<CorrectionStep> {
			setError("");
			const step = await save(expense!.id, review!);
			if (step.kind === "failed") setError(step.error.message);
			return step;
		},
		dialog: { error, outside, review },
		submit(input: ExpenseInput): Promise<CorrectionStep> {
			changes.current = correctionChanges(expense!, input);
			return check(expense!.id);
		},
	};
}

export function CorrectionDialog({
	error,
	householdName,
	onClose,
	onConfirm,
	outside,
	pending,
	review,
}: {
	error: string;
	householdName?: string;
	onClose: () => void;
	onConfirm: () => void;
	outside: FactChange[] | null;
	pending: boolean;
	review: ExpenseCorrectionReview | null;
}) {
	const fields = review ? describeFieldChanges(review.before, review.after) : [];
	const payments = review?.people.filter((person) => person.paymentMinor > 0).length ?? 0;
	return (
		<Dialog
			description={review ? purchaseDescription(review.before, householdName) : undefined}
			onClose={() => {
				if (!pending) onClose();
			}}
			open={Boolean(review)}
			scrollableReview
			title="Revisa la corrección"
		>
			{review ? (
				<div className="grid min-w-0 gap-5">
					{outside ? (
						<StaleNotice changes={outside}>
							Tu corrección todavía no se guarda. Abajo ves cómo quedaría sobre la versión actual.
						</StaleNotice>
					) : null}
					{fields.length > 0 ? (
						<section aria-labelledby="correction-title" className="min-w-0">
							<h3 className="mb-1 font-semibold" id="correction-title">
								Lo que corriges
							</h3>
							<FieldChanges changes={fields} />
						</section>
					) : null}
					{review.people.length > 0 ? (
						<ImpactList action="correct" currency={review.after.currency} people={review.people} />
					) : (
						<p className="text-sm leading-6">Las partes, los pagos y los saldos quedan igual.</p>
					)}
					<ReviewActions
						cancelLabel="Seguir editando"
						confirmLabel={
							payments === 0
								? "Guardar cambios"
								: payments === 1
									? "Guardar y anular 1 pago"
									: `Guardar y anular ${payments} pagos`
						}
						error={error}
						onCancel={onClose}
						onConfirm={onConfirm}
						pending={pending}
						pendingLabel="Guardando cambios…"
						variant={payments > 0 ? "danger" : "primary"}
					>
						{payments > 0
							? "Depto anula el registro, pero no devuelve dinero. Si la transferencia se hizo, habrá que registrarla otra vez."
							: null}
					</ReviewActions>
				</div>
			) : null}
		</Dialog>
	);
}
