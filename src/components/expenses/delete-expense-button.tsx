"use client";

import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, useTransition } from "react";
import {
	ImpactList,
	purchaseDescription,
	ReviewActions,
	StaleNotice,
} from "@/components/expenses/review/review-parts";
import { ReviewTaps, useConfirmationGesture } from "@/components/ui/use-confirmation-gesture";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { deleteExpenseVersion, reviewDeletion } from "@/lib/api/expense-review";
import type { ApiError } from "@/lib/types/api";
import type { ExpenseDeletionReview, ExpenseFacts } from "@/lib/types/expense-review";
import {
	describeOutsideChanges,
	type FactChange,
	reviewNames,
	reviewImpacts,
} from "@/lib/util/expense-review";

/** Reserve the wrapped names and payment notes we already know about while balances load. */
function ImpactSkeleton({ people }: { people: ExpenseFacts["people"] }) {
	return (
		<div>
			<p className="sr-only" role="status">
				Calculando a quién afecta…
			</p>
			<Skeleton className="h-6 w-40" />
			<Skeleton className="mt-0.5 h-10 w-full rounded-lg sm:h-5" />
			<ul aria-hidden className="divide-line border-line mt-3 divide-y border-y">
				{people.map((person) => (
					<li className="min-w-0 py-3" key={person.id}>
						<p className="bg-ink/8 w-fit rounded-xl leading-6 font-semibold [overflow-wrap:anywhere] text-transparent">
							{person.name}
						</p>
						<Skeleton className="mt-2 h-4 w-full" />
						<Skeleton className="mt-2.5 mb-1 h-4 w-full max-[22rem]:mt-9" />
						{person.paidMinor > 0 ? <Skeleton className="mt-3 h-10 w-full sm:h-5" /> : null}
					</li>
				))}
			</ul>
		</div>
	);
}

export function DeleteExpenseButton({
	expenseId,
	householdName,
	initial,
}: {
	expenseId: string;
	householdName: string;
	initial: Pick<ExpenseDeletionReview, "before" | "version">;
}) {
	const router = useRouter();
	const [opened] = useState(initial);
	const trigger = useConfirmationGesture();
	const request = useRef(0);
	const panel = useRef<HTMLDivElement>(null);
	const retrying = useRef(false);
	const impact = useRef<HTMLHeadingElement>(null);
	const [open, setOpen] = useState(false);
	const [review, setReview] = useState<ExpenseDeletionReview | null>(null);
	const [outside, setOutside] = useState<FactChange[] | null>(null);
	const [error, setError] = useState("");
	/** Nothing is gained by asking again, for example because someone else already deleted it. */
	const [final, setFinal] = useState(false);
	const [loading, setLoading] = useState(false);
	const [pending, startTransition] = useTransition();

	// Retrying only asks for the figures. A second Enter must not accept them.
	useLayoutEffect(() => {
		if (!review || !retrying.current) return;
		retrying.current = false;
		if (!outside) impact.current?.focus();
	}, [outside, review]);

	function fail({ httpStatus = 0, message }: ApiError) {
		setError(message);
		setFinal(httpStatus >= 400 && httpStatus < 500);
	}

	/** Every opening asks again, because balances move with any payment in the household. */
	async function load(previous = opened) {
		const current = ++request.current;
		setLoading(true);
		setError("");
		setFinal(false);
		const result = await reviewDeletion(expenseId);
		// Closing and reopening the dialog may have started a more recent review.
		if (current !== request.current) return;
		setLoading(false);
		if (result.err) {
			setReview(null);
			setOutside(null);
			fail(result.val);
			return;
		}
		const names = reviewNames(new Map(), opened.before, previous.before, result.val.before);
		setOutside(
			previous.version !== result.val.version
				? describeOutsideChanges(previous.before, result.val.before, { names })
				: null,
		);
		setReview({ ...result.val, people: reviewImpacts(result.val, names) });
	}

	function start() {
		retrying.current = false;
		setOpen(true);
		setReview(null);
		setOutside(null);
		void load();
	}

	function remove(reviewed: ExpenseDeletionReview) {
		setError("");
		startTransition(async () => {
			const result = await deleteExpenseVersion(expenseId, reviewed.version);
			if (result.err) {
				if (result.val.code === "VERSION_CONFLICT") await load(reviewed);
				else fail(result.val);
				return;
			}
			router.replace("/expenses");
			router.refresh();
		});
	}

	const current = review?.before ?? opened.before;
	const payments = current.people.some((person) => person.paidMinor > 0);
	return (
		<ReviewTaps value={trigger.lastTap}>
			<Button
				onClick={(event) => {
					trigger.remember(event);
					start();
				}}
				variant="danger"
			>
				<Trash2 aria-hidden size={16} /> Eliminar gasto
			</Button>
			<Dialog
				description={purchaseDescription(current, householdName)}
				onClose={() => {
					if (!pending) setOpen(false);
				}}
				open={open}
				scrollableReview
				title="¿Eliminar este gasto?"
			>
				<div
					className="focus-visible:outline-accent grid min-w-0 gap-5 focus-visible:outline-2"
					ref={panel}
					tabIndex={-1}
				>
					{outside ? (
						<StaleNotice changes={outside} expenseId={expenseId}>
							Todavía no se elimina. Revisa el gasto actual antes de confirmar.
						</StaleNotice>
					) : null}
					{review ? (
						review.people.length > 0 ? (
							<ImpactList
								action="delete"
								currency={review.before.currency}
								headingRef={impact}
								people={review.people}
							/>
						) : (
							<h3 className="text-sm leading-6" ref={impact} tabIndex={-1}>
								Ningún saldo cambia.
							</h3>
						)
					) : loading ? (
						<ImpactSkeleton people={opened.before.people} />
					) : null}
					<ReviewActions
						cancelLabel={final ? "Cerrar" : "Cancelar"}
						confirmLabel={final ? null : review || loading ? "Eliminar gasto" : "Reintentar"}
						disabled={loading}
						error={error}
						onCancel={() => setOpen(false)}
						onConfirm={() => {
							if (review) remove(review);
							else {
								retrying.current = true;
								// The retry button becomes disabled while the next preview loads.
								panel.current?.focus();
								void load();
							}
						}}
						pending={pending}
						pendingLabel="Eliminando gasto…"
						variant={review || loading ? "danger" : "primary"}
					>
						{final
							? null
							: `El gasto dejará de contar en las listas y los saldos. Conservaremos su comprobante y su historial.${
									payments
										? " Eliminar el gasto no devuelve dinero ni lo libera para otros gastos. Para corregir un pago, primero restaura el gasto."
										: ""
								}`}
					</ReviewActions>
				</div>
			</Dialog>
		</ReviewTaps>
	);
}
