"use client";

import { startTransition, useLayoutEffect, useRef, useState } from "react";
import { ReceiptReplacement } from "@/components/expenses/review/receipt-replacement";
import {
	FieldChanges,
	ImpactList,
	purchaseDescription,
	ReviewActions,
	StaleNotice,
} from "@/components/expenses/review/review-parts";
import { Dialog } from "@/components/ui/dialog";
import { reviewCorrection, saveCorrection } from "@/lib/api/expense-review";
import type { ExpenseDetail, ExpenseInput } from "@/lib/types/expense";
import type {
	ExpenseCorrection,
	ExpenseCorrectionReview,
	ExpenseFacts,
	ExpenseSelectionError,
	UnavailableSelection,
} from "@/lib/types/expense-review";
import type { StoredReceipt } from "@/lib/types/receipt";
import {
	competingChanges,
	correctionChanges,
	describeFieldChanges,
	describeOutsideChanges,
	expenseFacts,
	type FactChange,
	requiresCorrectionReview,
	type ReviewComparison,
	reviewImpacts,
	reviewNames,
	selectionErrors,
} from "@/lib/util/expense-review";
import { formatCount } from "@/lib/util/format";

export type CorrectionStep =
	| { error: ExpenseSelectionError; kind: "failed" }
	| { kind: "reviewing"; unavailable?: UnavailableSelection }
	/** The expense says what the person wrote. `edited` is false when they only chose a file. */
	| { edited: boolean; kind: "saved"; replaces: StoredReceipt | null }
	/** As above, but its file was not part of any review yet. */
	| { attachment: StoredReceipt | null; changed: boolean; edited: boolean; kind: "saved_unasked" };

/** What the dialog shows: a correction to confirm, or why it no longer fits the expense. */
type CorrectionView =
	| { kind: "conflict"; before: ExpenseFacts; message: string; outside: FactChange[] }
	| {
			comparison: ReviewComparison;
			file: File | null;
			kind: "review";
			outside: FactChange[] | null;
			recheck?: boolean;
			rechecked: boolean;
			/** Only a lost answer can make our own attempt part of the outside changes. */
			unconfirmed: boolean;
			review: ExpenseCorrectionReview;
	  };

/**
 * Saves a correction against the version the person has seen. When money moves, when a file would be
 * replaced, or when someone else changed the expense in the meantime, it stops and shows the
 * current figures first.
 */
