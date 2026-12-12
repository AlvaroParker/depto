"use client";

import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ImpactList, ReviewActions, StaleNotice } from "@/components/expenses/review/review-parts";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { deleteExpenseVersion, reviewDeletion } from "@/lib/api/expense-review";
import type { ExpenseDeletionReview } from "@/lib/types/expense-review";
import { describeOutsideChanges, type FactChange } from "@/lib/util/expense-review";

/** As tall as the list it stands for, so the buttons stay put when the figures arrive. */
function ImpactSkeleton({ people }: { people: number }) {
	return (
		<div>
			<p className="sr-only" role="status">
				Calculando a quién afecta…
			</p>
			<Skeleton className="h-6 w-40" />
			<Skeleton className="mt-0.5 h-10 w-full rounded-lg sm:h-5" />
			<ul aria-hidden className="divide-line border-line mt-3 divide-y border-y">
				{Array.from({ length: people }, (_, index) => (
					<li className="h-[6.4375rem] py-3" key={index}>
						<Skeleton className="h-5 w-28" />
						<Skeleton className="mt-2.5 h-4 w-full" />
						<Skeleton className="mt-2 h-4 w-full" />
					</li>
				))}
			</ul>
		</div>
	);
}

export function DeleteExpenseButton({
	expenseId,
	expenseName,
	peopleCount = 2,
}: {
	expenseId: string;
	expenseName: string;
	peopleCount?: number;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const [review, setReview] = useState<ExpenseDeletionReview | null>(null);
	const [outside, setOutside] = useState<FactChange[] | null>(null);
	const [error, setError] = useState("");
	const [loading, startLoading] = useTransition();
	const [pending, startTransition] = useTransition();

	/** Every opening asks again, because balances move with any payment in the household. */
	async function load(previous: ExpenseDeletionReview | null) {
		const result = await reviewDeletion(expenseId);
		if (result.err) {
			setError(result.val.message);
			return;
		}
		setOutside(previous ? describeOutsideChanges(previous.before, result.val.before) : null);
		setReview(result.val);
	}

	function start() {
		setOpen(true);
		setReview(null);
		setOutside(null);
		setError("");
		startLoading(() => load(null));
	}

	function remove(reviewed: ExpenseDeletionReview) {
		setError("");
		startTransition(async () => {
			const result = await deleteExpenseVersion(expenseId, reviewed.version);
			if (result.err) {
				if (result.val.code === "VERSION_CONFLICT") await load(reviewed);
				else setError(result.val.message);
				return;
			}
			router.replace("/expenses");
			router.refresh();
		});
	}

	const payments = review?.people.some((person) => person.paymentMinor > 0);
	return (
		<>
			<Button onClick={start} variant="danger">
				<Trash2 aria-hidden size={16} /> Eliminar gasto
			</Button>
			<Dialog
				description={`“${expenseName}” dejará de contar en las listas y los saldos. Su comprobante y su historial se conservan.`}
				onClose={() => {
					if (!pending) setOpen(false);
				}}
				open={open}
				title="¿Eliminar este gasto?"
			>
				<div className="grid min-w-0 gap-5">
					{outside ? (
						<StaleNotice changes={outside}>
							Todavía no se elimina. Revisa las cifras actuales antes de confirmar otra vez.
						</StaleNotice>
					) : null}
					{review ? (
						review.people.length > 0 ? (
							<ImpactList
								action="delete"
								currency={review.before.currency}
								people={review.people}
							/>
						) : (
							<p className="text-sm leading-6">Ningún saldo cambia.</p>
						)
					) : loading ? (
						<ImpactSkeleton people={peopleCount} />
					) : null}
					<ReviewActions
						cancelLabel="Cancelar"
						confirmLabel={review || loading ? "Eliminar gasto" : "Reintentar"}
						disabled={loading}
						error={error}
						onCancel={() => setOpen(false)}
						onConfirm={() => {
							if (review) remove(review);
							else {
								setError("");
								startLoading(() => load(null));
							}
						}}
						pending={pending}
						pendingLabel="Eliminando gasto…"
						variant={review || loading ? "danger" : "primary"}
					>
						{payments
							? "Depto no devuelve dinero. Si la transferencia se hizo, habrá que devolverla fuera de la aplicación."
							: null}
					</ReviewActions>
				</div>
			</Dialog>
		</>
	);
}
