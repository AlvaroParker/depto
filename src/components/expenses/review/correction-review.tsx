"use client";

import { startTransition, useLayoutEffect, useRef, useState } from "react";
import { FileRow, ReceiptReplacement } from "@/components/expenses/review/receipt-replacement";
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
	type ExpenseSelection,
	type FactChange,
	receiptLineFacts,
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
	| {
			kind: "conflict";
			before: ExpenseFacts;
			message: string;
			outside: FactChange[];
			unconfirmed: boolean;
	  }
	| {
			changes: ExpenseCorrection;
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
	const correction = useRef<{
		input: ExpenseInput;
		file: File | null;
		selection: ExpenseSelection;
	} | null>(null);
	// A confirmed refusal also needs another review. A failed read cannot give permission to write.
	const needsReview = useRef(false);
	// A plain split can follow a receipt without either save being confirmed. Keep the last
	// attempted lines for the comparison, separate from the original lines used for merging.
	const unconfirmed = useRef<{
		changes: ExpenseCorrection;
		attemptedReceipt: ExpenseFacts["receiptLines"];
	} | null>(null);
	const [view, setView] = useState<CorrectionView | null>(null);
	const [error, setError] = useState("");

	function wasEdited({ details, division }: ExpenseCorrection): boolean {
		return Boolean(division) || Object.keys(details).length > 0;
	}

	async function save(
		id: string,
		next: ExpenseCorrectionReview,
		changes: ExpenseCorrection,
	): Promise<CorrectionStep> {
		const result = await saveCorrection(id, next);
		// The answer may already name a newer file. Only the reviewed one can be replaced.
		if (result.ok) return { edited: wasEdited(changes), kind: "saved", replaces: next.attachment };
		needsReview.current = true;
		const { code, httpStatus = 0 } = result.val;
		if (code === "VERSION_CONFLICT" || code === "PARTICIPANT_UNAVAILABLE") return check(id);
		if (code !== "NETWORK_ERROR" && httpStatus < 500) return { error: result.val, kind: "failed" };
		const attempted = changes.division;
		unconfirmed.current = {
			changes,
			attemptedReceipt:
				!expense?.itemization && attempted?.itemization
					? receiptLineFacts({
							itemization: attempted.itemization,
							participantIds: attempted.participantIds,
						})
					: (unconfirmed.current?.attemptedReceipt ?? null),
		};
		return {
			error: {
				message:
					"No pudimos confirmar si los cambios se guardaron. Al reintentar, revisaremos primero cómo quedó el gasto.",
			},
			kind: "failed",
		};
	}

	async function check(id: string): Promise<CorrectionStep> {
		const { input, file, selection } = correction.current!;
		const changes = correctionChanges(expense!, input, unconfirmed.current?.changes);
		const rechecking = needsReview.current;
		const uncertain = Boolean(unconfirmed.current);
		const result = await reviewCorrection(id, changes, expense?.version);
		const opened = expenseFacts(expense!, names);
		const attemptedReceipt = unconfirmed.current?.attemptedReceipt;
		// The submitted receipt omits blank rows. They still occupy positions in the editor.
		const local =
			selection.itemization?.items.map(({ id, type, label }) => ({
				id: id!,
				charge: type === "charge",
				label,
			})) ?? opened.receiptLines?.lines;
		if (result.err) {
			needsReview.current = true;
			const { before, code, unavailable } = result.val;
			if (code !== "VERSION_CONFLICT" || !before) return { error: result.val, kind: "failed" };
			const missing = unavailable
				? Object.values(selectionErrors(selection, unavailable, names)).flat()
				: [];
			const message = missing.length
				? `Tu corrección ya no se puede aplicar al gasto actual. ${missing.join(" ")}`
				: result.val.message;
			const outside = describeOutsideChanges(opened, before, {
				attemptedReceipt,
				names: reviewNames(names, opened, before),
				local,
			});
			startTransition(() => {
				setError("");
				setView({ before, kind: "conflict", message, outside, unconfirmed: uncertain });
			});
			return { kind: "reviewing", unavailable };
		}
		const next = result.val;
		const stale = next.version !== expense?.version;
		const changed = next.attachment?.id !== expense?.reviewedReceipt?.id;
		// Also the case when an earlier save went through but its answer was lost. Nobody has agreed
		// to lose the stored file yet, so replacing it is still a question.
		if (next.unchanged) {
			const { attachment } = next;
			const edited = wasEdited(changes);
			if (!file || (!attachment && !rechecking && !stale && !changed))
				return { edited, kind: "saved", replaces: null };
			return { attachment, changed, edited, kind: "saved_unasked" };
		}
		// Dismissing a review does not accept the values shown in it.
		const fileDecision = Boolean(file && (next.attachment || changed));
		if (!rechecking && !stale && !fileDecision && !requiresCorrectionReview(next))
			return save(id, next, changes);
		// Open with the completed preview so Escape and the decisions work from the first frame.
		const comparison = {
			names: reviewNames(names, opened, next.before, next.after),
			local,
			attemptedReceipt,
		};
		startTransition(() => {
			setError("");
			setView({
				changes,
				comparison,
				file,
				kind: "review",
				outside: stale ? describeOutsideChanges(opened, next.before, comparison) : null,
				rechecked: rechecking,
				unconfirmed: uncertain,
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
				? await check(expense!.id)
				: await save(expense!.id, view.review, view.changes);
			if (step.kind === "failed" && !step.error.unavailable) {
				setError(step.error.message);
				setView({ ...view, recheck: true, unconfirmed: Boolean(unconfirmed.current) });
			}
			return step;
		},
		dialog: { error, view },
		submit(
			input: ExpenseInput,
			file: File | null,
			selection: ExpenseSelection,
		): Promise<CorrectionStep> {
			correction.current = { input, file, selection };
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
			{unconfirmed && recheck && !outside ? (
				<p className="text-sm leading-6">
					Un intento anterior puede haberse guardado. Vuelve a revisar el gasto antes de continuar.
				</p>
			) : null}
			{outside ? (
				<StaleNotice changes={outside} expenseId={expenseId}>
					{unconfirmed && recheck
						? "No pudimos confirmar un intento anterior. Estos son los últimos cambios que alcanzamos a revisar."
						: unconfirmed
							? "Algunos de estos cambios pueden ser de tu intento anterior, que no pudimos confirmar."
							: "Tu corrección todavía no se guarda."}{" "}
					{comparison.attemptedReceipt && review.before.receiptLines
						? "En cada producto verás primero lo que intentaste guardar y luego lo que encontramos en el recibo."
						: "Abajo ves cómo quedaría sobre la última versión que revisaste."}
				</StaleNotice>
			) : rechecked && !recheck ? (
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
						Si guardas, estos cambios se aplican sobre la versión que revisaste.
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
			{file ? (
				<section aria-labelledby="receipt-title" className="min-w-0">
					<h3 className="mb-1 font-semibold" id="receipt-title">
						{review.attachment ? "Reemplazas el comprobante" : "Adjuntas un comprobante"}
					</h3>
					{review.attachment ? (
						<ReceiptReplacement current={review.attachment} expenseId={expenseId} file={file} />
					) : (
						<dl className="text-sm leading-6">
							<FileRow filename={file.name} label="Se sube" sizeBytes={file.size} />
						</dl>
					)}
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
							{view.unconfirmed
								? "El intento anterior puede haberse guardado. Algunos de estos cambios pueden ser tuyos."
								: "No guardamos nada."}{" "}
							Si cargas la versión actual, se descarta lo que escribiste en este formulario.
						</ReviewActions>
					</>
				) : null}
			</div>
		</Dialog>
	);
}
