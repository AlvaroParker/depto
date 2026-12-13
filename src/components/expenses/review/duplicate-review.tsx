"use client";

import { ExternalLink } from "lucide-react";
import { startTransition, useEffect, useRef, useState } from "react";
import { ReviewActions } from "@/components/expenses/review/review-parts";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import type {
	AcknowledgedDuplicate,
	DuplicateConfidence,
	PossibleDuplicate,
	PossibleDuplicateApiError,
} from "@/lib/types/expense-review";
import { explainDuplicate } from "@/lib/util/expense-review";
import { formatExpenseDate, formatMoney } from "@/lib/util/format";
import { createId } from "@/lib/util/ids";

const CONFIDENCE: Record<DuplicateConfidence, { label: string; tone: "neutral" | "pending" }> = {
	high: { label: "Coincidencia alta", tone: "pending" },
	low: { label: "Coincidencia baja", tone: "neutral" },
	medium: { label: "Coincidencia media", tone: "neutral" },
};

/**
 * Ties a save to the exact content on screen. Retrying the same content keeps its key and the
 * duplicates already reviewed, and any edit starts over, because it may match other expenses.
 */
export function useDuplicateReview() {
	const attempt = useRef({
		acknowledgedDuplicates: [] as AcknowledgedDuplicate[],
		content: "",
		key: "",
	});
	const [review, setReview] = useState<{ content: string; duplicates: PossibleDuplicate[] } | null>(
		null,
	);
	const duplicates = review?.duplicates ?? [];
	const [error, setError] = useState("");
	/** The person already accepted some matches, and these showed up or changed afterwards. */
	const [late, setLate] = useState<"changed" | "new" | null>(null);

	return {
		/** Accepts what is on screen as other purchases, exactly as they are shown. */
		acknowledge() {
			const shown = new Set(duplicates.map((match) => match.expenseId));
			attempt.current.acknowledgedDuplicates = [
				...attempt.current.acknowledgedDuplicates.filter(({ expenseId }) => !shown.has(expenseId)),
				...duplicates.map(({ expenseId, reason, version }) => ({ expenseId, reason, version })),
			];
			setError("");
		},
		begin(content: string) {
			if (attempt.current.content !== content)
				attempt.current = { acknowledgedDuplicates: [], content, key: createId() };
			const { acknowledgedDuplicates, key } = attempt.current;
			return { acknowledgedDuplicates, idempotencyKey: key };
		},
		close() {
			setReview(null);
			setError("");
		},
		reviewedContent: review?.content,
		dialog: { duplicates, error, late },
		/**
		 * Opens the dialog for similar expenses, and says whether the failure was one. Any other
		 * failure also shows there while it is open, since it covers the page underneath.
		 */
		handle(failure: PossibleDuplicateApiError): boolean {
			if (failure.code !== "POSSIBLE_DUPLICATE" || !failure.duplicates?.length) {
				setError(failure.message);
				return false;
			}
			const matches = failure.duplicates;
			const { content } = attempt.current;
			const accepted = new Set(
				attempt.current.acknowledgedDuplicates.map(({ expenseId }) => expenseId),
			);
			startTransition(() => {
				setError("");
				setLate(
					accepted.size === 0
						? null
						: matches.some(({ expenseId }) => accepted.has(expenseId))
							? "changed"
							: "new",
				);
				setReview({ content, duplicates: matches });
			});
			return true;
		},
	};
}

