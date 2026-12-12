import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { BulkPaymentObligation } from "@/lib/types/bulk-payment";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

/** Tall enough to show that a longer list continues below the edge. */
const LIST_CLASS = "border-line divide-line max-h-52 divide-y overflow-y-auto rounded-2xl border";
const ROW_CLASS = "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4 px-4 py-2.5";
const MAX_PLACEHOLDER_ROWS = 4;

function changeLabel(
	obligation: BulkPaymentObligation,
	before: BulkPaymentObligation | undefined,
): string | null {
	if (!before) return "Nuevo";
	if (before.remainingMinor !== obligation.remainingMinor) {
		return `Antes ${formatMoney(before.remainingMinor)}`;
	}
	// Editing an expense can replace its shares, so compare versions rather than share IDs.
	return before.expenseVersion === obligation.expenseVersion ? null : "Editado";
}

interface BulkPaymentReviewProps {
	error: string;
	expectedCount: number;
	/** Null while loading. */
	obligations: BulkPaymentObligation[] | null;
	onRetry: () => void;
	/** The review a rejected payment was based on, to point out what is different now. */
	previous: BulkPaymentObligation[] | null;
}

export function BulkPaymentReview({
	error,
	expectedCount,
	obligations,
	onRetry,
	previous,
}: BulkPaymentReviewProps) {
	const headingId = useId();
	const before = new Map(previous?.map((obligation) => [obligation.expenseId, obligation]));
	const current = new Set(obligations?.map(({ expenseId }) => expenseId));
	const removed = previous?.filter(({ expenseId }) => !current.has(expenseId)) ?? [];
	const rows = obligations?.map((obligation) => ({
		change: previous ? changeLabel(obligation, before.get(obligation.expenseId)) : null,
		obligation,
	}));
	// What changed leads the list, so it never waits below the scroll edge.
	const ordered = rows && [
		...rows.filter(({ change }) => change),
		...rows.filter(({ change }) => !change),
	];

	return (
		<section aria-busy={!obligations && !error} aria-labelledby={headingId} className="min-w-0">
			<h3 className="text-ink mb-2 text-sm font-medium" id={headingId}>
				Gastos que pagarás
			</h3>
			{error ? (
				<div className="border-line grid justify-items-start gap-3 rounded-2xl border p-4">
					<p className="text-danger text-sm" role="alert">
						{error}
					</p>
					<Button onClick={onRetry} variant="secondary">
						Reintentar
					</Button>
				</div>
			) : ordered ? (
				<ul aria-labelledby={headingId} className={LIST_CLASS} tabIndex={0}>
					{ordered.map(({ change, obligation }) => (
						<li className={ROW_CLASS} key={obligation.expenseId}>
							<div className="min-w-0">
								<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
									{obligation.name}
								</p>
								<p className="text-ink-muted text-xs leading-4">
									{formatExpenseDate(obligation.expenseDate)}
								</p>
							</div>
							<div className="text-right">
								<p className="text-sm leading-5 font-semibold">
									{formatMoney(obligation.remainingMinor)}
								</p>
								{change ? (
									<p className="text-warning-strong text-xs leading-4 font-semibold">{change}</p>
								) : null}
							</div>
						</li>
					))}
				</ul>
			) : (
				<>
					<p className="sr-only" role="status">
						Cargando los gastos pendientes.
					</p>
					<div aria-hidden className={LIST_CLASS}>
						{Array.from({ length: Math.min(expectedCount, MAX_PLACEHOLDER_ROWS) }, (_, index) => (
							<div className={ROW_CLASS} key={index}>
								<div className="grid h-9 content-center gap-1.5">
									<Skeleton className="h-3.5 w-32" />
									<Skeleton className="h-3 w-20" />
								</div>
								<Skeleton className="mt-1 h-3.5 w-16" />
							</div>
						))}
					</div>
				</>
			)}
			{removed.length ? (
				<p className="text-ink-muted mt-2 text-sm leading-5 [overflow-wrap:anywhere]">
					Ya no {removed.length === 1 ? "está pendiente" : "están pendientes"}:{" "}
					{removed
						.map(({ name, remainingMinor }) => `${name} (${formatMoney(remainingMinor)})`)
						.join(", ")}
					.
				</p>
			) : null}
		</section>
	);
}