export function useCorrectionReview(
	expense: ExpenseDetail | undefined,
	names: ReadonlyMap<string, string>,
) {
	const correction = useRef<{ changes: ExpenseCorrection; file: File | null }>({
		changes: { details: {} },
		file: null,
	});
	/** A save went out and its answer never arrived. */
	const unconfirmed = useRef<ExpenseCorrection | null>(null);
	const [view, setView] = useState<CorrectionView | null>(null);
	const [error, setError] = useState("");

	function wasEdited(): boolean {
		const { details, division } = correction.current.changes;
		return Boolean(division) || Object.keys(details).length > 0;
	}

	async function save(id: string, next: ExpenseCorrectionReview): Promise<CorrectionStep> {
		const result = await saveCorrection(id, next);
		// The answer may already name a newer file. Only the reviewed one can be replaced.
		if (result.ok) return { edited: wasEdited(), kind: "saved", replaces: next.attachment };
		const { code, httpStatus = 0 } = result.val;
		if (code === "VERSION_CONFLICT" || code === "PARTICIPANT_UNAVAILABLE") return check(id, true);
		if (code !== "NETWORK_ERROR" && httpStatus < 500) return { error: result.val, kind: "failed" };
		unconfirmed.current = correction.current.changes;
		return {
			error: {
				message:
					"No pudimos confirmar si los cambios se guardaron. Al reintentar, revisaremos primero cómo quedó el gasto.",
			},
			kind: "failed",
		};
	}

	async function check(id: string, rechecking = false): Promise<CorrectionStep> {
		const { changes, file } = correction.current;
		const result = await reviewCorrection(id, changes, expense?.version);
		const opened = expenseFacts(expense!, names);
		const local =
			changes.division?.itemization?.items.map(({ id, type }) => ({
				id: id!,
				charge: type === "charge",
			})) ?? opened.receiptLines?.lines;
		if (result.err) {
			const { before, code, unavailable } = result.val;
			if (code !== "VERSION_CONFLICT" || !before) return { error: result.val, kind: "failed" };
			const missing =
				unavailable && changes.division
					? Object.values(selectionErrors(changes.division, unavailable, names)).flat()
					: [];
			const message = missing.length
				? `Tu corrección ya no se puede aplicar al gasto actual. ${missing.join(" ")}`
				: result.val.message;
			const outside = describeOutsideChanges(opened, before, {
				names: reviewNames(names, opened, before),
				local,
			});
			startTransition(() => {
				setError("");
				setView({ before, kind: "conflict", message, outside });
			});
			return { kind: "reviewing", unavailable };
		}
		const next = result.val;
		// Also the case when an earlier save went through but its answer was lost. Nobody has agreed
		// to lose the stored file yet, so replacing it is still a question.
		if (next.unchanged) {
			const { attachment } = next;
			const edited = wasEdited();
			if (!file || (!attachment && !rechecking && !unconfirmed.current))
				return { edited, kind: "saved", replaces: null };
			const changed = attachment?.id !== expense?.reviewedReceipt?.id;
			return { attachment, changed, edited, kind: "saved_unasked" };
		}
		// Dismissing a review does not accept the values shown in it.
		const stale = next.version !== expense?.version;
		const replaces = Boolean(file && next.attachment);
		if (
			!rechecking &&
			!unconfirmed.current &&
			!stale &&
			!replaces &&
			!requiresCorrectionReview(next)
		)
			return save(id, next);
		// Open with the completed preview so Escape and the decisions work from the first frame.
		const comparison = { names: reviewNames(names, opened, next.before, next.after), local };
		startTransition(() => {
			setError("");
			setView({
				comparison,
				file,
				kind: "review",
				outside: stale ? describeOutsideChanges(opened, next.before, comparison) : null,
				rechecked: rechecking || Boolean(unconfirmed.current),
				unconfirmed: Boolean(unconfirmed.current),
				review: { ...next, people: reviewImpacts(next, comparison.names) },
			});
		});
		return { kind: "reviewing" };
	}

	return {
		close() {
			setView(null);
			setError("");
		},
		async confirm(): Promise<CorrectionStep> {
			if (view?.kind !== "review") return { kind: "reviewing" };
			setError("");
			const step = view.recheck
				? await check(expense!.id, true)
				: await save(expense!.id, view.review);
			if (step.kind === "failed" && !step.error.unavailable) {
				setError(step.error.message);
				setView({ ...view, recheck: true });
			}
			return step;
		},
		dialog: { error, view },
		submit(input: ExpenseInput, file: File | null): Promise<CorrectionStep> {
			correction.current = {
				changes: correctionChanges(expense!, input, unconfirmed.current),
				file,
			};
			return check(expense!.id);
		},
	};
}

function confirmLabel(payments: number, competing: boolean, replaces: boolean): string {
	if (payments > 0) return `Guardar y anular pagos de ${formatCount(payments, "parte", "partes")}`;
	if (competing) return "Guardar mi versión";
	return replaces ? "Guardar y reemplazar archivo" : "Guardar cambios";
}

