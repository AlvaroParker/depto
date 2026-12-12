import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { BulkPaymentObligation } from "@/lib/types/bulk-payment";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";

/** Tall enough to show that a longer list continues below the edge. */
const LIST_CLASS = "border-line divide-line max-h-52 divide-y overflow-y-auto rounded-2xl border";
const ROW_CLASS =
	"grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4 px-4 py-2.5 @max-[16rem]:grid-cols-1 @max-[16rem]:gap-1";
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
	return before.expenseVersion === obligation.expenseVersion ? null : "Actualizado · mismo monto";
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
	const failure = useRef<HTMLParagraphElement>(null);
	const list = useRef<HTMLUListElement>(null);
	const [moreBelow, setMoreBelow] = useState(false);
	useEffect(() => {
		if (error) failure.current?.focus();
	}, [error]);
	useEffect(() => {
		const node = list.current;
		if (!node) return;
		const update = () => setMoreBelow(node.scrollTop + node.clientHeight < node.scrollHeight - 1);
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
		observer?.observe(node);
		node.addEventListener("scroll", update);
		update();
		return () => {
			observer?.disconnect();
			node.removeEventListener("scroll", update);
		};
	}, [obligations]);
	const before = new Map(previous?.map((obligation) => [obligation.expenseId, obligation]));
	const current = new Set(obligations?.map(({ expenseId }) => expenseId));
	const removed = previous?.filter(({ expenseId }) => !current.has(expenseId)) ?? [];
	const rows = obligations?.map((obligation) => {
		const prior = before.get(obligation.expenseId);
		return {
			change: previous ? changeLabel(obligation, prior) : null,
			obligation,
			prior,
		};
	});
	// What changed leads the list, so it never waits below the scroll edge.
	const ordered = rows && [
		...rows.filter(({ change }) => change),
		...rows.filter(({ change }) => !change),
	];

	return (
		<section
			aria-busy={!obligations && !error}
			aria-labelledby={headingId}
			className="@container min-w-0"
		>
			<div className="mb-2 flex flex-wrap items-center justify-between gap-x-2">
				<h3 className="text-ink text-sm font-medium" id={headingId}>
					Gastos incluidos
				</h3>
				{moreBelow ? (
					<span aria-hidden className="text-ink-muted inline-flex items-center gap-1 text-xs">
						Más abajo <ChevronDown size={14} />
					</span>
				) : null}
			</div>
			{error ? (
				<div className="border-line grid justify-items-start gap-3 rounded-2xl border p-4">
					<p
						className="text-danger focus-visible:outline-accent text-sm focus-visible:outline-2 focus-visible:outline-offset-4"
						ref={failure}
						role="alert"
						tabIndex={-1}
					>
						{error}
					</p>
					<Button onClick={onRetry} variant="secondary">
						Reintentar
					</Button>
				</div>
			) : ordered ? (
				<ul aria-labelledby={headingId} className={LIST_CLASS} ref={list} tabIndex={0}>
					{ordered.map(({ change, obligation, prior }) => (
						<li className={ROW_CLASS} key={obligation.expenseId}>
							<div className="min-w-0">
								<p className="text-sm leading-5 font-medium [overflow-wrap:anywhere]">
									{obligation.name}
								</p>
								<p className="text-ink-muted text-xs leading-4">
									{formatExpenseDate(obligation.expenseDate)}
								</p>
								{prior &&
								(prior.name !== obligation.name || prior.expenseDate !== obligation.expenseDate) ? (
									<p className="text-warning-strong text-xs leading-4 [overflow-wrap:anywhere]">
										Antes, {prior.name} · {formatExpenseDate(prior.expenseDate)}
									</p>
								) : null}
							</div>
							<div className="max-w-32 text-right [overflow-wrap:anywhere]">
								<p className="text-sm leading-5 font-semibold tabular-nums">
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
					<p className="sr-only">Cargando los gastos pendientes.</p>
					<div aria-hidden className={LIST_CLASS}>
						{Array.from({ length: Math.min(expectedCount, MAX_PLACEHOLDER_ROWS) }, (_, index) => (
							<div className={ROW_CLASS} key={index}>
								<div className="grid h-9 content-center gap-1.5">
									<Skeleton className="h-3.5 w-32 max-w-full" />
									<Skeleton className="h-3 w-20 max-w-full" />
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