function DuplicateItem({ duplicate }: { duplicate: PossibleDuplicate }) {
	const { label, tone } = CONFIDENCE[duplicate.confidence];
	const reason = explainDuplicate(duplicate);
	const { merchantName, name, payerName, registeredByName } = duplicate;
	return (
		<li className="min-w-0 py-4">
			<div className="flex min-w-0 items-start justify-between gap-4">
				<p className="min-w-0 leading-6 font-semibold [overflow-wrap:anywhere]">{name}</p>
				<p className="shrink-0 leading-6 font-semibold tabular-nums">
					{formatMoney(duplicate.amountMinor, duplicate.currency)}
				</p>
			</div>
			<p className="text-ink-muted text-sm leading-6 [overflow-wrap:anywhere]">
				{[
					formatExpenseDate(duplicate.expenseDate),
					merchantName && merchantName !== name ? merchantName : null,
					`Pagó ${payerName}`,
					registeredByName ? `Lo registró ${registeredByName}` : null,
				]
					.filter(Boolean)
					.join(" · ")}
			</p>
			<div className="mt-2 text-sm leading-6">
				<Badge className="py-0.5" tone={tone}>
					{label}
				</Badge>
				<p className="mt-1">
					{reason.matched}
					{reason.different ? ` ${reason.different}` : null}
				</p>
			</div>
			<a
				className="text-accent-strong focus-visible:outline-accent -mb-2 inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-2"
				href={`/expenses/${duplicate.expenseId}`}
				rel="noreferrer"
				target="_blank"
			>
				Ver gasto <ExternalLink aria-hidden size={14} />
				<span className="sr-only">{name}. Se abre en otra pestaña</span>
			</a>
		</li>
	);
}

export function DuplicateDialog({
	action,
	duplicates,
	error,
	late,
	onClose,
	onConfirm,
	pending,
}: {
	action: "publish" | "save";
	duplicates: PossibleDuplicate[];
	error: string;
	late: "changed" | "new" | null;
	onClose: () => void;
	onConfirm: () => void;
	pending: boolean;
}) {
	const one = duplicates.length === 1;
	const unsaved = error
		? ""
		: action === "publish"
			? " El tuyo sigue en borrador."
			: " El tuyo aún no se guarda.";
	const list = useRef<HTMLUListElement>(null);
	// New matches replace the ones just accepted, so focus leaves the confirm button and goes there.
	useEffect(() => {
		if (late) list.current?.focus();
	}, [duplicates, late]);
	return (
		<Dialog
			description={
				late === "changed"
					? `Mientras revisabas cambió algún gasto que ya habías visto. Revisa la coincidencia otra vez.${unsaved}`
					: late === "new"
						? `Mientras revisabas ${one ? "apareció otro gasto parecido" : "aparecieron otros gastos parecidos"}.${unsaved}`
						: `La casa ya registró ${one ? "un gasto parecido" : `${duplicates.length} gastos parecidos`}.${unsaved}`
			}
			onClose={() => {
				if (!pending) onClose();
			}}
			open={duplicates.length > 0}
			scrollableReview
			title="¿Es la misma compra?"
		>
			<ul
				aria-label={
					late === "changed"
						? "Gastos parecidos que cambiaron o aparecieron"
						: late
							? "Gastos parecidos que aparecieron ahora"
							: "Gastos parecidos"
				}
				className="divide-line border-line focus-visible:outline-ink mb-4 divide-y border-y focus-visible:outline-2"
				ref={list}
				tabIndex={-1}
			>
				{duplicates.map((duplicate) => (
					<DuplicateItem duplicate={duplicate} key={duplicate.expenseId} />
				))}
			</ul>
			<ReviewActions
				cancelLabel="Volver"
				confirmLabel={action === "publish" ? "Es otra compra, publicar" : "Es otra compra, guardar"}
				error={error}
				onCancel={onClose}
				onConfirm={onConfirm}
				pending={pending}
				pendingLabel={action === "publish" ? "Publicando gasto…" : "Guardando gasto…"}
			>
				{duplicates.some((duplicate) => duplicate.confidence === "high")
					? "Un mismo folio suele ser la misma boleta. Continúa solo si repartieron esa boleta en varios gastos."
					: `Si es la misma compra, vuelve sin ${action === "publish" ? "publicar" : "guardar"}. Si la repitieron a propósito, puedes registrarla igual.`}
			</ReviewActions>
		</Dialog>
	);
}
