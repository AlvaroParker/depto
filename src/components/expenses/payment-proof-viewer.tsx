import { ChevronDown, ExternalLink, Paperclip } from "lucide-react";
import type { ExpenseShare } from "@/lib/types/expense";
import type { PreviousPaymentProof } from "@/lib/types/payment-proof";
import { formatDateTime } from "@/lib/util/format";

export function PaymentProofViewer({
	proof,
	share,
}: {
	proof: NonNullable<ExpenseShare["paymentProof"]>;
	share: ExpenseShare;
}) {
	return (
		<div className="border-positive/20 bg-positive/6 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3 py-2.5">
			<div className="min-w-0">
				<p className="text-positive-strong flex items-center gap-2 text-xs font-bold">
					<Paperclip aria-hidden size={14} /> Comprobante de pago
				</p>
				<p className="text-ink-muted mt-0.5 max-w-64 truncate text-xs">{proof.filename}</p>
			</div>
			<a
				aria-label={`Ver comprobante de pago de ${share.participant.name}`}
				className="border-positive/30 text-positive-strong hover:bg-positive/10 inline-flex min-h-10 items-center gap-2 rounded-full border px-3 text-xs font-bold transition focus-visible:outline-2 focus-visible:outline-offset-2"
				href={`/api/expense-shares/${share.id}/proof`}
				rel="noreferrer"
				target="_blank"
			>
				Ver comprobante <ExternalLink aria-hidden size={14} />
			</a>
		</div>
	);
}

/** Proofs that were replaced, or whose payment was reopened or recalculated. */
export function PreviousPaymentProofs({
	expenseId,
	proofs,
}: {
	expenseId: string;
	proofs: PreviousPaymentProof[];
}) {
	if (!proofs.length) return null;
	return (
		<details className="group border-line mt-1 border-t pt-2">
			<summary className="text-ink-muted hover:text-ink flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden">
				<ChevronDown
					aria-hidden
					className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
					size={14}
				/>
				Comprobantes anteriores ({proofs.length})
			</summary>
			<ul className="divide-line divide-y">
				{proofs.map((proof) => (
					<li className="flex items-center justify-between gap-3 py-2" key={proof.id}>
						<div className="min-w-0">
							<p className="truncate text-xs font-semibold">{proof.filename}</p>
							<p className="text-ink-muted mt-0.5 text-xs">
								{proof.uploadedByName ? `${proof.uploadedByName} · ` : ""}
								{formatDateTime(proof.uploadedAt)}
							</p>
						</div>
						<a
							aria-label={`Ver comprobante anterior ${proof.filename}`}
							className="text-ink-muted hover:text-ink inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full px-3 text-xs font-bold focus-visible:outline-2 focus-visible:outline-offset-2"
							href={`/api/expenses/${expenseId}/payment-proofs/${proof.id}`}
							rel="noreferrer"
							target="_blank"
						>
							Ver <ExternalLink aria-hidden size={14} />
						</a>
					</li>
				))}
			</ul>
		</details>
	);
}