function ReviewedCorrection({
	error,
	expenseId,
	onClose,
	onConfirm,
	pending,
	view: { comparison, file, outside, recheck, rechecked, unconfirmed, review },
}: {
	error: string;
	expenseId: string;
	onClose: () => void;
	onConfirm: () => void;
	pending: boolean;
	view: Extract<CorrectionView, { kind: "review" }>;
}) {
	const competing = outside ? competingChanges(outside, review, comparison) : [];
	const named = new Set(competing.map((change) => change.key));
	const fields = describeFieldChanges(review.before, review.after, comparison).filter(
		(change) => !named.has(change.key),
	);
	const payments = review.people.filter((person) => person.paymentMinor > 0).length;
	const retained = review.after.people.some((person) => person.paidMinor > 0);
	const replaces = Boolean(file && review.attachment);
	const refreshed = useRef<HTMLParagraphElement>(null);
	useLayoutEffect(() => {
		if (rechecked && !outside) refreshed.current?.focus();
	}, [outside, rechecked, review]);
	return (
		<>
			{outside ? (
				<StaleNotice changes={outside} expenseId={expenseId}>
					Tu corrección todavía no se guarda. Abajo ves cómo quedaría sobre la versión actual.
					{unconfirmed
						? " Algunos de estos cambios pueden ser de tu intento anterior, que no pudimos confirmar."
						: null}
				</StaleNotice>
			) : rechecked ? (
				<p className="text-sm leading-6" tabIndex={-1} ref={refreshed}>
					Revisamos el gasto otra vez. Confirma los cambios que aún quieres guardar.
				</p>
			) : null}
			{competing.length > 0 ? (
				<section aria-labelledby="competing-title" className="min-w-0">
					<h3 className="font-semibold" id="competing-title">
						Cambios que reemplazas
					</h3>
					<p className="mb-2 text-sm leading-6">
						Esto también cambió mientras editabas. Si guardas, queda tu versión.
					</p>
					<FieldChanges changes={competing} />
				</section>
			) : null}
			{fields.length > 0 ? (
				<section aria-labelledby="correction-title" className="min-w-0">
					<h3 className="mb-1 font-semibold" id="correction-title">
						Lo que corriges
					</h3>
					<FieldChanges changes={fields} />
				</section>
			) : null}
			{file && review.attachment ? (
				<section aria-labelledby="receipt-title" className="min-w-0">
					<h3 className="mb-1 font-semibold" id="receipt-title">
						Reemplazas el comprobante
					</h3>
					<ReceiptReplacement current={review.attachment} expenseId={expenseId} file={file} />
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
					recheck ? "Volver a revisar" : confirmLabel(payments, competing.length > 0, replaces)
				}
				error={error}
				onCancel={onClose}
				onConfirm={onConfirm}
				pending={pending}
				pendingLabel={recheck ? "Revisando…" : "Guardando cambios…"}
				variant={payments > 0 || replaces ? "danger" : "primary"}
			>
				{payments > 0
					? `${retained ? "Los demás pagos de este gasto se mantienen. " : ""}Depto solo cambia el registro. No mueve dinero ni toca lo que la misma transferencia pagó de otros gastos. Si ya transfirieron, acuerden cómo reconocer ese pago antes de guardar. Puede que la nueva deuda no permita registrarlo de nuevo.`
					: null}
			</ReviewActions>
		</>
	);
}

export function CorrectionDialog({
	error,
	expenseId,
	householdName,
	onClose,
	onConfirm,
	onReload,
	pending,
	view,
}: {
	error: string;
	expenseId: string;
	householdName?: string;
	onClose: () => void;
	onConfirm: () => void;
	/** Discards what is written and opens the editor again with the stored expense. */
	onReload: () => void;
	pending: boolean;
	view: CorrectionView | null;
}) {
	const before = view?.kind === "review" ? view.review.before : view?.before;
	return (
		<Dialog
			description={before ? purchaseDescription(before, householdName) : undefined}
			onClose={() => {
				if (!pending) onClose();
			}}
			open={view !== null}
			scrollableReview
			title="Revisa la corrección"
		>
			<div className="grid min-w-0 gap-5">
				{view?.kind === "review" ? (
					<ReviewedCorrection
						error={error}
						expenseId={expenseId}
						onClose={onClose}
						onConfirm={onConfirm}
						pending={pending}
						view={view}
					/>
				) : view ? (
					<>
						<StaleNotice changes={view.outside} expenseId={expenseId}>
							{view.message}
						</StaleNotice>
						<ReviewActions
							cancelLabel="Seguir editando"
							confirmLabel="Cargar la versión actual"
							error=""
							onCancel={onClose}
							onConfirm={onReload}
							pending={false}
							pendingLabel=""
						>
							No guardamos nada. Si cargas la versión actual, se descarta lo que escribiste en este
							formulario.
						</ReviewActions>
					</>
				) : null}
			</div>
		</Dialog>
	);
}
